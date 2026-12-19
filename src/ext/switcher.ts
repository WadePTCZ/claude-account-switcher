/**
 * Switching accounts.
 *  isolated mode — each account is its own CLAUDE_CONFIG_DIR. Switching only changes which dir this
 *                  VS Code window's terminals (and optionally the official Claude Code extension) use.
 *  swap mode     — one shared ~/.claude. Switching swaps the live credentials + oauthAccount with the
 *                  target's copy from the vault (after saving the outgoing account's fresh tokens).
 */
import * as vscode from 'vscode';
import { fetchProfile } from '../core/anthropicApi';
import { ACCOUNT_DIALOG_ENV } from '../core/claudeCli';
import { AccountIdentity, identityFromOAuthAccount, mergeIdentity, readOAuthAccountRaw, writeOAuthAccount } from '../core/accountInfo';
import { isExpired, parseCredentialBlob, primaryCredentialLocation, readCredentials } from '../core/credentials';
import { defaultConfigDir, envValueForConfigDir } from '../core/paths';
import { labelMatchesTitles, listSessionsForCwd, liveSessions, SessionInfo } from '../core/sessions';
import { config } from './config';
import { errMsg, log } from './log';
import { OFFICIAL_EXTENSION_ID, OfficialPanel } from './officialPanel';
import { Profile, ProfileRegistry } from './profiles';
import { TokenProvider } from './tokens';
import { Vault } from './vault';

