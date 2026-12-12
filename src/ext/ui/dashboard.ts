/** Usage dashboard — one renderer used both as a sidebar webview view and as an editor panel. */
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { isOrgPlan, planLabel } from '../../core/accountInfo';
import { totalTokens } from '../../core/localStats';
import { config } from '../config';
import { tildify } from '../flows';
import { ProfileView, UsageMonitor } from '../monitor';
import { ProfileRegistry } from '../profiles';

export interface DashProfile {
  id: string;
  label: string;
  colorIndex: number;
  isActive: boolean;
  plan?: string;
  isOrg: boolean;
  email?: string;
  org?: string;
  configDir?: string;
  fiveHour?: { label: string; utilization: number | null; resetsAt?: number };
  sevenDay?: { label: string; utilization: number | null; resetsAt?: number };
  others: { label: string; utilization: number | null; resetsAt?: number }[];
  extra?: { enabled: boolean; monthlyLimit?: number | null; usedCredits?: number | null };
  eta?: { ratePerHour: number; hitAt?: number; resetsFirst: boolean };
  dataAt?: number;
  source?: string;
  fetching: boolean;
  error?: { kind: string; message: string };
  history: [number, number][];
  stats?: { w5: number; today: number; w7: number; byModel: [string, number][]; shared: boolean };
  live: number;
  bridgeInstalled: boolean;
  statusline?: { model?: string; costUsd?: number; contextUsedPct?: number; capturedAt: number };
  score?: number;
}

export interface DashState {
  mode: 'isolated' | 'swap';
  workspace?: string;
  binding?: { label: string; lock: boolean };
  recommendedId?: string;
  warn: number;
  critical: number;
  autoSwitchThreshold: number;
  usageEnabled: boolean;
  anyBridge: boolean;
  profiles: DashProfile[];
}

export function buildDashState(registry: ProfileRegistry, monitor: UsageMonitor): DashState {
  const views = monitor.views();
  const active = views.find((v) => v.isActive);
  const rec = active && (active.score ?? 0) >= (config.thresholds[0] ?? 80) ? monitor.recommend(active.profile.id) : undefined;
  const b = registry.binding();
  const th = config.thresholds;
  return {
    mode: config.mode,
    workspace: vscode.workspace.name,
    binding: b ? { label: registry.get(b.profileId)?.label ?? '?', lock: b.lock } : undefined,
    recommendedId: rec && (rec.score ?? 100) < (active?.score ?? 0) - 10 ? rec.profile.id : undefined,
    warn: th[0] ?? 80,
    critical: th[th.length - 1] ?? 95,
    autoSwitchThreshold: config.autoSwitchThreshold,
    usageEnabled: config.usageEnabled,
    anyBridge: views.some((v) => v.bridgeInstalled),
    profiles: views.map(toDash),
  };
}

function toDash(v: ProfileView): DashProfile {
  const p = v.profile;
  const id = p.identity;
  const w = (x: ProfileView['fiveHour']) => (x ? { label: x.label, utilization: x.utilization, resetsAt: x.resetsAt } : undefined);
  return {
    id: p.id,
    label: p.label,
    colorIndex: p.colorIndex,
    isActive: v.isActive,
    plan: id?.subscriptionType ? planLabel(id.subscriptionType, id.rateLimitTier) : undefined,
    isOrg: isOrgPlan(id?.subscriptionType),
    email: id?.email,
    org: id?.organizationName,
    configDir: config.mode === 'isolated' ? tildify(p.configDir) : undefined,
    fiveHour: w(v.fiveHour),
    sevenDay: w(v.sevenDay),
    others: v.others.map((o) => ({ label: o.label, utilization: o.utilization, resetsAt: o.resetsAt })),
    extra: v.extra?.enabled ? { enabled: true, monthlyLimit: v.extra.monthlyLimit, usedCredits: v.extra.usedCredits } : undefined,
    eta: v.eta,
    dataAt: v.dataAt,
    source: v.source,
    fetching: v.fetching,
    error: v.error ? { kind: v.error.kind, message: v.error.message } : undefined,
    history: v.history.filter((s) => typeof s.five === 'number').map((s) => [s.t, s.five as number]),
    stats: v.stats
      ? {
          w5: totalTokens(v.stats.window5h),
          today: totalTokens(v.stats.today),
          w7: totalTokens(v.stats.window7d),
          byModel: Object.entries(v.stats.byModel7d)
            .map(([k, t]) => [k, totalTokens(t)] as [string, number])
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4),
          shared: !!v.statsShared,
        }
      : undefined,
    live: v.live.length,
    bridgeInstalled: v.bridgeInstalled,
    statusline: v.statusline ? { model: v.statusline.model, costUsd: v.statusline.costUsd, contextUsedPct: v.statusline.contextUsedPct, capturedAt: v.statusline.capturedAt } : undefined,
    score: v.score,
  };
}

