/**
 * Resolves a usable OAuth access token for a profile, refreshing it only when policy allows.
 * Refresh tokens rotate, so refreshing is serialized (in-process promise + cross-window lock file)
 * and the new blob is written back to wherever it came from before anything else uses it.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { refreshTokens } from '../core/anthropicApi';
import { CredentialBlob, isExpired, OAuthTokens, parseCredentialBlob, readCredentials, withUpdatedTokens } from '../core/credentials';
import { defaultConfigDir } from '../core/paths';
import { config } from './config';
import { log } from './log';
import { Profile, ProfileRegistry } from './profiles';
import { Vault } from './vault';

export type TokenErrorKind = 'nocreds' | 'expired' | 'refresh-failed';

export class TokenError extends Error {
  constructor(message: string, readonly kind: TokenErrorKind) {
    super(message);
  }
}

export interface LoadedCredential {
  blob: CredentialBlob;
  source: 'live' | 'vault';
  where: string;
  write(raw: string): Promise<void>;
}

export class TokenProvider {
  private inflight = new Map<string, Promise<OAuthTokens>>();

  constructor(private readonly registry: ProfileRegistry, private readonly vault: Vault, private readonly lockDir: string) {}

  /** Live = the location Claude Code itself reads for this profile right now. */
  isLive(profile: Profile): boolean {
    return config.mode === 'isolated' || this.registry.activeId() === profile.id;
  }

  async load(profile: Profile): Promise<LoadedCredential | undefined> {
    if (this.isLive(profile)) {
      const dir = config.mode === 'swap' ? defaultConfigDir() : profile.configDir;
      const found = await readCredentials(dir);
      if (!found) return undefined;
      return { blob: found.blob, source: 'live', where: found.location.description, write: (raw) => found.location.write(raw) };
    }
    const entry = await this.vault.get(profile.id);
    const blob = parseCredentialBlob(entry?.credentials);
    if (!entry || !blob?.oauth) return undefined;
    return {
      blob,
      source: 'vault',
      where: 'VS Code SecretStorage',
      write: (raw) => this.vault.set(profile.id, { ...entry, credentials: raw, capturedAt: Date.now() }),
    };
  }

  async accessToken(profile: Profile, opts: { userInitiated?: boolean } = {}): Promise<string> {
    const cred = await this.load(profile);
    if (!cred?.blob.oauth) throw new TokenError('找不到此帳號的登入憑證，請先登入', 'nocreds');
    if (!isExpired(cred.blob.oauth)) return cred.blob.oauth.accessToken;
    const policy = config.tokenRefresh;
    const allowed = opts.userInitiated || policy === 'all' || (policy === 'vaultOnly' && cred.source === 'vault');
    if (!allowed || !cred.blob.oauth.refreshToken) {
      throw new TokenError('Access token 已過期；在此帳號開啟一次 Claude Code，或按「更新 Token」', 'expired');
    }
    return (await this.refresh(profile)).accessToken;
  }

  /** Refresh now (also used by the explicit "更新 Token" button). */
  refresh(profile: Profile): Promise<OAuthTokens> {
    const existing = this.inflight.get(profile.id);
    if (existing) return existing;
    const p = this.doRefresh(profile).finally(() => this.inflight.delete(profile.id));
    this.inflight.set(profile.id, p);
    return p;
  }

  private async doRefresh(profile: Profile): Promise<OAuthTokens> {
    const lock = path.join(this.lockDir, `refresh-${profile.id}.lock`);
    const before = await this.load(profile);
    const got = await acquireLock(lock);
    try {
      const cred = await this.load(profile);
      if (!cred?.blob.oauth) throw new TokenError('找不到此帳號的登入憑證', 'nocreds');
      // Another window / Claude Code may have refreshed while we waited for the lock.
      if (before?.blob.oauth?.accessToken !== cred.blob.oauth.accessToken && !isExpired(cred.blob.oauth)) return cred.blob.oauth;
      if (!cred.blob.oauth.refreshToken) throw new TokenError('沒有 refresh token，請重新登入', 'refresh-failed');
      let fresh: Partial<OAuthTokens>;
      try {
        fresh = await refreshTokens(cred.blob.oauth.refreshToken);
      } catch (err: any) {
        throw new TokenError(`Token 更新失敗（${err?.message ?? err}），可能需要重新登入`, 'refresh-failed');
      }
      const raw = withUpdatedTokens(cred.blob, fresh);
      await cred.write(raw);
      log.info(`已更新「${profile.label}」的 access token（寫回 ${cred.where}）`);
      return parseCredentialBlob(raw)!.oauth!;
    } finally {
      if (got) await fsp.rm(lock, { force: true }).catch(() => undefined);
    }
  }
}

async function acquireLock(file: string, timeoutMs = 15_000): Promise<boolean> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const fh = await fsp.open(file, 'wx');
      await fh.writeFile(String(process.pid));
      await fh.close();
      return true;
    } catch {
      try {
        const st = await fsp.stat(file);
        if (Date.now() - st.mtimeMs > 30_000) {
          await fsp.rm(file, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  return false;
}
