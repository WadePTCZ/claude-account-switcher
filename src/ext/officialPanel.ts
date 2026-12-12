/**
 * Bridge to the official Claude Code VS Code extension (anthropic.claude-code) chat panel.
 *
 * - Open a specific conversation: command `claude-vscode.editor.open(sessionId, initialPrompt, viewColumn)`
 *   (used by other tools, verified on 2.1.237), falling back to the documented URI handler
 *   `<scheme>://anthropic.claude-code/open?session=<id>&prompt=<text>` (since 2.1.72).
 * - Find / close its tabs: webview tabs whose viewType contains `claudeVSCodePanel`; a tab is matched
 *   to a conversation by its label (the conversation title).
 * Known limit of the official extension: it only opens conversations that belong to the window's
 * first workspace folder — otherwise it silently starts a new one — so callers check that first.
 */
import * as vscode from 'vscode';
import { isInside, labelMatchesTitles, SessionInfo } from '../core/sessions';
import { log } from './log';

export const OFFICIAL_EXTENSION_ID = 'anthropic.claude-code';
const OPEN_COMMAND = 'claude-vscode.editor.open';
const PANEL_VIEW_TYPE = 'claudeVSCodePanel';

export class OfficialPanel {
  installed(): boolean {
    return !!vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID);
  }

  /** How we can open a conversation in the panel, or undefined if the extension isn't there. */
  async openMethod(): Promise<'command' | 'uri' | undefined> {
    const ext = vscode.extensions.getExtension(OFFICIAL_EXTENSION_ID);
    if (!ext) return undefined;
    try {
      if (!ext.isActive) await ext.activate();
    } catch {
      /* its commands may still be registered */
    }
    const cmds = await vscode.commands.getCommands(true);
    return cmds.includes(OPEN_COMMAND) ? 'command' : 'uri';
  }

  /** The official panel can only reopen conversations rooted in the first workspace folder. */
  canReopen(session: SessionInfo): boolean {
    const first = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!first) return false;
    return !session.cwd || isInside(session.cwd, first);
  }

  claudeTabs(): vscode.Tab[] {
    return vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes(PANEL_VIEW_TYPE));
  }

  tabsForSession(session: SessionInfo): vscode.Tab[] {
    return this.claudeTabs().filter((t) => labelMatchesTitles(t.label, session.titles ?? (session.title ? [session.title] : [])));
  }

  /** The conversation shown in the focused Claude tab, if it can be identified among `sessions`. */
  activeSession(sessions: SessionInfo[]): SessionInfo | undefined {
    const active = vscode.window.tabGroups.activeTabGroup?.activeTab;
    const tab = active && this.claudeTabs().includes(active) ? active : this.claudeTabs().find((t) => t.isActive);
    if (!tab) return undefined;
    const hits = sessions.filter((s) => labelMatchesTitles(tab.label, s.titles));
    return hits.length === 1 ? hits[0] : hits.sort((a, b) => b.mtime - a.mtime)[0];
  }

  /** Close tabs (this ends their Claude Code processes). Returns the column the first one was in. */
  async closeTabs(tabs: vscode.Tab[]): Promise<vscode.ViewColumn | undefined> {
    if (!tabs.length) return undefined;
    const column = tabs[0].group.viewColumn;
    try {
      await vscode.window.tabGroups.close(tabs, true);
    } catch (err) {
      log.warn(`無法關閉 Claude 分頁：${err}`);
    }
    await new Promise((r) => setTimeout(r, 700)); // let the old process exit before anything else touches the session
    return column;
  }

  async openSession(sessionId: string | undefined, opts: { prompt?: string; viewColumn?: vscode.ViewColumn } = {}): Promise<boolean> {
    const method = await this.openMethod();
    if (!method) return false;
    const prompt = opts.prompt || undefined;
    if (method === 'command') {
      try {
        await vscode.commands.executeCommand(OPEN_COMMAND, sessionId ?? '', prompt, opts.viewColumn);
        return true;
      } catch (err) {
        log.warn(`${OPEN_COMMAND} 失敗，改用 URI：${err}`);
      }
    }
    const q: string[] = [];
    if (sessionId) q.push(`session=${encodeURIComponent(sessionId)}`);
    if (prompt) q.push(`prompt=${encodeURIComponent(prompt)}`);
    const uri = vscode.Uri.parse(`${vscode.env.uriScheme}://${OFFICIAL_EXTENSION_ID}/open${q.length ? '?' + q.join('&') : ''}`);
    return vscode.env.openExternal(uri);
  }
}
