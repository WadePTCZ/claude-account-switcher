import * as vscode from 'vscode';
import { DEFAULT_SHARED_ITEMS } from '../core/sharedConfig';

export type SwitchMode = 'isolated' | 'swap';
export type TokenRefreshPolicy = 'off' | 'vaultOnly' | 'all';
export type HandoffMode = 'ask' | 'resume' | 'brief';
export type HandoffTarget = 'auto' | 'panel' | 'terminal';

const SECTION = 'claudeAccounts';

function cfg(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION);
}

export const config = {
  get mode(): SwitchMode {
    return cfg().get<SwitchMode>('switchMode', 'isolated') === 'swap' ? 'swap' : 'isolated';
  },
  get profilesRoot(): string {
    return cfg().get<string>('profilesRoot', '~/.claude-profiles') || '~/.claude-profiles';
  },
  get claudeCommand(): string {
    return cfg().get<string>('claudeCommand', 'claude') || 'claude';
  },
  get loginArgs(): string[] {
    return (cfg().get<string>('loginArgs', 'auth login') || 'auth login').split(/\s+/).filter(Boolean);
  },
  get usageEnabled(): boolean {
    return cfg().get<boolean>('usage.enabled', true);
  },
  get pollIntervalMs(): number {
    return Math.max(60, cfg().get<number>('usage.pollIntervalSeconds', 300)) * 1000;
  },
  get inactiveMultiplier(): number {
    return Math.max(1, cfg().get<number>('usage.inactivePollMultiplier', 3));
  },
  get tokenRefresh(): TokenRefreshPolicy {
    const v = cfg().get<string>('usage.tokenRefresh', 'vaultOnly');
    return v === 'off' || v === 'all' ? v : 'vaultOnly';
  },
  get thresholds(): number[] {
    const t = cfg().get<number[]>('notifications.thresholds', [80, 95]) ?? [80, 95];
    return [...new Set(t.filter((n) => typeof n === 'number' && n > 0 && n <= 100))].sort((a, b) => a - b);
  },
  get notifyOnReset(): 'off' | 'whenHigh' | 'always' {
    const v = cfg().get<string>('notifications.onReset', 'whenHigh');
    return v === 'off' || v === 'always' ? v : 'whenHigh';
  },
  get autoSwitchMode(): 'off' | 'suggest' | 'auto' {
    const v = cfg().get<string>('autoSwitch.mode', 'suggest');
    return v === 'off' || v === 'auto' ? v : 'suggest';
  },
  get autoSwitchThreshold(): number {
    return cfg().get<number>('autoSwitch.threshold', 95);
  },
  get handoffMode(): HandoffMode {
    const v = cfg().get<string>('handoff.defaultMode', 'ask');
    return v === 'resume' || v === 'brief' ? v : 'ask';
  },
  /** Where a continued conversation opens: the official Claude Code panel or a terminal. */
  get handoffOpenIn(): HandoffTarget {
    const v = cfg().get<string>('handoff.openIn', 'auto');
    return v === 'panel' || v === 'terminal' ? v : 'auto';
  },
  /** Text placed in the prompt box when a conversation is reopened in the official panel (e.g. 繼續). */
  get panelPrompt(): string {
    return cfg().get<string>('handoff.panelPrompt', '') ?? '';
  },
  get briefPrompt(): string {
    return (
      cfg().get<string>('handoff.briefPrompt', '') ||
      '這是從另一個帳號交接過來的工作。請先閱讀交接文件 {file} 了解先前的任務與進度，然後接續完成尚未完成的部分。'
    );
  },
  /** Continue the same conversation on another account instead of Claude Code stopping to ask. */
  get allowAccountSwitch(): boolean {
    return cfg().get<boolean>('handoff.allowAccountSwitch', true);
  },
  get syncOfficialExtension(): boolean {
    return cfg().get<boolean>('officialExtension.syncEnvironment', true);
  },
  get officialExtensionTarget(): vscode.ConfigurationTarget {
    return cfg().get<string>('officialExtension.settingsTarget', 'user') === 'workspace'
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  },
  get sharedItems(): string[] {
    return cfg().get<string[]>('sharedConfig.items', DEFAULT_SHARED_ITEMS) ?? DEFAULT_SHARED_ITEMS;
  },
  get statusBarWindows(): 'both' | 'five_hour' | 'seven_day' {
    const v = cfg().get<string>('statusBar.windows', 'both');
    return v === 'five_hour' || v === 'seven_day' ? v : 'both';
  },
  get localStatsEnabled(): boolean {
    return cfg().get<boolean>('localStats.enabled', true);
  },
  get workspaceAccountSetting(): string | undefined {
    return cfg().get<string>('workspaceAccount') || undefined;
  },
};

export function onConfigChange(cb: (e: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SECTION)) cb(e);
  });
}