/** Official-panel tabs to close before a swap and reopen (same conversation) right after it. */
interface ReopenPlan {
  items: { tab: vscode.Tab; session: SessionInfo }[];
}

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
    private readonly panel: OfficialPanel,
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

  /**
   * Mirror CLAUDE_CONFIG_DIR and the account-dialog switch (handoff.allowAccountSwitch) into
   * `claudeCode.environmentVariables`. Returns true if settings changed.
   */
  private async syncOfficialExtension(value: string | undefined): Promise<boolean> {
    if (!config.syncOfficialExtension || !vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID)) return false;
    let target = config.officialExtensionTarget;
    if (target === vscode.ConfigurationTarget.Workspace && !vscode.workspace.workspaceFolders?.length) target = vscode.ConfigurationTarget.Global;
    try {
      const c = vscode.workspace.getConfiguration('claudeCode');
      const inspected = c.inspect<any[]>('environmentVariables');
      const current = (target === vscode.ConfigurationTarget.Global ? inspected?.globalValue : inspected?.workspaceValue) ?? [];
      const allowSwitch = config.allowAccountSwitch;
      const next = (Array.isArray(current) ? current : []).filter((e) => e?.name !== 'CLAUDE_CONFIG_DIR' && e?.name !== ACCOUNT_DIALOG_ENV);
      if (value) next.push({ name: 'CLAUDE_CONFIG_DIR', value });
      // The panel reads this list each time it starts Claude Code, so a reopened conversation goes on under the new account.
      if (allowSwitch) next.push({ name: ACCOUNT_DIALOG_ENV, value: '1' });
      if (JSON.stringify(next) === JSON.stringify(current)) return false;
      await c.update('environmentVariables', next.length ? next : undefined, target);
      log.info(`已更新 claudeCode.environmentVariables（CLAUDE_CONFIG_DIR=${value ?? '未設定'}，${ACCOUNT_DIALOG_ENV}=${allowSwitch ? '1' : '未設定'}）`);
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
    const result = config.mode === 'swap' ? await this.swapTo(target, current, opts) : { ok: true, reopen: undefined };
    if (!result.ok) return false;
    await this.registry.setActive(target.id);
    const officialChanged = await this.applyEnvironment();
    log.info(`切換帳號：${current?.label ?? '—'} → ${target.label}（${config.mode}）`);
    let reopened = 0;
    for (const { session, column } of result.reopen ?? []) {
      if (await this.panel.openSession(session.id, { viewColumn: column })) reopened++;
    }
    if (!opts.quiet) this.announce(target, officialChanged, reopened);
    return true;
  }

  private announce(target: Profile, officialChanged: boolean, reopened = 0): void {
    const official = this.panel.installed();
    const actions: string[] = [];
    let tail: string;
    if (config.mode === 'swap') {
      tail = reopened
        ? `已用新帳號重新開啟 ${reopened} 個 Claude Code 面板分頁，可以直接接著輸入。`
        : official
          ? '官方面板已開啟的對話：直接輸入通常就會改用新帳號；若仍顯示額度已用完，按「重開目前對話」。終端機中的 Claude Code 則需重新啟動。'
          : '執行中的 Claude Code 可能要重新啟動才會改用新帳號。';
      if (official && !reopened) actions.push('重開目前對話');
    } else {
      tail = '新開的終端機會使用此帳號；已開啟的終端機需重新啟動（或用「切換並接續對話」）。';
      if (official && officialChanged) actions.push('重新載入視窗');
    }
    actions.push('開啟 Claude 終端機');
    void vscode.window.showInformationMessage(`已切換到「${target.label}」。${tail}`, ...actions).then((pick) => {
      if (pick === '開啟 Claude 終端機') void vscode.commands.executeCommand('claudeAccounts.openTerminal', target.id);
      if (pick === '重開目前對話') void vscode.commands.executeCommand('claudeAccounts.reopenInPanel');
      if (pick === '重新載入視窗') void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  }

  // ─── swap mode ────────────────────────────────────────────────────────────

  private async swapTo(
    target: Profile,
    current: Profile | undefined,
    opts: SwitchOptions,
  ): Promise<{ ok: boolean; reopen?: { session: SessionInfo; column: vscode.ViewColumn | undefined }[] }> {
    const fail = { ok: false };
    if (current?.id === target.id) return { ok: true };
    const entry = await this.vault.get(target.id);
    if (!entry) {
      void vscode.window.showErrorMessage(`「${target.label}」尚未儲存登入憑證，請先用「新增帳號」登入或「儲存目前登入」。`);
      return fail;
    }
    let plan: ReopenPlan = { items: [] };
    if (!opts.skipRunningCheck) {
      const checked = await this.checkRunning(target);
      if (!checked) return fail;
      plan = checked;
    }
    // Close the tabs we'll reopen *before* swapping, so their old processes can't touch the credentials.
    const reopen: { session: SessionInfo; column: vscode.ViewColumn | undefined }[] = [];
    for (const it of plan.items) reopen.push({ session: it.session, column: await this.panel.closeTabs([it.tab]) });

    const saved = await this.captureLive();
    if (saved.kind === 'unknown') {
      const pick = await vscode.window.showWarningMessage(
        `目前 ~/.claude 登入的帳號（${saved.identity?.email ?? '未知'}）尚未儲存，切換後將無法切回。要先儲存它嗎？`,
        { modal: true },
        '儲存後切換',
        '直接切換',
      );
      if (!pick) return fail;
      if (pick === '儲存後切換') {
        const label = await vscode.window.showInputBox({ prompt: '為目前登入的帳號命名', value: saved.identity?.email ?? '原帳號' });
        if (!label) return fail;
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
      return fail;
    }
    return { ok: true, reopen };
  }

  /**
   * Swap mode: Claude Code already running on ~/.claude (panel tabs, terminals). Instead of a blanket
   * "close everything" warning, explain what happens and offer to reopen the panel tabs we can identify
   * (same conversation, new account). Returns undefined if the user cancels.
   */
  private async checkRunning(target: Profile): Promise<ReopenPlan | undefined> {
    const running = await liveSessions(defaultConfigDir());
    const tabs = this.panel.claudeTabs();
    if (!running.length && !tabs.length) return { items: [] };
    const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const sessions = tabs.length && first ? await listSessionsForCwd(defaultConfigDir(), first, 40) : [];
    const items: ReopenPlan['items'] = [];
    for (const tab of tabs) {
      const hit = sessions.filter((s) => labelMatchesTitles(tab.label, s.titles)).sort((a, b) => b.mtime - a.mtime)[0];
      if (hit && this.panel.canReopen(hit) && !items.some((i) => i.session.id === hit.id)) items.push({ tab, session: hit });
    }
    const canReopen = items.length > 0 && !!(await this.panel.openMethod());
    const others = Math.max(0, running.length - items.length);
    const detail = [
      tabs.length ? `官方 Claude Code 面板開著 ${tabs.length} 個對話分頁${running.length ? `，共 ${running.length} 個 Claude Code 在執行` : ''}。` : `有 ${running.length} 個 Claude Code 在執行。`,
      '切換後，執行中的 Claude Code 可能在下一次請求時就改用新帳號，也可能要重新開啟才生效。',
      canReopen ? `「切換並重開分頁」會關閉 ${items.map((i) => `「${i.tab.label}」`).join('、')}，再以「${target.label}」重新開啟同一段對話（內容不會遺失）。` : '',
      canReopen && others ? `其餘 ${others} 個（終端機或無法辨識的分頁）維持原狀。` : '',
      '若有回合正在執行，建議等它完成再切換。',
    ]
      .filter(Boolean)
      .join('\n');
    const buttons = canReopen ? ['切換並重開分頁', '只切換'] : ['切換'];
    const pick = await vscode.window.showWarningMessage(`切換到「${target.label}」`, { modal: true, detail }, ...buttons);
    if (!pick) return undefined;
    return pick === '切換並重開分頁' ? { items } : { items: [] };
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
