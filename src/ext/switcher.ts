/**
 * Switching accounts.
 *  isolated mode — each account is its own CLAUDE_CONFIG_DIR. Switching only changes which dir this
 *                  VS Code window's terminals (and optionally the official Claude Code extension) use.
 *  swap mode     — one shared ~/.claude. Switching swaps the live credentials + oauthAccount with the
 *                  target's copy from the vault (after saving the outgoing account's fresh tokens).
 */
import * as vscode from 'vscode';
import { fetchProfile } from '../core/anthropicApi';
import { AccountIdentity, identityFromOAuthAccount, mergeIdentity, readOAuthAccountRaw, writeOAuthAccount } from '../core/accountInfo';
import { isExpired, parseCredentialBlob, primaryCredentialLocation, readCredentials } from '../core/credentials';
import { defaultConfigDir, envValueForConfigDir } from '../core/paths';
import { liveSessions } from '../core/sessions';
import { config } from './config';
import { errMsg, log } from './log';
import { Profile, ProfileRegistry } from './profiles';
import { TokenProvider } from './tokens';
import { Vault } from './vault';

export const OFFICIAL_EXTENSION_ID = 'anthropic.claude-code';

export interface SwitchOptions {
  quiet?: boolean;
  /** already warned about running processes (handoff flow does it itself) */
  skipRunningCheck?: boolean;
}

