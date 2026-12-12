/**
 * Reading / writing Claude Code OAuth credentials.
 *  - Linux / Windows: <configDir>/.credentials.json
 *  - macOS: login Keychain generic password (service derived from CLAUDE_CONFIG_DIR), file as fallback
 * The stored blob is JSON: { "claudeAiOauth": { accessToken, refreshToken, expiresAt, scopes,
 *   subscriptionType, rateLimitTier }, "mcpOAuth": {...} }. We keep the raw blob intact and only
 * patch the token fields, so nothing Claude Code stores alongside is lost.
 */
import { execFile, spawn } from 'child_process';
import * as fsp from 'fs/promises';
import * as os from 'os';
import { credentialsFile, keychainServiceCandidates } from './paths';
import { writeFileAtomic } from './fsx';

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number; // epoch ms
  scopes?: string[];
  subscriptionType?: string | null;
  rateLimitTier?: string | null;
}

export interface CredentialBlob {
  raw: string;
  json: any;
  oauth?: OAuthTokens;
}

export function parseCredentialBlob(raw: string | undefined): CredentialBlob | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  // `security -w` prints hex when the secret has non-printable bytes.
  if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) {
    const decoded = Buffer.from(text, 'hex').toString('utf8');
    if (decoded.trim().startsWith('{')) text = decoded.trim();
  }
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const o = json?.claudeAiOauth;
  const oauth: OAuthTokens | undefined =
    o && typeof o.accessToken === 'string'
      ? {
          accessToken: o.accessToken,
          refreshToken: typeof o.refreshToken === 'string' ? o.refreshToken : undefined,
          expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : undefined,
          scopes: Array.isArray(o.scopes) ? o.scopes : undefined,
          subscriptionType: o.subscriptionType ?? null,
          rateLimitTier: o.rateLimitTier ?? null,
        }
      : undefined;
  return { raw: text, json, oauth };
}

export function withUpdatedTokens(blob: CredentialBlob, update: Partial<OAuthTokens>): string {
  const json = JSON.parse(JSON.stringify(blob.json ?? {}));
  json.claudeAiOauth = { ...(json.claudeAiOauth ?? {}), ...stripUndefined(update) };
  return JSON.stringify(json);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  const out: any = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
}

export function isExpired(tokens: OAuthTokens | undefined, skewMs = 60_000, now = Date.now()): boolean {
  if (!tokens) return true;
  if (!tokens.expiresAt) return false; // long-lived (setup-token style)
  return tokens.expiresAt - skewMs <= now;
}

export interface CredentialLocation {
  readonly kind: 'file' | 'keychain';
  readonly description: string;
  read(): Promise<string | undefined>;
  write(raw: string): Promise<void>;
}

export class FileCredentialLocation implements CredentialLocation {
  readonly kind = 'file' as const;
  constructor(readonly file: string) {}
  get description(): string {
    return this.file;
  }
  async read(): Promise<string | undefined> {
    try {
      return await fsp.readFile(this.file, 'utf8');
    } catch {
      return undefined;
    }
  }
  async write(raw: string): Promise<void> {
    await writeFileAtomic(this.file, raw, 0o600);
  }
}

const SECURITY = '/usr/bin/security';

function keychainAccount(): string {
  return process.env.USER || process.env.LOGNAME || safeUsername() || 'claude-code-user';
}

function safeUsername(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return undefined;
  }
}

function run(cmd: string, args: string[], timeoutMs = 10_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err: any, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export class KeychainCredentialLocation implements CredentialLocation {
  readonly kind = 'keychain' as const;
  constructor(readonly service: string, readonly account: string = keychainAccount()) {}
  get description(): string {
    return `macOS Keychain「${this.service}」`;
  }
  async read(): Promise<string | undefined> {
    let r = await run(SECURITY, ['find-generic-password', '-a', this.account, '-w', '-s', this.service]);
    if (r.code !== 0) r = await run(SECURITY, ['find-generic-password', '-w', '-s', this.service]);
    if (r.code !== 0) return undefined;
    const out = r.stdout.replace(/\n$/, '');
    return out || undefined;
  }
  async exists(): Promise<boolean> {
    const r = await run(SECURITY, ['find-generic-password', '-s', this.service]);
    return r.code === 0;
  }
  async write(raw: string): Promise<void> {
    const hex = Buffer.from(raw, 'utf8').toString('hex');
    const line = `add-generic-password -U -a "${this.account}" -s "${this.service}" -X "${hex}"\n`;
    // `security -i` reads the command from stdin so the secret never appears in the process list.
    // Its line buffer is ~4 KB, so very large blobs fall back to argv (still hex-encoded).
    if (line.length < 4000) {
      const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => (stderr += String(d)));
        child.on('error', () => resolve(false));
        child.on('close', (code) => resolve(code === 0 && !/error/i.test(stderr)));
        child.stdin.end(line);
      });
      if (ok) return;
    }
    const r = await run(SECURITY, ['add-generic-password', '-U', '-a', this.account, '-s', this.service, '-X', hex]);
    if (r.code !== 0) throw new Error(`無法寫入 Keychain（${this.service}）：${r.stderr.trim()}`);
  }
}

/** Ordered list of places Claude Code may keep credentials for this config dir. */
export function credentialLocationsFor(configDir: string, platform: NodeJS.Platform = process.platform): CredentialLocation[] {
  const file = new FileCredentialLocation(credentialsFile(configDir));
  if (platform !== 'darwin') return [file];
  return [...keychainServiceCandidates(configDir).map((s) => new KeychainCredentialLocation(s)), file];
}

export interface FoundCredentials {
  blob: CredentialBlob;
  location: CredentialLocation;
}

export async function readCredentials(configDir: string, platform: NodeJS.Platform = process.platform): Promise<FoundCredentials | undefined> {
  for (const location of credentialLocationsFor(configDir, platform)) {
    const blob = parseCredentialBlob(await location.read());
    if (blob?.oauth) return { blob, location };
  }
  return undefined;
}

/** Where a fresh write should go when nothing exists yet (Keychain primary on macOS). */
export function primaryCredentialLocation(configDir: string, platform: NodeJS.Platform = process.platform): CredentialLocation {
  return credentialLocationsFor(configDir, platform)[0];
}
