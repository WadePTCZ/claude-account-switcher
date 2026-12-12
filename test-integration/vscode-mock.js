// Minimal in-memory stand-in for the `vscode` module, enough to run activate() and the flows headless.
'use strict';
const path = require('path');
const pkg = require('../package.json');

const log = { info: [], warn: [], error: [], messages: [], terminals: [], configUpdates: [], external: [] };
const script = { quickPicks: [], inputs: [], messages: [] }; // queued answers

class EventEmitter {
  constructor() { this.listeners = new Set(); this.event = (fn) => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }; }
  fire(v) { for (const l of [...this.listeners]) l(v); }
  dispose() { this.listeners.clear(); }
}
class Disposable { constructor(fn) { this.fn = fn; } dispose() { this.fn && this.fn(); } }
class ThemeColor { constructor(id) { this.id = id; } }
class ThemeIcon { constructor(id) { this.id = id; } }
class MarkdownString {
  constructor(v = '') { this.value = v; }
  appendMarkdown(s) { this.value += s; return this; }
}
class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } }
class TabInputWebview { constructor(viewType) { this.viewType = viewType; } }

// editor tab groups (for the official Claude Code panel tabs)
const tabGroups = {
  all: [],
  activeTabGroup: undefined,
  closed: [],
  async close(tabs) {
    for (const t of [].concat(tabs)) {
      this.closed.push(t.label);
      t.group.tabs = t.group.tabs.filter((x) => x !== t);
      if (t.group.activeTab === t) t.group.activeTab = undefined;
    }
    return true;
  },
};
function addPanelTab(label, viewColumn = 2) {
  let g = tabGroups.all.find((x) => x.viewColumn === viewColumn);
  if (!g) {
    g = { viewColumn, tabs: [], activeTab: undefined, isActive: true };
    tabGroups.all.push(g);
  }
  const tab = { label, input: new TabInputWebview('mainThreadWebview-claudeVSCodePanel'), group: g, isActive: true };
  g.tabs.push(tab);
  g.activeTab = tab;
  tabGroups.activeTabGroup = g;
  return tab;
}
const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  parse: (s) => ({ scheme: s.split(':')[0], toString: () => s }),
  joinPath: (u, ...parts) => Uri.file(path.join(u.fsPath, ...parts)),
};

// configuration: defaults from package.json + overrides
const overrides = {};
function getConfiguration(section) {
  const props = pkg.contributes.configuration.properties;
  return {
    get(key, def) {
      const full = section ? `${section}.${key}` : key;
      if (full in overrides) return overrides[full];
      if (props[full] && 'default' in props[full]) return props[full].default;
      return def;
    },
    inspect(key) {
      const full = `${section}.${key}`;
      return { globalValue: overrides[full], workspaceValue: undefined };
    },
    async update(key, value) {
      overrides[`${section}.${key}`] = value;
      log.configUpdates.push({ key: `${section}.${key}`, value });
    },
  };
}

const commands = new Map();
const terminalCloseEmitter = new EventEmitter();
const configEmitter = new EventEmitter();

function nextAnswer(queue, items) {
  const a = queue.shift();
  if (typeof a === 'function') return a(items);
  return a;
}