export class AccountSwitcher {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: ProfileRegistry,
    private readonly vault: Vault,
    private readonly tokens: TokenProvider,
  ) {}

  /** Make this window's terminals / the official extension point at the active account. */
  async applyEnvironment(): Promise<boolean> {
    const p = this.registry.active();
    const value = config.mode === 'isolated' && p ? envValueForConfigDir(p.configDir) : undefined;
    const coll = this.context.environmentVariableCollection;
    coll.persistent = true;
    coll.description = new vscode.MarkdownString(p ? `Claude 帳號：**${p.label}**` : 'Claude 帳號');
    if (value) coll.replace('CLAUDE_CONFIG_DIR', value);
    else coll.delete('CLAUDE_CONFIG_DIR');
    return this.syncOfficialExtension(value);
  }

  /** Mirror CLAUDE_CONFIG_DIR into `claudeCode.environmentVariables`. Returns true if settings changed. */
  private async syncOfficialExtension(value: string | undefined): Promise<boolean> {
    if (!config.syncOfficialExtension || !vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID)) return false;
    let target = config.officialExtensionTarget;
    if (target === vscode.ConfigurationTarget.Workspace && !vscode.workspace.workspaceFolders?.length) target = vscode.ConfigurationTarget.Global;
    try {
      const c = vscode.workspace.getConfiguration('claudeCode');
      const inspected = c.inspect<any[]>('environmentVariables');
      const current = (target === vscode.ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue) ?? [];
      const next = (Array.isArray(current) ? current : []).filter((e) => e?.name !== 'CLAUDE_CONFIG_DIR');
      if (value) next.push({ name: 'CLAUDE_CONFIG_DIR', value });
      if (JSON.stringify(next) === JSON.stringify(current)) return false;
      await c.update('environmentVariables', next.length ? next : undefined, target);
      log.info(`已更新 claudeCode.environmentVariables（CLAUDE_CONFIG_DIR=${value ?? '未設定'}）`);
      return true;
    } catch (err) {
      log.warn(`無法同步官方 Claude Code 擴充套件設定：${errMsg(err)}`);
      return false;
    }
  }

  async switchTo(profileId: string, opts: SwitchOptions = {}): Promise<boolean> {
    const target = this.registry.get(profileId);
    if (!target) return false;
    const current = this.registry.active();
    const binding = this.registry.binding();
    if (binding?.lock && binding.profileId !== target.id) {
      const bound = this.registry.get(binding.profileId);
      const ok = await vscode.window.showWarningMessage(
        `此工作區已鎖定使用「${bound?.label}」。確定要改用「${target.label}」並解除鎖定嗎？`,
        { modal: true },
        '解除鎖定並切換',
      );
      if (!ok) return false;
      await this.registry.setBinding({ ...binding, lock: false });
    }
    if (current?.id === target.id && config.mode === 'isolated') {
      await this.applyEnvironment();
      return true;
    }
    const ok = config.mode === 'swap' ? await this.swapTo(target, current, opts) : true;
    if (!ok) return false;
    await this.registry.setActive(target.id);
    const officialChanged = await this.applyEnvironment();
    log.info(`切換帳號：${current?.label ?? '—'} → ${target.label}（${config.mode}）`);
    if (!opts.quiet) this.announce(target, officialChanged);
    return true;
  }

  private announce(target: Profile, officialChanged: boolean): void {
    const actions = ['開啟 Claude 終端機'];
    const official = !!vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID);
    if (official && (officialChanged || config.mode === 'swap')) actions.push('重新載入視窗');
    const tail =
      config.mode === 'isolated'
        ? '新開的終端機會使用此帳號；已開啟的終端機需重新啟動（或用「切換並接續對話」）。'
        : '執行中的 Claude Code 需重新啟動才會改用新帳號。';
    void vscode.window.showInformationMessage(`已切換到「${target.label}」。${tail}`, ...actions).then((pick) => {
      if (pick === actions[0]) void vscode.commands.executeCommand('claudeAccounts.openTerminal', target.id);
      if (pick === '重新載入視窗') void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  }

  // ─── swap mode ────────────────────────────────────────────────────────────

  private async swapTo(target: Profile, current: Profile | undefined, opts: SwitchOptions): Promise<boolean> {
    if (current?.id === target.id) return true;
    const entry = await this.vault.get(target.id);
    if (!entry) {
      void vscode.window.showErrorMessage(`「${target.label}」尚未儲存登入憑證，請先用「新增帳號」登入或「儲存目前登入」。`);
      return false;
    }
    if (!opts.skipRunningCheck && !(await this.confirmNoRunning())) return false;

    const saved = await this.captureLive();
    if (saved.kind === 'unknown') {
      const pick = await vscode.window.showWarningMessage(
        `目前 ~/.claude 登入的帳號（${saved.identity?.email ?? '未知'}）尚未儲存，切換後將無法切回。要先儲存它嗎？`,
        { modal: true },
        '儲存後切換',
        '直接切換',
      );
      if (!pick) return false;
      if (pick === '儲存後切換') {
        const label = await vscode.window.showInputBox({ prompt: '為目前登入的帳號命名', value: saved.identity?.email ?? '原帳號' });
        if (!label) return false;
        await this.saveLiveAs(label);
      }
    }

    let credentials = entry.credentials;
    const blob = parseCredentialBlob(credentials);
    if (blob?.oauth && isExpired(blob.oauth) && blob.oauth.refreshToken) {
      try {
        await this.tokens.refresh(target); // vault-owned, safe to rotate
        credentials = (await this.vault.get(target.id))?.credentials ?? credentials;
      } catch (err) {
        log.warn(`切換前更新「${target.label}」token 失敗（Claude Code 啟動時會再試）：${errMsg(err)}`);
      }
    }
    const dir = defaultConfigDir();
    const location = (await readCredentials(dir))?.location ?? primaryCredentialLocation(dir);
    try {
      await location.write(credentials);
      if (entry.oauthAccount) await writeOAuthAccount(dir, entry.oauthAccount);
    } catch (err) {
      void vscode.window.showErrorMessage(`切換失敗：${errMsg(err)}`);
      return false;
    }
    return true;
  }

  private async confirmNoRunning(): Promise<boolean> {
    const running = await liveSessions(defaultConfigDir());
    if (!running.length) return true;
    const pick = await vscode.window.showWarningMessage(
      `有 ${running.length} 個 Claude Code 程序正在使用 ~/.claude 的登入狀態。它們會繼續使用舊帳號，並可能在更新 token 時把舊帳號寫回。建議先結束它們（/exit）再切換。`,
      { modal: true },
      '仍要切換',
    );
    return pick === '仍要切換';
  }

  /** Save the live ~/.claude credentials into the vault of whichever profile they belong to. */
  async captureLive(): Promise<{ kind: 'saved'; profile: Profile } | { kind: 'unknown'; identity?: AccountIdentity } | { kind: 'none' }> {
    const dir = defaultConfigDir();
    const live = await readCredentials(dir);
    if (!live?.blob.oauth) return { kind: 'none' };
    const oauthAccount = await readOAuthAccountRaw(dir);
    let identity = identityFromOAuthAccount(oauthAccount);
    try {
      if (!isExpired(live.blob.oauth)) identity = mergeIdentity(identity, await fetchProfile(live.blob.oauth.accessToken));
    } catch {
      /* offline: trust oauthAccount */
    }
    let profile = this.registry.byIdentity(identity);
    if (!profile) {
      const active = this.registry.active();
      if (active && !active.identity?.accountUuid && !active.identity?.email) profile = active;
    }
    if (!profile) return { kind: 'unknown', identity };
    await this.vault.set(profile.id, { credentials: live.blob.raw, oauthAccount, capturedAt: Date.now() });
    await this.registry.update(profile.id, {
      vault: true,
      identity: mergeIdentity(identity, {
        subscriptionType: live.blob.oauth.subscriptionType ?? undefined,
        rateLimitTier: live.blob.oauth.rateLimitTier ?? undefined,
      }),
    });
    return { kind: 'saved', profile };
  }

  /**
   * Swap mode: register the currently logged-in ~/.claude account as a profile.
   * If `intoProfileId` is given (a placeholder created before login), the credentials go there —
   * unless the identity already belongs to another saved profile, in which case that one is used.
   */
  async saveLiveAs(label: string, intoProfileId?: string): Promise<Profile | undefined> {
    const dir = defaultConfigDir();
    const live = await readCredentials(dir);
    if (!live?.blob.oauth) {
      void vscode.window.showWarningMessage('~/.claude 目前沒有登入的帳號。');
      return undefined;
    }
    const oauthAccount = await readOAuthAccountRaw(dir);
    let identity = identityFromOAuthAccount(oauthAccount);
    try {
      if (!isExpired(live.blob.oauth)) identity = mergeIdentity(identity, await fetchProfile(live.blob.oauth.accessToken));
    } catch {
      /* ignore */
    }
    identity = mergeIdentity(identity, { subscriptionType: live.blob.oauth.subscriptionType ?? undefined, rateLimitTier: live.blob.oauth.rateLimitTier ?? undefined });
    // The auto-created "預設" profile is only a placeholder until a login is captured into it.
    const active = this.registry.active();
    const placeholder = active && !active.vault && !active.identity?.accountUuid && !active.identity?.email ? active : undefined;
    const matched = this.registry.byIdentity(identity);
    const existing = matched ?? this.registry.get(intoProfileId) ?? placeholder;
    const profile = existing ?? (await this.registry.add({ label, configDir: dir, identity, vault: true }));
    await this.vault.set(profile.id, { credentials: live.blob.raw, oauthAccount, capturedAt: Date.now() });
    // A profile that never had a captured login (auto-created placeholder) takes the user's label.
    await this.registry.update(profile.id, { vault: true, identity, ...(existing && !existing.vault ? { label } : {}) });
    return this.registry.get(profile.id) ?? profile;
  }

  /** Swap mode: notice when someone ran /login by hand and the live account changed. */
  private reconciling = false;
  async reconcileLiveIdentity(): Promise<void> {
    if (config.mode !== 'swap' || this.reconciling) return;
    this.reconciling = true;
    try {
      await this.reconcileInner();
    } finally {
      this.reconciling = false;
    }
  }

  private async reconcileInner(): Promise<void> {
    const identity = identityFromOAuthAccount(await readOAuthAccountRaw(defaultConfigDir()));
    if (!identity) return;
    const active = this.registry.active();
    const match = this.registry.byIdentity(identity);
    if (match && match.id !== active?.id) {
      await this.registry.setActive(match.id);
      log.info(`偵測到 ~/.claude 的登入帳號已變為「${match.label}」`);
    } else if (!match && active && (active.identity?.accountUuid || active.identity?.email) && active.identity.accountUuid !== identity.accountUuid) {
      const key = `claudeAccounts.ignoredIdentity.${identity.accountUuid ?? identity.email}`;
      if (this.context.globalState.get(key)) return;
      const pick = await vscode.window.showInformationMessage(
        `偵測到 ~/.claude 改為登入 ${identity.email ?? '新帳號'}，要儲存為一個帳號嗎？`,
        '儲存',
        '忽略',
      );
      if (pick === '忽略') await this.context.globalState.update(key, true);
      if (pick === '儲存') {
        const label = await vscode.window.showInputBox({ prompt: '帳號名稱', value: identity.organizationName ?? identity.email ?? '' });
        if (label) {
          const p = await this.saveLiveAs(label);
          if (p) await this.registry.setActive(p.id);
        }
      }
    }
  }
}
