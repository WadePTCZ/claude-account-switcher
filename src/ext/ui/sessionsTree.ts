/** Sidebar tree: conversations for the open workspace, grouped by account. */
import * as vscode from 'vscode';
import { defaultConfigDir } from '../../core/paths';
import { listSessionsForCwd, liveSessions, SessionInfo } from '../../core/sessions';
import { formatAgo, formatTokens } from '../../core/usageMath';
import { config } from '../config';
import { Profile, ProfileRegistry } from '../profiles';

type Node = { kind: 'profile'; profile: Profile; sessions: SessionInfo[]; live: Set<string> } | { kind: 'session'; session: SessionInfo; profile: Profile; live: boolean } | { kind: 'empty'; text: string };

export class SessionsTree implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private cache?: Promise<Node[]>;
  private readonly subs: vscode.Disposable[] = [];
  private timer?: NodeJS.Timeout;

  constructor(private readonly registry: ProfileRegistry) {
    this.subs.push(
      registry.onDidChange(() => this.refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
    );
  }

  attach(view: vscode.TreeView<Node>): void {
    const arm = () => {
      clearInterval(this.timer);
      if (view.visible) this.timer = setInterval(() => this.refresh(), 60_000);
    };
    this.subs.push(view.onDidChangeVisibility(arm));
    arm();
  }

  refresh(): void {
    this.cache = undefined;
    this.emitter.fire(undefined);
  }

  private async load(): Promise<Node[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) return [{ kind: 'empty', text: '開啟資料夾後即可看到此專案的對話' }];
    const profiles = config.mode === 'swap' ? [this.registry.active()] : this.registry.usable();
    const out: Node[] = [];
    for (const p of profiles) {
      const dir = config.mode === 'swap' ? defaultConfigDir() : p.configDir;
      const sessions: SessionInfo[] = [];
      for (const f of folders) sessions.push(...(await listSessionsForCwd(dir, f.uri.fsPath, 25).catch(() => [])));
      sessions.sort((a, b) => b.mtime - a.mtime);
      const live = new Set((await liveSessions(dir).catch(() => [])).map((l) => l.sessionId!).filter(Boolean));
      out.push({ kind: 'profile', profile: p, sessions, live });
    }
    return out;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) return (this.cache ??= this.load());
    if (node.kind === 'profile') {
      if (!node.sessions.length) return [{ kind: 'empty', text: '（此帳號在這個工作區沒有對話）' }];
      return node.sessions.map((s) => ({ kind: 'session', session: s, profile: node.profile, live: node.live.has(s.id) }));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'empty') {
      const it = new vscode.TreeItem(node.text);
      it.contextValue = 'empty';
      return it;
    }
    if (node.kind === 'profile') {
      const active = this.registry.activeId() === node.profile.id;
      const it = new vscode.TreeItem(node.profile.label, active || node.sessions.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      it.description = `${active ? '使用中 · ' : ''}${node.sessions.length} 段對話`;
      it.iconPath = new vscode.ThemeIcon(active ? 'account' : 'person');
      it.contextValue = 'profile';
      return it;
    }
    const s = node.session;
    const it = new vscode.TreeItem(s.title ?? s.id, vscode.TreeItemCollapsibleState.None);
    it.description = [formatAgo(s.mtime), s.gitBranch].filter(Boolean).join(' · ');
    it.iconPath = new vscode.ThemeIcon(node.live ? 'pulse' : 'comment-discussion');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${s.title ?? s.id}**\n\n`);
    if (s.firstPrompt) md.appendMarkdown(`最初：${s.firstPrompt}\n\n`);
    if (s.lastPrompt && s.lastPrompt !== s.firstPrompt) md.appendMarkdown(`最後：${s.lastPrompt}\n\n`);
    md.appendMarkdown(`帳號：${node.profile.label}${node.live ? '（執行中）' : ''}  \n`);
    if (s.model) md.appendMarkdown(`模型：${s.model}  \n`);
    if (s.contextTokens) md.appendMarkdown(`上下文：約 ${formatTokens(s.contextTokens)} tokens  \n`);
    md.appendMarkdown(`Session：\`${s.id}\``);
    it.tooltip = md;
    it.contextValue = node.live ? 'session.live' : 'session';
    it.command = { command: 'claudeAccounts.session.actions', title: '對話動作', arguments: [node] };
    return it;
  }

  dispose(): void {
    clearInterval(this.timer);
    this.subs.forEach((s) => s.dispose());
    this.emitter.dispose();
  }
}

export type SessionNode = Extract<Node, { kind: 'session' }>;