const ACTIONS: Record<string, string> = {
  switch: 'claudeAccounts.switchTo',
  continue: 'claudeAccounts.switchAndContinue',
  terminal: 'claudeAccounts.openTerminal',
  refresh: 'claudeAccounts.refreshUsage',
  refreshToken: 'claudeAccounts.refreshToken',
  login: 'claudeAccounts.loginAccount',
  rename: 'claudeAccounts.renameAccount',
  remove: 'claudeAccounts.removeAccount',
  bind: 'claudeAccounts.bindWorkspace',
  unbind: 'claudeAccounts.unbindWorkspace',
  add: 'claudeAccounts.addAccount',
  import: 'claudeAccounts.importAccounts',
  installBridge: 'claudeAccounts.installStatuslineBridge',
  linkShared: 'claudeAccounts.linkSharedConfig',
  settings: 'claudeAccounts.openSettings',
  log: 'claudeAccounts.showLog',
  panel: 'claudeAccounts.openDashboard',
};

export class DashboardController implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = 'claudeAccounts.usageView';
  private view?: vscode.WebviewView;
  private panel?: vscode.WebviewPanel;
  private readonly subs: vscode.Disposable[] = [];
  private pending?: NodeJS.Timeout;

  constructor(private readonly context: vscode.ExtensionContext, private readonly registry: ProfileRegistry, private readonly monitor: UsageMonitor) {
    const push = () => this.schedulePush();
    this.subs.push(monitor.onDidUpdate(push), registry.onDidChange(push), vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('claudeAccounts') && push()));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.setup(view.webview, 'sidebar');
    view.onDidDispose(() => (this.view = undefined));
    view.onDidChangeVisibility(() => view.visible && this.push());
  }

  openPanel(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    this.panel = vscode.window.createWebviewPanel('claudeAccounts.dashboard', 'Claude 帳號用量', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: false,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    });
    this.panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon-panel.svg');
    this.setup(this.panel.webview, 'panel');
    this.panel.onDidDispose(() => (this.panel = undefined));
    this.panel.onDidChangeViewState(() => this.panel?.visible && this.push());
  }

  private setup(webview: vscode.Webview, layout: 'sidebar' | 'panel'): void {
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    webview.html = this.html(webview, layout);
    webview.onDidReceiveMessage(async (msg: { type: string; id?: string }) => {
      if (msg.type === 'ready') return this.push();
      const cmd = ACTIONS[msg.type];
      if (cmd) await vscode.commands.executeCommand(cmd, msg.id);
    });
  }

  private schedulePush(): void {
    clearTimeout(this.pending);
    this.pending = setTimeout(() => this.push(), 150);
  }

  push(): void {
    const state = buildDashState(this.registry, this.monitor);
    if (this.view?.visible) void this.view.webview.postMessage({ type: 'state', state });
    if (this.panel?.visible) void this.panel.webview.postMessage({ type: 'state', state });
  }

  private html(webview: vscode.Webview, layout: string): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'dashboard.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'dashboard.js'));
    return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Claude 帳號用量</title>
</head>
<body class="layout-${layout}">
<div id="app" aria-live="polite"><p class="muted pad">載入中…</p></div>
<div id="tip" class="tip" role="tooltip" hidden></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose(): void {
    clearTimeout(this.pending);
    this.subs.forEach((s) => s.dispose());
    this.panel?.dispose();
  }
}
