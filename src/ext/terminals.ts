import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ACCOUNT_DIALOG_ENV, findClaudeExecutable } from '../core/claudeCli';
import { envValueForConfigDir, homeDir } from '../core/paths';
import { buildClaudeCommand, detectShellKind, quoteExecutable, ShellKind } from '../core/shell';
import { config } from './config';
import { OFFICIAL_EXTENSION_ID } from './officialPanel';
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
  /** Installed `claude` to run when the bare command isn't on PATH; looked up in the background. */
  private located?: string;

  constructor() {
    this.subs.push(vscode.window.onDidCloseTerminal((t) => this.tracked.delete(t)));
    this.locate();
  }

  /** Refreshes `located`; also run after each open so a Claude Code installed later is used without a reload. */
  private locate(): void {
    const official = vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID)?.extensionPath;
    findClaudeExecutable({ home: homeDir(), bundledDirs: official ? [official] : [] }).then(
      (p) => (this.located = p),
      () => undefined,
    );
  }

  /** What starts Claude Code in this shell: the setting as written, or an executable path quoted for the shell. */
  private claudeCommand(kind: ShellKind): string {
    const configured = config.claudeCommand;
    const exe = configured === 'claude' ? this.located : path.isAbsolute(configured) && fs.existsSync(configured) ? configured : undefined;
    return exe ? quoteExecutable(kind, exe) : configured;
  }

  /** The value CLAUDE_CONFIG_DIR must have for this profile (undefined = unset → ~/.claude). */
  envValue(profile: Profile): string | undefined {
    return config.mode === 'swap' ? undefined : envValueForConfigDir(profile.configDir);
  }

  open(profile: Profile, opts: { cwd?: string; args?: string[]; sessionId?: string; title?: string } = {}): vscode.Terminal {
    const envValue = this.envValue(profile);
    // A resumed conversation may have started on another account; without this Claude Code stops before sending.
    const allowSwitch = config.allowAccountSwitch && !!opts.args?.includes('--resume');
    const term = vscode.window.createTerminal({
      name: opts.title ?? `Claude · ${profile.label}`,
      cwd: opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      env: { CLAUDE_CONFIG_DIR: envValue ?? null, ...(allowSwitch ? { [ACCOUNT_DIALOG_ENV]: '1' } : {}) },
      iconPath: new vscode.ThemeIcon('account'),
      color: new vscode.ThemeColor(COLORS[profile.colorIndex % COLORS.length]),
    });
    const kind = detectShellKind(vscode.env.shell);
    term.sendText(buildClaudeCommand(kind, this.claudeCommand(kind), opts.args ?? [], envValue), true);
    this.locate();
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
