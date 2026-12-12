import * as vscode from 'vscode';
import { planLabel } from '../../core/accountInfo';
import { formatClock, formatDuration, formatShortDuration, severity } from '../../core/usageMath';
import { config } from '../config';
import { ProfileView, UsageMonitor } from '../monitor';
import { ProfileRegistry } from '../profiles';

export class AccountStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly timer: NodeJS.Timeout;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly registry: ProfileRegistry, private readonly monitor: UsageMonitor) {
    this.item = vscode.window.createStatusBarItem('claudeAccounts.status', vscode.StatusBarAlignment.Right, 200);
    this.item.name = 'Claude 帳號與用量';
    this.item.command = 'claudeAccounts.switchAccount';
    this.subs.push(monitor.onDidUpdate(() => this.render()), registry.onDidChange(() => this.render()));
    this.timer = setInterval(() => this.render(), 30_000); // countdowns
    this.render();
    this.item.show();
  }

  render(): void {
    const views = this.monitor.views();
    const v = views.find((x) => x.isActive) ?? this.monitor.view(this.registry.active());
    const parts: string[] = [];
    const show = config.statusBarWindows;
    const [warn, crit] = [config.thresholds[0] ?? 80, config.thresholds[config.thresholds.length - 1] ?? 95];
    const f = v.fiveHour?.utilization;
    const s = v.sevenDay?.utilization;
    if (show !== 'seven_day' && typeof f === 'number') {
      parts.push(`5h ${Math.round(f)}%${v.fiveHour?.resetsAt ? ` ${formatShortDuration(v.fiveHour.resetsAt - Date.now())}` : ''}`);
    }
    if (show !== 'five_hour' && typeof s === 'number') parts.push(`7d ${Math.round(s)}%`);
    if (!parts.length && v.error) parts.push(v.error.kind === 'nocreds' ? '未登入' : v.error.kind === 'expired' ? 'token 過期' : '—');
    const sev = severity(Math.max(f ?? 0, s ?? 0), warn, crit);
    const icon = v.fetching ? '$(sync~spin)' : sev === 'critical' ? '$(error)' : sev === 'warn' ? '$(warning)' : '$(account)';
    this.item.text = `${icon} ${v.profile.label}${parts.length ? '  ' + parts.join(' · ') : ''}`;
    this.item.backgroundColor =
      sev === 'critical' ? new vscode.ThemeColor('statusBarItem.errorBackground') : sev === 'warn' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.tooltip = this.tooltip(views);
    this.item.accessibilityInformation = { label: `Claude 帳號 ${v.profile.label}，${parts.join('，')}` };
  }

  private tooltip(views: ProfileView[]): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = {
      enabledCommands: ['claudeAccounts.switchTo', 'claudeAccounts.openDashboard', 'claudeAccounts.switchAndContinue', 'claudeAccounts.refreshUsage', 'claudeAccounts.reopenInPanel'],
    };
    md.supportThemeIcons = true;
    md.appendMarkdown(`**Claude 帳號**（${config.mode === 'isolated' ? '隔離模式' : '切換模式'}）\n\n`);
    md.appendMarkdown('| 帳號 | 方案 | 5 小時 | 7 天 | |\n|---|---|---|---|---|\n');
    const now = Date.now();
    for (const v of views) {
      const p = v.profile;
      const cell = (w: ProfileView['fiveHour']) =>
        typeof w?.utilization === 'number' ? `${Math.round(w.utilization)}%${w.resetsAt ? `（${formatDuration(w.resetsAt - now)}後重置）` : ''}` : '—';
      const plan = p.identity?.subscriptionType ? planLabel(p.identity.subscriptionType, p.identity.rateLimitTier) : '';
      const action = v.isActive ? '$(check) 使用中' : `[切換](command:claudeAccounts.switchTo?${encodeURIComponent(JSON.stringify([p.id]))})`;
      md.appendMarkdown(`| ${escapeMd(p.label)} | ${plan} | ${cell(v.fiveHour)} | ${cell(v.sevenDay)} | ${action} |\n`);
    }
    const active = views.find((v) => v.isActive);
    if (active?.eta?.hitAt && !active.eta.resetsFirst) {
      md.appendMarkdown(`\n$(flame) 以目前速度，約 **${formatClock(active.eta.hitAt)}** 用完 5 小時額度\n`);
    }
    md.appendMarkdown(
      `\n[$(graph) 開啟面板](command:claudeAccounts.openDashboard) · [$(arrow-swap) 切換並接續對話](command:claudeAccounts.switchAndContinue) · [$(refresh) 重新整理](command:claudeAccounts.refreshUsage)`,
    );
    if (config.mode === 'swap') md.appendMarkdown(` · [$(window) 重開目前對話](command:claudeAccounts.reopenInPanel)`);
    return md;
  }

  dispose(): void {
    clearInterval(this.timer);
    this.subs.forEach((s) => s.dispose());
    this.item.dispose();
  }
}

function escapeMd(s: string): string {
  return s.replace(/[|\\`*_[\]<>]/g, (c) => '\\' + c);
}
