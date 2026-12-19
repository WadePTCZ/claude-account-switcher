import * as path from 'path';
import * as vscode from 'vscode';
import { setUserAgent } from './core/anthropicApi';
import { config, onConfigChange } from './ext/config';
import { Flows } from './ext/flows';
import { errMsg, initLog, log } from './ext/log';
import { UsageMonitor } from './ext/monitor';
import { OfficialPanel } from './ext/officialPanel';
import { Profile, ProfileRegistry } from './ext/profiles';
import { AccountSwitcher } from './ext/switcher';
import { ClaudeTerminals } from './ext/terminals';
import { TokenProvider } from './ext/tokens';
import { DashboardController } from './ext/ui/dashboard';
import { SessionNode, SessionsTree } from './ext/ui/sessionsTree';
import { AccountStatusBar } from './ext/ui/statusBar';
import { Vault } from './ext/vault';

export interface ClaudeAccountsApi {
  registry: ProfileRegistry;
  monitor: UsageMonitor;
  switcher: AccountSwitcher;
  flows: Flows;
}

export async function activate(context: vscode.ExtensionContext): Promise<ClaudeAccountsApi> {
  initLog(context);
  const version = String(context.extension.packageJSON?.version ?? '0.0.0');
  setUserAgent(`claude-account-switcher/${version} (VS Code ${vscode.version}; ${process.platform})`);

  const registry = new ProfileRegistry(context);
  await registry.init();
  const vault = new Vault(context.secrets);
  const tokens = new TokenProvider(registry, vault, path.join(context.globalStorageUri.fsPath, 'locks'));
  const monitor = new UsageMonitor(registry, tokens, context.globalStorageUri.fsPath);
  const panel = new OfficialPanel();
  const switcher = new AccountSwitcher(context, registry, vault, tokens, panel);
  const terminals = new ClaudeTerminals();
  const flows = new Flows(context, registry, vault, tokens, monitor, switcher, terminals, panel);
  context.subscriptions.push(registry, monitor, terminals);

  // Workspace default account (unlocked binding) applies when the workspace opens.
  const binding = registry.binding();
  if (binding && config.mode === 'isolated' && registry.activeId() !== binding.profileId) {
    await registry.setActive(binding.profileId);
  }
  await switcher.applyEnvironment();
  if (config.mode === 'swap') {
    void switcher.reconcileLiveIdentity();
    const t = setInterval(() => void switcher.reconcileLiveIdentity(), 60_000);
    context.subscriptions.push({ dispose: () => clearInterval(t) });
    if (binding && binding.profileId !== registry.activeId()) {
      const bound = registry.get(binding.profileId);
      void vscode.window
        .showWarningMessage(`此工作區綁定「${bound?.label}」，但目前登入的是「${registry.active().label}」。`, `切換到「${bound?.label}」`)
        .then((pick) => pick && switcher.switchTo(binding.profileId));
    }
  }
  await monitor.start();

  // ── UI ──
  const statusBar = new AccountStatusBar(registry, monitor);
  const dashboard = new DashboardController(context, registry, monitor);
  const sessionsTree = new SessionsTree(registry);
  const treeView = vscode.window.createTreeView('claudeAccounts.sessions', { treeDataProvider: sessionsTree, showCollapseAll: true });
  sessionsTree.attach(treeView);
  context.subscriptions.push(
    statusBar,
    dashboard,
    sessionsTree,
    treeView,
    vscode.window.registerWebviewViewProvider(DashboardController.viewId, dashboard, { webviewOptions: { retainContextWhenHidden: false } }),
    monitor.onSuggestSwitch((s) => void flows.onSuggestion(s.from, s.to, s.reason)),
    registry.onDidChange(() => void switcher.applyEnvironment()),
    registry.onDidChange(() => flows.checkAccounts()),
    onConfigChange(async (e) => {
      if (e.affectsConfiguration('claudeAccounts.switchMode')) {
        await switcher.applyEnvironment();
        if (config.mode === 'swap' && registry.list().some((p) => !p.vault && p.id !== registry.defaultProfile().id)) {
          const pick = await vscode.window.showInformationMessage(
            '要把各帳號在隔離模式目錄中的登入狀態匯入切換模式嗎？匯入後請別再用那些目錄執行 Claude Code，以免兩份登入憑證互相失效（若失效，重新登入即可）。',
            '匯入',
            '稍後',
          );
          if (pick === '匯入') {
            const n = await flows.importIsolatedIntoVault();
            void vscode.window.showInformationMessage(n ? `已匯入 ${n} 個帳號的登入狀態。` : '沒有可匯入的登入狀態，請在切換模式中重新新增帳號。');
            void monitor.refresh();
          }
        }
        const pick = await vscode.window.showInformationMessage(
          `已改為${config.mode === 'isolated' ? '隔離模式（每個帳號獨立目錄）' : '切換模式（共用 ~/.claude，替換登入憑證）'}。建議重新載入視窗。`,
          '重新載入視窗',
        );
        if (pick) void vscode.commands.executeCommand('workbench.action.reloadWindow');
      }
      if (e.affectsConfiguration('claudeAccounts.usage') || e.affectsConfiguration('claudeAccounts.localStats')) void monitor.refresh();
      if (e.affectsConfiguration('claudeAccounts.officialExtension') || e.affectsConfiguration('claudeAccounts.handoff.allowAccountSwitch')) {
        void switcher.applyEnvironment();
      }
      statusBar.render();
    }),
  );

  // ── commands ──
  const resolve = async (arg: unknown, placeHolder: string): Promise<Profile | undefined> => {
    if (typeof arg === 'string') return registry.get(arg);
    if (arg && typeof arg === 'object' && 'profile' in (arg as any)) return (arg as any).profile as Profile;
    return flows.pickProfile(placeHolder);
  };
  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          await fn(...args);
        } catch (err) {
          log.error(`${id} 失敗`, err);
          void vscode.window.showErrorMessage(`Claude Accounts：${errMsg(err)}`, '查看紀錄').then((p) => p && log.show());
        }
      }),
    );

  reg('claudeAccounts.openDashboard', () => dashboard.openPanel());
  reg('claudeAccounts.switchAccount', () => flows.switchAccount());
  reg('claudeAccounts.switchTo', async (id?: string) => (id ? switcher.switchTo(id) : flows.switchAccount()));
  reg('claudeAccounts.reopenInPanel', () => flows.reopenInPanel());
  reg('claudeAccounts.switchAndContinue', (arg?: unknown) => flows.switchAndContinue(typeof arg === 'string' ? arg : (arg as any)?.profile?.id));
  reg('claudeAccounts.addAccount', () => flows.addAccount());
  reg('claudeAccounts.importAccounts', () => flows.importAccounts());
  reg('claudeAccounts.captureCurrentLogin', async () => {
    const label = await vscode.window.showInputBox({ prompt: '為目前 ~/.claude 登入的帳號命名' });
    if (!label) return;
    const p = await switcher.saveLiveAs(label);
    if (p) {
      await registry.setActive(p.id);
      await monitor.refresh(p.id);
      void vscode.window.showInformationMessage(`已儲存「${p.label}」。`);
    }
  });
  reg('claudeAccounts.loginAccount', async (arg?: unknown) => {
    const p = await resolve(arg, '要登入哪個帳號？');
    if (p) await flows.login(p);
  });
  reg('claudeAccounts.renameAccount', async (arg?: unknown) => {
    const p = await resolve(arg, '要重新命名哪個帳號？');
    if (p) await flows.rename(p);
  });
  reg('claudeAccounts.removeAccount', async (arg?: unknown) => {
    const p = await resolve(arg, '要移除哪個帳號？');
    if (p) await flows.remove(p);
  });
  reg('claudeAccounts.refreshUsage', async (arg?: unknown) => {
    const id = typeof arg === 'string' ? arg : (arg as any)?.profile?.id;
    await monitor.refresh(id, true);
    sessionsTree.refresh();
  });
  reg('claudeAccounts.refreshToken', async (arg?: unknown) => {
    const p = await resolve(arg, '要更新哪個帳號的 token？');
    if (p) await flows.refreshToken(p);
  });
  reg('claudeAccounts.openTerminal', async (arg?: unknown) => {
    const p = typeof arg === 'string' || (arg && typeof arg === 'object') ? await resolve(arg, '') : registry.active();
    await flows.openTerminal(p);
  });
  reg('claudeAccounts.bindWorkspace', async (arg?: unknown) => flows.bindWorkspace(typeof arg === 'string' || arg ? await resolve(arg, '') : undefined));
  reg('claudeAccounts.unbindWorkspace', () => flows.unbindWorkspace());
  reg('claudeAccounts.installStatuslineBridge', () => flows.installStatusline(true));
  reg('claudeAccounts.uninstallStatuslineBridge', () => flows.uninstallStatusline());
  reg('claudeAccounts.linkSharedConfig', async (arg?: unknown) => {
    const p = await resolve(arg, '要讓哪個帳號共用 ~/.claude 的設定？');
    if (p) await flows.linkShared(p);
  });
  reg('claudeAccounts.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`));
  reg('claudeAccounts.showLog', () => log.show());
  reg('claudeAccounts.sessions.refresh', () => sessionsTree.refresh());

  // session actions (tree)
  const resumeHere = async (node: SessionNode) => {
    const s = node.session;
    if (node.live) {
      const ok = await vscode.window.showWarningMessage('這段對話目前正在執行中，再開一個會讓兩個程序同時寫入同一份紀錄。', { modal: true }, '仍要開啟');
      if (!ok) return;
    }
    await flows.continueSession(s, node.profile, { switchActive: false, source: node.profile, mode: 'resume', dest: 'terminal' });
  };
  const continueIn = async (node: SessionNode) => {
    const target = await flows.pickProfile(`把「${node.session.title ?? node.session.id}」帶到哪個帳號接續？`, { excludeId: node.profile.id, recommend: true });
    if (target) await flows.continueSession(node.session, target, { switchActive: true, source: node.profile });
  };
  reg('claudeAccounts.session.resume', resumeHere);
  reg('claudeAccounts.session.openInPanel', (node: SessionNode) => flows.openSessionInPanel(node.session, node.profile));
  reg('claudeAccounts.session.continueIn', continueIn);
  reg('claudeAccounts.session.brief', (node: SessionNode) => flows.openBrief(node.session));
  reg('claudeAccounts.session.openTranscript', async (node: SessionNode) => {
    await vscode.window.showTextDocument(vscode.Uri.file(node.session.file), { preview: true });
  });
  reg('claudeAccounts.session.copyId', async (node: SessionNode) => {
    await vscode.env.clipboard.writeText(node.session.id);
    void vscode.window.setStatusBarMessage(`已複製 Session ID ${node.session.id}`, 3000);
  });
  reg('claudeAccounts.session.actions', async (node: SessionNode) => {
    if (!node || node.kind !== 'session') return;
    const items = [
      ...(flows.panelServes(node.profile)
        ? [{ label: `$(window) 在官方 Claude Code 面板開啟`, description: node.profile.label, run: () => flows.openSessionInPanel(node.session, node.profile) }]
        : []),
      { label: `$(terminal) 在「${node.profile.label}」的終端機接續`, description: 'claude --resume', run: () => resumeHere(node) },
      { label: '$(arrow-swap) 換到其他帳號接續…', run: () => continueIn(node) },
      { label: '$(note) 檢視交接摘要', run: () => flows.openBrief(node.session) },
      { label: '$(go-to-file) 開啟對話紀錄（JSONL）', run: () => vscode.commands.executeCommand('claudeAccounts.session.openTranscript', node) },
      { label: '$(copy) 複製 Session ID', run: () => vscode.commands.executeCommand('claudeAccounts.session.copyId', node) },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: node.session.title ?? node.session.id });
    await pick?.run();
  });

  // Official-panel users get the panel-friendly mode suggested once (also shown to people upgrading).
  const suggestKey = 'claudeAccounts.suggestedSwapForPanel';
  const explicitMode = vscode.workspace.getConfiguration('claudeAccounts').inspect('switchMode');
  if (
    panel.installed() &&
    config.mode === 'isolated' &&
    explicitMode?.globalValue === undefined &&
    explicitMode?.workspaceValue === undefined &&
    !context.globalState.get(suggestKey)
  ) {
    await context.globalState.update(suggestKey, true);
    void vscode.window
      .showInformationMessage(
        '偵測到官方 Claude Code 擴充套件。如果你主要在它的面板對話，建議改用「切換模式」：切換帳號後可以在面板中接續同一段對話。',
        '改用切換模式',
        '維持隔離模式',
      )
      .then((pick) => {
        if (pick === '改用切換模式') void vscode.workspace.getConfiguration('claudeAccounts').update('switchMode', 'swap', vscode.ConfigurationTarget.Global);
      });
  }

  // First run.
  if (!context.globalState.get('claudeAccounts.welcomed')) {
    await context.globalState.update('claudeAccounts.welcomed', true);
    void vscode.window
      .showInformationMessage(
        `Claude Account Switcher 已啟用（${config.mode === 'isolated' ? '隔離模式' : '切換模式'}），目前帳號：「${registry.active().label}」。`,
        '新增帳號',
        '匯入既有設定目錄',
        '開啟面板',
      )
      .then((pick) => {
        if (pick === '新增帳號') void flows.addAccount();
        if (pick === '匯入既有設定目錄') void flows.importAccounts();
        if (pick === '開啟面板') dashboard.openPanel();
      });
  }
  flows.checkAccounts();
  log.info(`已啟動（${config.mode}），帳號數：${registry.list().length}，目前：${registry.active().label}`);
  return { registry, monitor, switcher, flows };
}

export function deactivate(): void {
  /* disposables handle cleanup */
}
