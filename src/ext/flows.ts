/** User-facing flows: add / import / login / rename / remove / bind / handoff. */
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { isOrgPlan, planLabel, readIdentity, readOAuthAccountRaw, sameLogin } from '../core/accountInfo';
import { readCredentials } from '../core/credentials';
import { exists, writeFileAtomic } from '../core/fsx';
import { defaultConfigDir, homeDir, isDefaultConfigDir, isInsideProjectsDir, normalizeDir, samePath, slugify } from '../core/paths';
import {
  buildHandoffBrief,
  executeSessionCopy,
  listSessionsForCwd,
  liveSessions,
  planSessionCopy,
  SessionInfo,
} from '../core/sessions';
import { linkSharedItems } from '../core/sharedConfig';
import { installBridge, uninstallBridge, writeBridgeScript } from '../core/statuslineBridge';
import { formatAgo, formatDuration, formatTokens } from '../core/usageMath';
import { config } from './config';
import { errMsg, log } from './log';
import { ProfileView, UsageMonitor } from './monitor';
import { Profile, ProfileRegistry } from './profiles';
import { OfficialPanel } from './officialPanel';
import { AccountSwitcher } from './switcher';
import { ClaudeTerminals } from './terminals';
import { TokenProvider } from './tokens';
import { Vault } from './vault';

export type HandoffDest = 'panel' | 'terminal';

/** Duplicate-login warnings the user chose not to see again (keys of profile-id groups). */
const IGNORED_SAME_LOGIN = 'claudeAccounts.ignoredSameLogin';

