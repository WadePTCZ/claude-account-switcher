import * as vscode from 'vscode';
import { envValueForConfigDir } from '../core/paths';
import { buildClaudeCommand, detectShellKind } from '../core/shell';
import { config } from './config';
import { Profile } from './profiles';

const COLORS = ['terminal.ansiBlue', 'terminal.ansiMagenta', 'terminal.ansiCyan', 'terminal.ansiGreen', 'terminal.ansiYellow'];

export interface TrackedTerminal {
  profileId: string;
  sessionId?: string;
  startedAt: number;
}

export class ClaudeTerminals implements vscode.Disposable {
  private readonly tracked = new Map<vscode.Terminal, TrackedTerminal>();
  private readonly subs: vscode.Disposable[] = [];

  constructor() {
    this.subs.push(vscode.window.onDidCloseTerminal((t) => this.tracked.delete(t)));
  }

  /** The value CLAUDE_CONFIG_DIR must have for this profile (undefined = unset → ~/.claude). */
  envValue(profile: Profile): string | undefined {
    return config.mode === 'swap' ? undefined : envValueForConfigDir(profile.configDir);
  }

  open(profile: Profile, opts: { cwd?: string; args?: string[]; sessionId?: string; title?: string } = {}): vscode.Terminal {
    const envValue = this.envValue(profile);
    const term = vscode.window.createTerminal({
      name: opts.title ?? `Claude · ${profile.label}`,
      cwd: opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      env: { CLAUDE_CONFIG_DIR: envValue ?? null },
      iconPath: new vscode.ThemeIcon('account'),
      color: new vscode.ThemeColor(COLORS[profile.colorIndex % COLORS.length]),
    });
    const kind = detectShellKind(vscode.env.shell);
    term.sendText(buildClaudeCommand(kind, config.claudeCommand, opts.args ?? [], envValue), true);
    term.show();
    this.tracked.set(term, { profileId: profile.id, sessionId: opts.sessionId, startedAt: Date.now() });
    return term;
  }

  forProfile(profileId: string): vscode.Terminal[] {
    return [...this.tracked.entries()].filter(([, v]) => v.profileId === profileId).map(([t]) => t);
  }

  forSession(sessionId: string): vscode.Terminal[] {
    return [...this.tracked.entries()].filter(([, v]) => v.sessionId === sessionId).map(([t]) => t);
  }

  dispose(): void {
    this.subs.forEach((s) => s.dispose());
  }
}