const vscode = {
  EventEmitter, Disposable, ThemeColor, ThemeIcon, MarkdownString, TreeItem, Uri, TabInputWebview,
  StatusBarAlignment: { Left: 1, Right: 2 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ProgressLocation: { Notification: 15 },
  ViewColumn: { Active: -1, Beside: -2 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  version: '1.95.0-mock',
  env: {
    shell: '/bin/bash', uriScheme: 'vscode', clipboard: { writeText: async () => {} }, remoteName: undefined,
    openExternal: async (uri) => { log.external.push(String(uri)); return true; },
  },
  extensions: { getExtension: (id) => (id === 'anthropic.claude-code' && vscode.__officialInstalled ? { id, isActive: true, activate: async () => {} } : undefined) },
  workspace: {
    name: 'repo',
    workspaceFolders: [],
    getConfiguration,
    onDidChangeConfiguration: configEmitter.event,
    onDidChangeWorkspaceFolders: () => new Disposable(),
    getWorkspaceFolder: () => undefined,
    openTextDocument: async (arg) => ({ uri: arg, getText: () => (typeof arg === 'object' ? arg.content : '') }),
  },
  window: {
    activeTextEditor: undefined,
    createOutputChannel: () => ({
      info: (m) => log.info.push(m), warn: (m) => log.warn.push(m), error: (m) => log.error.push(m), debug: () => {}, show: () => {}, dispose: () => {},
    }),
    createStatusBarItem: () => ({ text: '', tooltip: undefined, show() {}, dispose() {} }),
    showInformationMessage: async (msg, ...rest) => { log.messages.push(['info', msg]); return nextAnswer(script.messages, rest); },
    showWarningMessage: async (msg, ...rest) => {
      log.messages.push(['warn', msg, rest[0] && typeof rest[0] === 'object' ? rest[0].detail : undefined]);
      return nextAnswer(script.messages, rest);
    },
    showErrorMessage: async (msg, ...rest) => { log.messages.push(['error', msg]); log.error.push(msg); return undefined; },
    showQuickPick: async (items) => nextAnswer(script.quickPicks, await items),
    showInputBox: async () => nextAnswer(script.inputs),
    showOpenDialog: async () => undefined,
    showTextDocument: async () => ({}),
    setStatusBarMessage: () => new Disposable(),
    withProgress: async (_o, fn) => fn({ report() {} }, { isCancellationRequested: false }),
    createTerminal: (opts) => {
      const t = { opts, sent: [], sendText(s) { this.sent.push(s); }, show() {}, dispose() { terminalCloseEmitter.fire(t); } };
      log.terminals.push(t);
      return t;
    },
    onDidCloseTerminal: terminalCloseEmitter.event,
    tabGroups,
    createTreeView: () => ({ visible: false, onDidChangeVisibility: () => new Disposable(), dispose() {} }),
    registerWebviewViewProvider: () => new Disposable(),
    createWebviewPanel: () => ({
      webview: { options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u, onDidReceiveMessage: () => new Disposable(), postMessage: async () => true },
      reveal() {}, onDidDispose: () => new Disposable(), onDidChangeViewState: () => new Disposable(), visible: true, dispose() {},
    }),
  },
  commands: {
    registerCommand: (id, fn) => { commands.set(id, fn); return new Disposable(() => commands.delete(id)); },
    executeCommand: async (id, ...args) => { const fn = commands.get(id); return fn ? fn(...args) : undefined; },
    getCommands: async () => [...commands.keys()],
  },
  __log: log,
  __script: script,
  __overrides: overrides,
  __commands: commands,
  __fireConfig: (key) => configEmitter.fire({ affectsConfiguration: (s) => key.startsWith(s) || s.startsWith(key) }),
  __officialInstalled: false,
  __addPanelTab: addPanelTab,
};

function memento() {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { if (v === undefined) m.delete(k); else m.set(k, v); }, keys: () => [...m.keys()] };
}

function makeContext(storageDir) {
  const secrets = new Map();
  const secretEmitter = new EventEmitter();
  const env = new Map();
  return {
    subscriptions: [],
    globalStorageUri: Uri.file(storageDir),
    extensionUri: Uri.file(path.resolve(__dirname, '..')),
    extension: { id: `${pkg.publisher}.${pkg.name}`, packageJSON: pkg },
    globalState: memento(),
    workspaceState: memento(),
    secrets: {
      get: async (k) => secrets.get(k),
      store: async (k, v) => { secrets.set(k, v); secretEmitter.fire({ key: k }); },
      delete: async (k) => { secrets.delete(k); secretEmitter.fire({ key: k }); },
      onDidChange: secretEmitter.event,
      __map: secrets,
    },
    environmentVariableCollection: {
      persistent: false, description: undefined,
      replace: (k, v) => env.set(k, v), delete: (k) => env.delete(k), get: (k) => (env.has(k) ? { value: env.get(k) } : undefined),
      __map: env,
    },
  };
}

module.exports = { vscode, makeContext };