export class Flows {
  /** Warnings already shown in this window (checkAccounts runs on every registry change). */
  private readonly warned = new Set<string>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: ProfileRegistry,
    private readonly vault: Vault,
    private readonly tokens: TokenProvider,
    private readonly monitor: UsageMonitor,
    private readonly switcher: AccountSwitcher,
    private readonly terminals: ClaudeTerminals,
    private readonly panel: OfficialPanel,
  ) {}

  private get storageDir(): string {
    return this.context.globalStorageUri.fsPath;
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  usageSummary(v: ProfileView | undefined): string {
    if (!v) return '';
    const parts: string[] = [];
    if (typeof v.fiveHour?.utilization === 'number') parts.push(`5h ${Math.round(v.fiveHour.utilization)}%`);
    if (typeof v.sevenDay?.utilization === 'number') parts.push(`7d ${Math.round(v.sevenDay.utilization)}%`);
    if (!parts.length && v.error) parts.push(v.error.kind === 'nocreds' ? '未登入' : v.error.kind === 'expired' ? 'Token 過期' : '無資料');
    return parts.join(' · ');
  }

  async pickProfile(placeHolder: string, opts: { excludeId?: string; recommend?: boolean } = {}): Promise<Profile | undefined> {
    const views = this.monitor.views();
    const best = opts.recommend ? this.monitor.recommend(opts.excludeId) : undefined;
    const items = this.registry
      .usable()
      .filter((p) => p.id !== opts.excludeId)
      .map((p) => {
        const v = views.find((x) => x.profile.id === p.id);
        const plan = p.identity?.subscriptionType ? planLabel(p.identity.subscriptionType, p.identity.rateLimitTier) : '';
        return {
          label: `${v?.isActive ? '$(check) ' : ''}${p.label}${best?.profile.id === p.id ? '  $(star-full) 建議' : ''}`,
          description: [plan, this.usageSummary(v)].filter(Boolean).join(' · '),
          detail: [p.identity?.email, p.identity?.organizationName && isOrgPlan(p.identity.subscriptionType) ? p.identity.organizationName : undefined, config.mode === 'isolated' ? tildify(p.configDir) : undefined]
            .filter(Boolean)
            .join(' · '),
          profile: p,
        };
      })
      .sort((a, b) => (a.profile.id === best?.profile.id ? -1 : b.profile.id === best?.profile.id ? 1 : 0));
    if (!items.length) {
      void vscode.window.showInformationMessage('沒有其他可用的帳號，請先新增帳號。', '新增帳號').then((p) => p && this.addAccount());
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true });
    return pick?.profile;
  }

  private async pickWorkspaceCwd(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length <= 1) return folders[0]?.uri.fsPath;
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const fromEditor = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
    const pick = await vscode.window.showQuickPick(
      folders.map((f) => ({ label: f.name, description: f.uri.fsPath, cwd: f.uri.fsPath, picked: f === fromEditor })),
      { placeHolder: '要接續哪個資料夾中的對話？' },
    );
    return pick?.cwd;
  }

  profileOfSession(s: SessionInfo): Profile | undefined {
    return config.mode === 'swap' ? this.registry.active() : this.registry.byDir(s.configDir);
  }

  /** An added account whose login never completed: nothing saved for it, no account ever identified. */
  private async neverLoggedIn(p: Profile): Promise<boolean> {
    if (p.vault || p.identity?.accountUuid || p.identity?.email || p.id === this.registry.defaultProfile().id) return false;
    // Swap-mode entries share ~/.claude, whose credentials belong to whoever is logged in there.
    return isDefaultConfigDir(p.configDir) || !(await readCredentials(p.configDir));
  }

  /** Inside some config dir's projects/ (Claude Code's conversation transcripts) — never a config dir. */
  private inProjectsDir(dir: string): boolean {
    return isInsideProjectsDir(dir, this.registry.list().map((p) => p.configDir));
  }

  // ─── add / import / login ─────────────────────────────────────────────────

  async addAccount(): Promise<void> {
    const label = await vscode.window.showInputBox({
      title: '新增 Claude 帳號',
      prompt: '帳號名稱（只是顯示用）',
      placeHolder: '例如：個人 Pro、公司 Team',
      validateInput: async (v) => {
        const name = v.trim();
        if (!name) return '請輸入名稱';
        const same = this.registry.list().find((p) => p.label === name);
        if (!same) return undefined;
        if (!(await this.neverLoggedIn(same))) return '已有同名帳號';
        return { message: `「${name}」先前沒有完成登入，按 Enter 會取代它重新新增。`, severity: vscode.InputBoxValidationSeverity.Info };
      },
    });
    if (!label?.trim()) return;
    const same = this.registry.list().find((p) => p.label === label.trim());
    if (same) {
      if (!(await this.neverLoggedIn(same))) {
        void vscode.window.showWarningMessage(`已有名為「${same.label}」的帳號。`);
        return;
      }
      await this.registry.remove(same.id); // an earlier attempt whose login never completed: start over
    }
    if (config.mode === 'swap') return this.addAccountSwap(label.trim());

    const root = normalizeDir(config.profilesRoot);
    const suggested = path.join(root, slugify(label));
    const defaultUsed = !!this.registry.byDir(defaultConfigDir());
    type DirPick = vscode.QuickPickItem & { action: 'new' | 'existing' | 'default' };
    const choices: DirPick[] = [
      { label: '$(new-folder) 建立新的設定目錄', description: tildify(suggested), action: 'new' },
      { label: '$(folder-opened) 使用既有的設定目錄…', description: '例如之前用 CLAUDE_CONFIG_DIR 建立的 ~/.claude-work', action: 'existing' },
    ];
    if (!defaultUsed) choices.push({ label: '$(home) 使用預設目錄', description: '~/.claude', action: 'default' });
    const dirPick = await vscode.window.showQuickPick(choices, { title: `「${label}」的 Claude 設定目錄`, placeHolder: '每個帳號使用獨立的設定目錄（登入狀態、對話紀錄分開保存）' });
    if (!dirPick) return;

    let dir = suggested;
    if (dirPick.action === 'default') dir = defaultConfigDir();
    if (dirPick.action === 'existing') {
      for (;;) {
        const uris = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, defaultUri: vscode.Uri.file(homeDir()), openLabel: '使用此目錄' });
        if (!uris?.[0]) return;
        dir = uris[0].fsPath;
        if (!this.inProjectsDir(dir)) break;
        const again = await vscode.window.showWarningMessage(
          projectsDirMessage(dir),
          { modal: true, detail: '請選擇設定目錄本身（例如 ~/.claude-work，裡面會有 .claude.json、projects 等），或改用「建立新的設定目錄」。' },
          '重新選擇',
        );
        if (!again) return;
      }
    }
    dir = normalizeDir(dir);
    if (this.inProjectsDir(dir)) {
      // Only reachable through a profilesRoot setting that points into a projects folder.
      void vscode.window.showErrorMessage(`${projectsDirMessage(dir)}請修改設定 claudeAccounts.profilesRoot。`);
      return;
    }
    if (this.registry.byDir(dir)) {
      void vscode.window.showWarningMessage(`此目錄已被「${this.registry.byDir(dir)!.label}」使用。`);
      return;
    }
    await fsp.mkdir(dir, { recursive: true });
    const profile = await this.registry.add({ label: label.trim(), configDir: dir });

    if (!isDefaultConfigDir(dir) && (await exists(defaultConfigDir()))) {
      const share = await vscode.window.showQuickPick(
        [
          { label: '$(link) 共用 ~/.claude 的個人設定', description: config.sharedItems.join('、'), share: true },
          { label: '$(circle-slash) 不共用（完全獨立）', share: false },
        ],
        { title: '要讓這個帳號沿用你在 ~/.claude 的設定嗎？', placeHolder: '登入狀態與對話紀錄一定分開；這裡只影響 settings、CLAUDE.md、agents、skills 等' },
      );
      if (share?.share) await this.linkShared(profile, true);
    }
    const creds = await readCredentials(dir);
    if (creds) {
      void vscode.window.showInformationMessage(`已加入「${profile.label}」（目錄內已有登入憑證）。`);
      await this.monitor.refresh(profile.id);
      return;
    }
    await this.login(profile);
  }

  private async addAccountSwap(label: string): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(save) 儲存目前在 ~/.claude 登入的帳號', action: 'capture' },
        { label: '$(sign-in) 登入另一個帳號', description: '登入後取代目前的登入狀態（原帳號會先存起來）', action: 'login' },
      ],
      { title: `新增「${label}」` },
    );
    if (!pick) return;
    if (pick.action === 'capture') {
      const p = await this.switcher.saveLiveAs(label);
      if (p) {
        await this.registry.setActive(p.id);
        void vscode.window.showInformationMessage(`已儲存「${p.label}」${p.identity?.email ? `（${p.identity.email}）` : ''}。`);
        await this.monitor.refresh(p.id);
      }
      return;
    }
    await this.addAccountSwapLogin(label);
  }

  /** Swap mode: log another account into ~/.claude (keeping the outgoing login) and save it as `label`. */
  private async addAccountSwapLogin(label: string): Promise<void> {
    const saved = await this.switcher.captureLive();
    if (saved.kind === 'unknown') {
      const keep = await vscode.window.showWarningMessage(
        `目前登入的 ${saved.identity?.email ?? '帳號'} 尚未儲存，登入新帳號後會被取代。要先儲存嗎？`,
        { modal: true },
        '先儲存',
        '不用',
      );
      if (!keep) return;
      if (keep === '先儲存') {
        const name = await vscode.window.showInputBox({ prompt: '為目前登入的帳號命名', value: saved.identity?.email ?? '' });
        if (!name) return;
        await this.switcher.saveLiveAs(name);
      }
    }
    const profile = await this.registry.add({ label, configDir: defaultConfigDir() });
    await this.login(profile, true);
  }

  /** Run `claude auth login` in a terminal for the profile, then wait for credentials to appear/change. */
  async login(profile: Profile, swapCapture = false): Promise<void> {
    const dir = config.mode === 'swap' ? defaultConfigDir() : profile.configDir;
    if (config.mode === 'swap' && !swapCapture) await this.switcher.captureLive(); // keep the outgoing login
    const before = (await readCredentials(dir))?.blob.oauth?.accessToken;
    this.terminals.open(profile, { args: config.loginArgs, title: `Claude 登入 · ${profile.label}` });
    const ok = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `等待「${profile.label}」完成登入…（在終端機中依指示操作瀏覽器登入）`, cancellable: true },
      async (_progress, cancel) => {
        const deadline = Date.now() + 10 * 60_000;
        while (!cancel.isCancellationRequested && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2500));
          const now = (await readCredentials(dir))?.blob.oauth?.accessToken;
          if (now && now !== before) return true;
        }
        return false;
      },
    );
    if (!ok) {
      if (swapCapture) {
        // A new swap-mode account only becomes usable once a login is saved into it; don't leave an
        // entry behind that is hidden everywhere yet still holds the name.
        await this.registry.remove(profile.id);
        void vscode.window
          .showWarningMessage(`沒有偵測到「${profile.label}」的登入，未新增此帳號。`, '重新登入')
          .then((pick) => pick && this.addAccountSwapLogin(profile.label));
        return;
      }
      const remove = `移除「${profile.label}」`;
      const actions = (await this.neverLoggedIn(this.registry.get(profile.id) ?? profile)) ? ['重新登入', remove] : ['重新登入'];
      void vscode.window.showWarningMessage(`尚未偵測到「${profile.label}」的登入。完成登入後可按面板上的「重新整理」。`, ...actions).then((pick) => {
        if (pick === '重新登入') void vscode.commands.executeCommand('claudeAccounts.loginAccount', profile.id);
        if (pick === remove) void vscode.commands.executeCommand('claudeAccounts.removeAccount', profile.id);
      });
      return;
    }
    if (swapCapture || config.mode === 'swap') {
      const p = await this.switcher.saveLiveAs(profile.label, profile.id);
      // saveLiveAs fills the placeholder — unless this login belongs to an account that is already saved.
      const already = swapCapture && p && p.id !== profile.id && this.registry.get(profile.id) ? p : undefined;
      if (already) await this.registry.remove(profile.id);
      if (p) await this.registry.setActive(p.id);
      if (already) {
        await this.monitor.refresh(already.id);
        void vscode.window
          .showWarningMessage(
            `這次登入的是已經存在的「${already.label}」${already.identity?.email ? `（${already.identity.email}）` : ''}，所以沒有新增「${profile.label}」。` +
              '通常是瀏覽器還登入著原本的帳號；請先在瀏覽器登出 claude.ai（或切換帳號）再重新登入。',
            '重新登入',
          )
          .then((pick) => pick && this.addAccountSwapLogin(profile.label));
        return;
      }
    } else {
      const identity = await readIdentity(dir);
      if (identity) await this.registry.update(profile.id, { identity });
    }
    await this.monitor.refresh(config.mode === 'swap' ? this.registry.activeId() : profile.id);
    const fresh = this.registry.get(config.mode === 'swap' ? this.registry.activeId() : profile.id);
    void vscode.window.showInformationMessage(`「${fresh?.label ?? profile.label}」登入成功${fresh?.identity?.email ? `：${fresh.identity.email}` : ''}`);
  }

  async importAccounts(): Promise<void> {
    if (config.mode === 'swap') {
      const label = await vscode.window.showInputBox({ prompt: '為目前 ~/.claude 登入的帳號命名' });
      if (label) await this.switcher.saveLiveAs(label);
      return;
    }
    const candidates = new Set<string>();
    const home = homeDir();
    for (const n of await fsp.readdir(home).catch(() => [] as string[])) {
      if (n.startsWith('.claude') && n !== '.claude.json' && !n.endsWith('.json')) candidates.add(path.join(home, n));
    }
    const root = normalizeDir(config.profilesRoot);
    for (const n of await fsp.readdir(root).catch(() => [] as string[])) candidates.add(path.join(root, n));
    const items: (vscode.QuickPickItem & { dir: string })[] = [];
    for (const c of candidates) {
      const st = await fsp.stat(c).catch(() => undefined);
      if (!st?.isDirectory() || this.registry.byDir(c) || this.inProjectsDir(c)) continue;
      const hasConfig = (await exists(path.join(c, '.claude.json'))) || (await exists(path.join(c, 'projects'))) || (await readCredentials(c));
      if (!hasConfig) continue;
      const id = await readIdentity(c);
      items.push({ label: path.basename(c), description: tildify(c), detail: id?.email ? `${id.email}${id.organizationName ? ' · ' + id.organizationName : ''}` : '（未偵測到登入帳號）', dir: c });
    }
    if (!items.length) {
      void vscode.window.showInformationMessage('找不到可匯入的 Claude 設定目錄（~/.claude-* 或設定的 profilesRoot 底下）。可用「新增帳號 → 使用既有的設定目錄」手動指定。');
      return;
    }
    const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: '選擇要匯入的設定目錄' });
    for (const p of picks ?? []) {
      const id = await readIdentity(p.dir);
      const label = id?.email || path.basename(p.dir).replace(/^\.claude-?/, '') || p.dir;
      const prof = await this.registry.add({ label, configDir: p.dir, identity: id });
      void this.monitor.refresh(prof.id);
    }
    if (picks?.length) void vscode.window.showInformationMessage(`已匯入 ${picks.length} 個帳號，可在面板上重新命名。`);
  }

  // ─── manage ───────────────────────────────────────────────────────────────

  async rename(profile: Profile): Promise<void> {
    const label = await vscode.window.showInputBox({ prompt: '新名稱', value: profile.label });
    if (label?.trim()) await this.registry.update(profile.id, { label: label.trim() });
  }

  async remove(profile: Profile): Promise<void> {
    if (this.registry.list().length <= 1) {
      void vscode.window.showWarningMessage('至少需要保留一個帳號。');
      return;
    }
    const detail =
      config.mode === 'isolated'
        ? `只會從清單移除，不會刪除 ${tildify(profile.configDir)} 目錄（登入狀態與對話紀錄都保留）。`
        : '會一併刪除此擴充套件保存的登入憑證副本。';
    const ok = await vscode.window.showWarningMessage(`移除帳號「${profile.label}」？`, { modal: true, detail }, '移除');
    if (ok !== '移除') return;
    const wasActive = this.registry.activeId() === profile.id;
    await this.vault.delete(profile.id);
    await this.registry.remove(profile.id);
    if (wasActive && config.mode === 'isolated') await this.switcher.applyEnvironment();
  }

  /**
   * Warn (once per window) about accounts that can't be what was meant: a config dir inside a
   * projects/ conversation folder, or several accounts that are really the same login.
   */
  checkAccounts(): void {
    const usable = this.registry.usable();
    for (const p of usable) {
      const key = `dir|${p.id}`;
      if (this.warned.has(key) || !this.inProjectsDir(p.configDir)) continue;
      this.warned.add(key);
      const remove = `移除「${p.label}」`;
      void vscode.window
        .showWarningMessage(`「${p.label}」的設定目錄 ${tildify(p.configDir)} 位於 Claude Code 存放對話紀錄的 projects 資料夾內，不是有效的設定目錄。建議移除此帳號，再用「新增帳號」重新設定。`, remove)
        .then((pick) => pick && vscode.commands.executeCommand('claudeAccounts.removeAccount', p.id));
    }

    const groups: Profile[][] = [];
    for (const p of usable) {
      const g = groups.find((x) => sameLogin(x[0].identity, p.identity));
      if (g) g.push(p);
      else groups.push([p]);
    }
    const ignored = this.context.globalState.get<string[]>(IGNORED_SAME_LOGIN, []);
    for (const g of groups) {
      if (g.length < 2) continue;
      const key = g.map((p) => p.id).sort().join('|');
      if (this.warned.has(key) || ignored.includes(key)) continue;
      this.warned.add(key);
      // Suggest acting on the newest non-default one: usually the login made while the browser was still signed in to the other account.
      const extra = [...g].sort((a, b) => Number(isDefaultConfigDir(a.configDir)) - Number(isDefaultConfigDir(b.configDir)) || b.createdAt - a.createdAt)[0];
      const email = g.find((p) => p.identity?.email)?.identity?.email;
      const relogin = `重新登入「${extra.label}」`;
      const remove = `移除「${extra.label}」`;
      void vscode.window
        .showWarningMessage(
          `${g.map((p) => `「${p.label}」`).join('、')}其實是同一個 Claude 登入${email ? `（${email}）` : ''}，共用同一份用量額度，互相切換不會多出額度。` +
            `這通常是新增帳號時瀏覽器還登入著原本的帳號；請先在瀏覽器登出 claude.ai（或切換帳號），再重新登入「${extra.label}」。`,
          relogin,
          remove,
          '不再提醒',
        )
        .then(async (pick) => {
          if (pick === relogin) void vscode.commands.executeCommand('claudeAccounts.loginAccount', extra.id);
          if (pick === remove) void vscode.commands.executeCommand('claudeAccounts.removeAccount', extra.id);
          if (pick === '不再提醒') await this.context.globalState.update(IGNORED_SAME_LOGIN, [...this.context.globalState.get<string[]>(IGNORED_SAME_LOGIN, []), key]);
        });
    }
  }

  async bindWorkspace(profile?: Profile): Promise<void> {
    if (!vscode.workspace.workspaceFolders?.length) {
      void vscode.window.showWarningMessage('請先開啟一個資料夾或工作區。');
      return;
    }
    const p = profile ?? (await this.pickProfile('此工作區預設使用哪個帳號？'));
    if (!p) return;
    const lock = await vscode.window.showQuickPick(
      [
        { label: '$(pin) 預設使用', description: '開啟此工作區時自動切到這個帳號，仍可手動切換', lock: false },
        { label: '$(lock) 鎖定', description: '切換到其他帳號前需確認，也不會建議自動切換（適合公司專案）', lock: true },
      ],
      { placeHolder: `將此工作區綁定到「${p.label}」` },
    );
    if (!lock) return;
    await this.registry.setBinding({ profileId: p.id, lock: lock.lock });
    if (this.registry.activeId() !== p.id || config.mode === 'isolated') await this.switcher.switchTo(p.id, { quiet: true });
    void vscode.window.showInformationMessage(`此工作區已${lock.lock ? '鎖定' : '預設'}使用「${p.label}」。`);
  }

  async unbindWorkspace(): Promise<void> {
    await this.registry.setBinding(undefined);
    void vscode.window.showInformationMessage('已解除此工作區的帳號綁定。');
  }

  async openTerminal(profile?: Profile): Promise<void> {
    const p = profile ?? this.registry.active();
    if (!p) return;
    if (config.mode === 'swap' && p.id !== this.registry.activeId()) {
      const ok = await vscode.window.showInformationMessage(`切換模式下一次只能使用一個帳號。要先切換到「${p.label}」嗎？`, '切換並開啟');
      if (!ok || !(await this.switcher.switchTo(p.id, { quiet: true }))) return;
    }
    const b = this.registry.binding();
    if (b?.lock && b.profileId !== p.id) {
      const ok = await vscode.window.showWarningMessage(`此工作區鎖定使用「${this.registry.get(b.profileId)?.label}」，仍要用「${p.label}」開啟終端機？`, { modal: true }, '開啟');
      if (!ok) return;
    }
    this.terminals.open(p);
  }

  async refreshToken(profile: Profile): Promise<void> {
    try {
      await this.tokens.refresh(profile);
      await this.monitor.refresh(profile.id, true);
      void vscode.window.showInformationMessage(`已更新「${profile.label}」的 token。`);
    } catch (err) {
      const pick = await vscode.window.showErrorMessage(`更新「${profile.label}」的 token 失敗：${errMsg(err)}`, '重新登入');
      if (pick) await this.login(profile);
    }
  }

  async linkShared(profile: Profile, quiet = false): Promise<void> {
    if (isDefaultConfigDir(profile.configDir)) {
      if (!quiet) void vscode.window.showInformationMessage('預設目錄本身就是共用設定的來源。');
      return;
    }
    const r = await linkSharedItems(defaultConfigDir(), profile.configDir, config.sharedItems);
    const msg = [
      r.linked.length ? `已連結：${r.linked.join('、')}` : '',
      r.copied.length ? `已複製（無法建立連結）：${r.copied.join('、')}` : '',
      !quiet && r.skipped.length ? `略過：${r.skipped.map((s) => `${s.item}（${s.reason}）`).join('、')}` : '',
    ]
      .filter(Boolean)
      .join('；');
    if (msg) void vscode.window.showInformationMessage(`「${profile.label}」共用設定 — ${msg}`);
  }

  async installStatusline(all = true, profile?: Profile): Promise<void> {
    const script = await writeBridgeScript(this.storageDir);
    const targets = profile ? [profile] : all ? this.registry.list() : [this.registry.active()];
    const dirs = new Map<string, string>();
    for (const p of targets) {
      const dir = config.mode === 'swap' ? defaultConfigDir() : p.configDir;
      const real = await fsp.realpath(path.join(dir, 'settings.json')).catch(() => path.join(dir, 'settings.json'));
      if (![...dirs.keys()].some((d) => samePath(d, real))) dirs.set(real, dir);
    }
    const done: string[] = [];
    for (const [, dir] of dirs) {
      try {
        const r = await installBridge(dir, script);
        done.push(`${tildify(dir)}${r === 'already' ? '（已安裝）' : ''}`);
      } catch (err) {
        void vscode.window.showErrorMessage(`無法在 ${tildify(dir)} 安裝狀態列橋接：${errMsg(err)}`);
      }
    }
    if (done.length) {
      void vscode.window.showInformationMessage(`已安裝狀態列橋接：${done.join('、')}。原本的 statusLine 指令會照常執行；Claude Code 下次重繪狀態列時開始回報即時用量。`);
    }
    await this.monitor.refresh();
  }

  async uninstallStatusline(): Promise<void> {
    const dirs = config.mode === 'swap' ? [defaultConfigDir()] : this.registry.list().map((p) => p.configDir);
    let n = 0;
    for (const d of dirs) if (await uninstallBridge(d).catch(() => false)) n++;
    void vscode.window.showInformationMessage(n ? `已移除 ${n} 處狀態列橋接並還原原設定。` : '沒有找到已安裝的狀態列橋接。');
    await this.monitor.refresh();
  }

  // ─── switch & continue (handoff) ──────────────────────────────────────────

  async switchAccount(targetId?: string): Promise<void> {
    const target = targetId ? this.registry.get(targetId) : await this.pickProfile('切換到哪個 Claude 帳號？', { excludeId: this.registry.activeId(), recommend: true });
    if (target) await this.switcher.switchTo(target.id);
  }

  async switchAndContinue(targetId?: string): Promise<void> {
    const source = this.registry.active();
    const target = targetId ? this.registry.get(targetId) : await this.pickProfile(`從「${source.label}」切換到哪個帳號並接續對話？`, { excludeId: source.id, recommend: true });
    if (!target) return;
    const cwd = await this.pickWorkspaceCwd();
    const sourceDir = config.mode === 'swap' ? defaultConfigDir() : source.configDir;
    const sessions = cwd ? await listSessionsForCwd(sourceDir, cwd) : [];
    if (!sessions.length) {
      void vscode.window.showInformationMessage(`「${source.label}」在此工作區沒有對話紀錄，僅切換帳號。`);
      await this.switcher.switchTo(target.id);
      return;
    }
    // The conversation in the focused official-panel tab is the most likely one to continue.
    const focused = this.panel.activeSession(sessions);
    const session = await this.pickSession(sessions, sourceDir, `要在「${target.label}」接續哪段對話？`, focused?.id);
    if (!session) return;
    await this.continueSession(session, target, { switchActive: true, source });
  }

  async pickSession(sessions: SessionInfo[], configDir: string, placeHolder: string, focusedId?: string): Promise<SessionInfo | undefined> {
    const live = new Set((await liveSessions(configDir)).map((l) => l.sessionId).filter(Boolean));
    const ordered = focusedId ? [...sessions.filter((s) => s.id === focusedId), ...sessions.filter((s) => s.id !== focusedId)] : sessions;
    const items = ordered.map((s) => ({
      label: `${s.id === focusedId ? '$(window) ' : live.has(s.id) ? '$(pulse) ' : ''}${s.title ?? s.id}`,
      description: [s.id === focusedId ? '目前分頁' : '', formatAgo(s.mtime), s.gitBranch ? `$(git-branch) ${s.gitBranch}` : '', s.contextTokens ? `上下文 ~${formatTokens(s.contextTokens)}` : '']
        .filter(Boolean)
        .join(' · '),
      detail: s.lastPrompt && s.lastPrompt !== s.title ? `最後：${s.lastPrompt}` : undefined,
      session: s,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder, matchOnDetail: true, matchOnDescription: true });
    return pick?.session;
  }

  /** The official panel runs with whatever account ~/.claude (or claudeCode.environmentVariables) points at. */
  panelServes(target: Profile): boolean {
    return this.panel.installed() && (config.mode === 'swap' || isDefaultConfigDir(target.configDir));
  }

  private defaultDest(session: SessionInfo, target: Profile, mode: 'resume' | 'brief'): HandoffDest {
    if (config.handoffOpenIn === 'terminal' || !this.panelServes(target)) return 'terminal';
    if (mode === 'resume' && !this.panel.canReopen(session)) return 'terminal';
    return 'panel';
  }

  private async chooseHandoff(session: SessionInfo, target: Profile): Promise<{ mode: 'resume' | 'brief'; dest: HandoffDest } | undefined> {
    if (config.handoffMode !== 'ask') return { mode: config.handoffMode, dest: this.defaultDest(session, target, config.handoffMode) };
    const panelResume = this.defaultDest(session, target, 'resume') === 'panel';
    const briefDest = this.defaultDest(session, target, 'brief');
    const big = (session.contextTokens ?? 0) >= 60_000;
    const ctx = session.contextTokens ? `約 ${formatTokens(session.contextTokens)} tokens ` : '整段';
    const cost =
      `新帳號沒有提示快取，第一則訊息會重送${ctx}的上下文` +
      (big ? `，會一次用掉「${target.label}」不少額度；可考慮先在原分頁執行 /compact，或改用精簡交接。` : '。');
    type Item = vscode.QuickPickItem & { mode: 'resume' | 'brief'; dest: HandoffDest };
    const items: Item[] = [];
    if (panelResume) {
      items.push({
        label: '$(window) 在官方 Claude Code 面板接續',
        description: '完整上下文 · 建議',
        detail: `關閉原本的面板分頁，以「${target.label}」重新開啟同一段對話，之後在面板直接輸入即可。${cost}`,
        mode: 'resume',
        dest: 'panel',
      });
    }
    items.push({
      label: '$(terminal) 在終端機接續（claude --resume）',
      description: '完整上下文',
      detail: panelResume ? '在整合式終端機開啟同一段對話。' : `保留所有上下文與工具紀錄。${cost}`,
      mode: 'resume',
      dest: 'terminal',
    });
    items.push({
      label: '$(note) 精簡交接（新對話＋交接文件）',
      description: '最省用量',
      detail: `從紀錄整理出任務、待辦、修改過的檔案與最近對話，在${briefDest === 'panel' ? '官方面板' : '終端機'}開新對話接手；會失去部分細節。`,
      mode: 'brief',
      dest: briefDest,
    });
    const pick = await vscode.window.showQuickPick(items, { placeHolder: `如何在「${target.label}」接續「${session.title ?? session.id}」？` });
    return pick ? { mode: pick.mode, dest: pick.dest } : undefined;
  }

  async continueSession(
    session: SessionInfo,
    target: Profile,
    opts: { switchActive: boolean; source?: Profile; mode?: 'resume' | 'brief'; dest?: HandoffDest },
  ): Promise<void> {
    const source = opts.source ?? this.profileOfSession(session) ?? this.registry.active();
    const choice = opts.mode ? { mode: opts.mode, dest: opts.dest ?? this.defaultDest(session, target, opts.mode) } : await this.chooseHandoff(session, target);
    if (!choice) return;
    const cwd = session.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    let reopenColumn: vscode.ViewColumn | undefined;

    if (choice.mode === 'resume') {
      // The same conversation open in two places (old account + new) would get two writers → diverged history.
      const running = (await liveSessions(session.configDir)).find((l) => l.sessionId === session.id);
      const tabs = this.panel.tabsForSession(session);
      const terms = this.terminals.forSession(session.id);
      if (tabs.length || terms.length || running) {
        const canClose = tabs.length + terms.length > 0;
        const where = [tabs.length ? `官方面板分頁「${tabs[0].label}」` : '', terms.length ? '本擴充套件開啟的終端機' : ''].filter(Boolean).join('、');
        const msg = canClose ? `這段對話目前開在${where}（${source.label}）。` : `這段對話仍在「${source.label}」的 Claude Code 中執行（PID ${running!.pid}）。`;
        const detail = canClose
          ? '要先關閉它，再用新帳號重新開啟嗎？對話內容都存在本機，不會遺失；若有回合正在執行，建議等它完成。'
          : '如果它開在某個官方面板分頁或終端機，請先關閉該分頁或輸入 /exit，否則兩邊同時寫入會讓紀錄分岔。';
        const buttons = canClose ? ['關閉並接續', '不關閉，直接接續'] : ['已關閉 / 仍要接續'];
        const pick = await vscode.window.showWarningMessage(msg, { modal: true, detail }, ...buttons);
        if (!pick) return;
        if (pick === '關閉並接續') {
          terms.forEach((t) => t.dispose());
          reopenColumn = await this.panel.closeTabs(tabs);
          if (!tabs.length) await new Promise((r) => setTimeout(r, 800));
        }
      }

      if (config.mode === 'isolated' && !samePath(session.configDir, target.configDir)) {
        const plan = await planSessionCopy(session, target.configDir);
        if (plan.relation === 'diverged') {
          const ok = await vscode.window.showWarningMessage(
            `「${target.label}」中已有這段對話，但兩邊之後各自繼續過（紀錄已分岔）。`,
            { modal: true, detail: '要以「來源帳號」的版本覆蓋嗎？目標帳號的舊版本會先備份成 .bak 檔。' },
            '覆蓋並接續',
          );
          if (!ok) return;
        }
        try {
          const r = await executeSessionCopy(plan);
          if (r.copiedFiles) log.info(`已複製對話 ${session.id}（${r.copiedFiles} 個檔案）到「${target.label}」${r.backupFile ? `，備份：${r.backupFile}` : ''}`);
          if (plan.relation === 'dst-newer') log.info(`「${target.label}」已有較新的 ${session.id}，直接接續`);
          if (plan.relation !== 'identical' && plan.relation !== 'dst-newer') {
            await this.registry.recordHandoff({ sessionId: session.id, fromDir: session.configDir, toDir: target.configDir, at: Date.now() });
          }
        } catch (err) {
          void vscode.window.showErrorMessage(`複製對話失敗：${errMsg(err)}`);
          return;
        }
      }
      if (opts.switchActive && !(await this.switcher.switchTo(target.id, { quiet: true, skipRunningCheck: true }))) return;
      const title = session.title ?? session.id;
      if (choice.dest === 'panel') {
        if (await this.panel.openSession(session.id, { prompt: config.panelPrompt, viewColumn: reopenColumn })) {
          const hint = config.panelPrompt ? `並帶入「${config.panelPrompt}」` : '，直接輸入（例如「繼續」）即可';
          void vscode.window.showInformationMessage(`已用「${target.label}」在 Claude Code 面板重新開啟「${title}」${hint}。`);
          return;
        }
        log.warn('無法在官方面板開啟對話，改用終端機');
      }
      this.terminals.open(target, { cwd, args: ['--resume', session.id], sessionId: session.id, title: `Claude · ${target.label}` });
      void vscode.window.showInformationMessage(`已在「${target.label}」接續「${title}」。`);
      return;
    }

    // brief
    let file: string;
    try {
      const md = await buildHandoffBrief({ file: session.file, sessionId: session.id, fromLabel: source.label, cwd });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      file = path.join(this.storageDir, 'handoffs', `${session.id.slice(0, 8)}-${stamp}.md`);
      await writeFileAtomic(file, md);
    } catch (err) {
      void vscode.window.showErrorMessage(`產生交接文件失敗：${errMsg(err)}`);
      return;
    }
    if (opts.switchActive && !(await this.switcher.switchTo(target.id, { quiet: true, skipRunningCheck: true }))) return;
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
    const prompt = config.briefPrompt.replace('{file}', file);
    if (choice.dest === 'panel' && (await this.panel.openSession(undefined, { prompt }))) {
      void vscode.window.showInformationMessage(`已用「${target.label}」在 Claude Code 面板開新對話並帶入交接提示（交接文件已在旁邊開啟）。`);
      return;
    }
    this.terminals.open(target, { cwd, args: [prompt], title: `Claude · ${target.label}（交接）` });
    void vscode.window.showInformationMessage(`已在「${target.label}」以交接文件開新對話。可先檢查/編輯交接文件內容。`);
  }

  /**
   * After a switch: close the focused (or chosen) conversation's panel tab and reopen it so its new
   * Claude Code process starts with the now-active account. For when typing in the old tab still
   * reports the old account's limit.
   */
  async reopenInPanel(session?: SessionInfo): Promise<void> {
    const active = this.registry.active();
    if (!this.panel.installed()) {
      void vscode.window.showWarningMessage('沒有安裝官方 Claude Code 擴充套件。');
      return;
    }
    if (!this.panelServes(active)) {
      void vscode.window.showWarningMessage(
        `隔離模式下，官方面板只能可靠地使用預設 ~/.claude 的帳號，「${active.label}」請改用「切換帳號並接續對話」在終端機接續，或把 claudeAccounts.switchMode 改為 swap。`,
      );
      return;
    }
    const dir = config.mode === 'swap' ? defaultConfigDir() : active.configDir;
    if (!session) {
      const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const sessions = first ? await listSessionsForCwd(dir, first) : [];
      if (!sessions.length) {
        void vscode.window.showInformationMessage('此工作區沒有可重新開啟的對話。');
        return;
      }
      session = this.panel.activeSession(sessions) ?? (await this.pickSession(sessions, dir, `要用「${active.label}」重新開啟哪段對話？`));
    }
    if (!session) return;
    if (!this.panel.canReopen(session)) {
      const pick = await vscode.window.showWarningMessage('官方面板只能開啟屬於第一個工作區資料夾的對話。要改在終端機接續嗎？', '在終端機接續');
      if (pick) this.terminals.open(active, { cwd: session.cwd, args: ['--resume', session.id], sessionId: session.id });
      return;
    }
    const column = await this.panel.closeTabs(this.panel.tabsForSession(session));
    await this.panel.openSession(session.id, { prompt: config.panelPrompt, viewColumn: column });
  }

  /**
   * Moving from isolated to swap mode: copy each account's login from its own config dir into the vault,
   * so it can be swapped into ~/.claude without logging in again.
   */
  async importIsolatedIntoVault(): Promise<number> {
    let n = 0;
    for (const p of this.registry.list()) {
      if (isDefaultConfigDir(p.configDir) || p.vault) continue;
      const creds = await readCredentials(p.configDir);
      if (!creds?.blob.oauth) continue;
      await this.vault.set(p.id, { credentials: creds.blob.raw, oauthAccount: await readOAuthAccountRaw(p.configDir), capturedAt: Date.now() });
      await this.registry.update(p.id, { vault: true });
      n++;
    }
    return n;
  }

  /** Sessions tree → open in the official panel under the account that owns it. */
  async openSessionInPanel(session: SessionInfo, owner: Profile): Promise<void> {
    if (!this.panelServes(owner)) {
      void vscode.window.showInformationMessage(`官方面板無法可靠地使用「${owner.label}」的設定目錄，改在終端機開啟。`);
      return this.continueSession(session, owner, { switchActive: false, source: owner, mode: 'resume', dest: 'terminal' });
    }
    if (this.registry.activeId() !== owner.id && !(await this.switcher.switchTo(owner.id, { quiet: true }))) return;
    await this.reopenInPanel(session);
  }

  async openBrief(session: SessionInfo): Promise<void> {
    const source = this.profileOfSession(session);
    const md = await buildHandoffBrief({ file: session.file, sessionId: session.id, fromLabel: source?.label ?? '?', cwd: session.cwd });
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
  }

  /** Suggestion raised by the monitor when the active account is near its limit. */
  async onSuggestion(from: Profile, to: Profile, reason: string): Promise<void> {
    const fromView = this.monitor.views().find((v) => v.profile.id === from.id);
    const toView = this.monitor.views().find((v) => v.profile.id === to.id);
    if (reason === 'accepted') return this.switchAndContinue(to.id);
    if (reason === 'auto') {
      await this.switcher.switchTo(to.id, { quiet: true });
      const pick = await vscode.window.showInformationMessage(
        `「${from.label}」已接近上限（${this.usageSummary(fromView)}），已自動切換到「${to.label}」（${this.usageSummary(toView)}）。新開的 Claude 會使用新帳號。`,
        '接續目前對話',
        '切回',
      );
      if (pick === '接續目前對話') {
        // Source is still the old account for the handoff.
        const cwd = await this.pickWorkspaceCwd();
        const dir = config.mode === 'swap' ? defaultConfigDir() : from.configDir;
        const sessions = cwd ? await listSessionsForCwd(dir, cwd) : [];
        const s = sessions.length ? await this.pickSession(sessions, dir, `在「${to.label}」接續哪段對話？`) : undefined;
        if (s) await this.continueSession(s, to, { switchActive: false, source: from });
      }
      if (pick === '切回') await this.switcher.switchTo(from.id);
      return;
    }
    const resetIn = fromView?.fiveHour?.resetsAt ? `，${formatDuration(fromView.fiveHour.resetsAt - Date.now())}後重置` : '';
    const pick = await vscode.window.showWarningMessage(
      `「${from.label}」快用完了（${this.usageSummary(fromView)}${resetIn}）。「${to.label}」還有額度（${this.usageSummary(toView)}）。`,
      '切換並接續對話',
      '只切換',
    );
    if (pick === '切換並接續對話') await this.switchAndContinue(to.id);
    if (pick === '只切換') await this.switcher.switchTo(to.id);
  }
}

export function tildify(p: string): string {
  const home = os.homedir();
  return p.startsWith(home) ? '~' + p.slice(home.length) : p;
}

function projectsDirMessage(dir: string): string {
  return `「${tildify(dir)}」位於 Claude Code 存放對話紀錄的 projects 資料夾內，不能當作帳號的設定目錄。`;
}
