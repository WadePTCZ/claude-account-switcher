// Headless end-to-end test: real extension code, mocked `vscode` + mocked Anthropic HTTPS endpoints.
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { test } = require('node:test');

// ── fake HOME (os.homedir() reads $HOME on POSIX) ───────────────────────────
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-home-'));
process.env.HOME = HOME;
process.env.USER = 'tester';
delete process.env.CLAUDE_CONFIG_DIR;

// ── fake Anthropic endpoints ─────────────────────────────────────────────────
const calls = [];
const https = require('https');
const usageByToken = {
  tokA: { five_hour: { utilization: 92, resets_at: new Date(Date.now() + 2 * 3600e3).toISOString() }, seven_day: { utilization: 40, resets_at: new Date(Date.now() + 3 * 86400e3).toISOString() }, seven_day_opus: { utilization: 55, resets_at: null }, extra_usage: { is_enabled: false } },
  tokB: { five_hour: { utilization: 10, resets_at: new Date(Date.now() + 4 * 3600e3).toISOString() }, seven_day: { utilization: 5, resets_at: null } },
  tokB2: { five_hour: { utilization: 11, resets_at: null }, seven_day: { utilization: 6, resets_at: null } },
};
const profileByToken = {
  tokA: { account: { uuid: 'acct-A', email_address: 'me@gmail.com' }, organization: { uuid: 'org-A', name: "me's org", organization_type: 'claude_pro' } },
  tokB: { account: { uuid: 'acct-B', email_address: 'me@corp.com' }, organization: { uuid: 'org-B', name: 'Corp', organization_type: 'claude_team' } },
};
profileByToken.tokB2 = profileByToken.tokB;
https.request = (url, opts, cb) => {
  const req = new EventEmitter();
  let body = '';
  req.write = (b) => (body += b);
  req.destroy = (e) => req.emit('error', e);
  req.end = () => {
    const auth = (opts.headers && opts.headers.Authorization) || '';
    const token = auth.replace('Bearer ', '');
    calls.push({ url: String(url), token, body });
    let status = 200;
    let payload;
    if (String(url).endsWith('/api/oauth/usage')) payload = usageByToken[token] ?? ((status = 401), { error: { message: 'invalid token' } });
    else if (String(url).endsWith('/api/oauth/profile')) payload = profileByToken[token] ?? ((status = 401), {});
    else if (String(url).includes('/v1/oauth/token')) payload = { access_token: 'tokB2', refresh_token: 'refB2', expires_in: 28800 };
    else (status = 404), (payload = {});
    const res = Readable.from([Buffer.from(JSON.stringify(payload))]);
    res.statusCode = status;
    res.headers = {};
    setImmediate(() => cb(res));
  };
  return req;
};

// ── route require('vscode') to the mock ──────────────────────────────────────
const Module = require('module');
const { vscode, makeContext } = require('./vscode-mock');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return 'vscode';
  return origResolve.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscode };

const OUT = path.resolve(__dirname, '..', 'out');
const { encodeProjectDirName } = require(path.join(OUT, 'core', 'paths.js'));
const SID = '11111111-2222-4333-8444-555555555555';

function creds(token, extra = {}) {
  return JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'ref-' + token, expiresAt: Date.now() + 3600e3, scopes: ['user:inference', 'user:profile'], subscriptionType: token === 'tokA' ? 'pro' : 'team', rateLimitTier: 'default', ...extra } });
}
function oauthAccount(id) {
  return id === 'A'
    ? { accountUuid: 'acct-A', emailAddress: 'me@gmail.com', organizationUuid: 'org-A', organizationName: "me's org" }
    : { accountUuid: 'acct-B', emailAddress: 'me@corp.com', organizationUuid: 'org-B', organizationName: 'Corp' };
}
function writeSession(configDir, cwd) {
  const dir = path.join(configDir, 'projects', encodeProjectDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, `${SID}.jsonl`),
    [
      { type: 'user', sessionId: SID, cwd, timestamp: ts, message: { role: 'user', content: '實作帳號切換功能' } },
      { type: 'assistant', sessionId: SID, timestamp: ts, requestId: 'r1', message: { id: 'm1', model: 'claude-opus-4-5', content: [{ type: 'text', text: '好的' }], usage: { input_tokens: 5, output_tokens: 9, cache_creation_input_tokens: 100, cache_read_input_tokens: 0 } } },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
}
const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, timeout = 4000) {
  const start = Date.now();
  for (;;) {
    try {
      if (fn()) return;
    } catch {
      /* not yet */
    }
    if (Date.now() - start > timeout) throw new Error('timed out waiting for ' + what);
    await tick(25);
  }
}

test('isolated mode: import, usage, switch, continue conversation (resume + brief), workspace lock', async () => {
  const claude = path.join(HOME, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokA'));
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('A'), numStartups: 3 }));
  const work = path.join(HOME, '.claude-profiles', 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, '.credentials.json'), creds('tokB'));
  fs.writeFileSync(path.join(work, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('B') }));
  const repo = path.join(HOME, 'repo');
  fs.mkdirSync(repo);
  writeSession(claude, repo);
  vscode.workspace.workspaceFolders = [{ name: 'repo', uri: vscode.Uri.file(repo), index: 0 }];

  const ext = require(path.join(OUT, 'extension.js'));
  const ctx = makeContext(path.join(HOME, 'storage-iso'));
  const api = await ext.activate(ctx);
  try {
    assert.equal(api.registry.list().length, 1, 'default profile auto-created');
    assert.ok(vscode.__commands.has('claudeAccounts.switchAndContinue'));

    // import ~/.claude-profiles/work
    vscode.__script.quickPicks.push((items) => items);
    await vscode.commands.executeCommand('claudeAccounts.importAccounts');
    const work1 = api.registry.list().find((p) => p.configDir === work);
    assert.ok(work1, 'work profile imported');
    assert.equal(work1.label, 'me@corp.com');

    await vscode.commands.executeCommand('claudeAccounts.refreshUsage');
    await waitFor(() => api.monitor.views().every((v) => v.fiveHour && !v.fetching) && api.registry.get(work1.id).identity.organizationName, 'usage for both accounts');
    const views = api.monitor.views();
    const a = views.find((v) => v.isActive);
    const b = views.find((v) => v.profile.id === work1.id);
    assert.equal(a.fiveHour.utilization, 92);
    assert.equal(a.others[0].label, '7 天 · Opus');
    assert.equal(b.fiveHour.utilization, 10);
    assert.equal(api.registry.get(work1.id).identity.subscriptionType, 'team', 'plan from credentials');
    assert.equal(api.registry.get(work1.id).identity.organizationName, 'Corp');
    assert.ok(a.stats && a.stats.window7d.messages === 1, 'local stats read from transcript');
    assert.ok(vscode.__log.messages.some(([, m]) => /用量已達 92%/.test(m)), 'threshold notification for the active account');
    assert.equal(api.monitor.recommend(a.profile.id).profile.id, work1.id);
    assert.ok(!calls.some((c) => c.token === '' && c.url.includes('usage')), 'every usage call carries a token');

    // switch & continue → resume in work account
    vscode.__script.quickPicks.push((items) => items.find((i) => i.profile && i.profile.id === work1.id));
    vscode.__script.quickPicks.push((items) => items[0]); // session
    vscode.__script.quickPicks.push((items) => items.find((i) => i.mode === 'resume'));
    await vscode.commands.executeCommand('claudeAccounts.switchAndContinue');
    const copied = path.join(work, 'projects', encodeProjectDirName(repo), `${SID}.jsonl`);
    assert.ok(fs.existsSync(copied), 'transcript copied into the work profile');
    assert.equal(ctx.environmentVariableCollection.__map.get('CLAUDE_CONFIG_DIR'), work, 'integrated terminals now use the work dir');
    assert.equal(api.registry.activeId(), work1.id);
    const t = vscode.__log.terminals.at(-1);
    assert.equal(t.sent[0], `env CLAUDE_CONFIG_DIR=${work} claude --resume ${SID}`);
    assert.equal(t.opts.cwd, repo);

    // continue in work, then hand back to personal with a brief
    fs.appendFileSync(copied, JSON.stringify({ type: 'user', sessionId: SID, cwd: repo, timestamp: new Date().toISOString(), message: { role: 'user', content: '在公司帳號繼續' } }) + '\n');
    const personal = api.registry.list().find((p) => p.configDir === claude);
    vscode.__script.quickPicks.push((items) => items[0]); // session
    vscode.__script.quickPicks.push((items) => items.find((i) => i.mode === 'brief'));
    await vscode.commands.executeCommand('claudeAccounts.switchAndContinue', personal.id);
    const briefs = fs.readdirSync(path.join(HOME, 'storage-iso', 'handoffs'));
    assert.equal(briefs.length, 1);
    const md = fs.readFileSync(path.join(HOME, 'storage-iso', 'handoffs', briefs[0]), 'utf8');
    assert.match(md, /在公司帳號繼續/);
    const t2 = vscode.__log.terminals.at(-1);
    assert.match(t2.sent[0], /^env -u CLAUDE_CONFIG_DIR claude '.*handoffs\/.*\.md/);
    assert.equal(ctx.environmentVariableCollection.__map.has('CLAUDE_CONFIG_DIR'), false, 'default dir → variable removed');

    // lock workspace to work; switching away needs confirmation (declined here)
    vscode.__script.quickPicks.push((items) => items.find((i) => i.lock === true));
    await vscode.commands.executeCommand('claudeAccounts.bindWorkspace', work1.id);
    assert.equal(api.registry.activeId(), work1.id);
    vscode.__script.messages.push(undefined);
    await vscode.commands.executeCommand('claudeAccounts.switchTo', personal.id);
    assert.equal(api.registry.activeId(), work1.id, 'lock holds');

    // official extension sync
    vscode.__officialInstalled = true;
    await api.switcher.applyEnvironment();
    const envSetting = vscode.__overrides['claudeCode.environmentVariables'];
    assert.deepEqual(envSetting, [{ name: 'CLAUDE_CONFIG_DIR', value: work }]);
    vscode.__officialInstalled = false;
  } finally {
    ctx.subscriptions.forEach((d) => d.dispose());
  }
  assert.equal(vscode.__log.error.length, 0, 'no errors logged: ' + vscode.__log.error.join(' | '));
});

test('swap mode: capture logins into the vault, swap credentials, refresh an expired vault token', async () => {
  const claude = path.join(HOME, '.claude');
  // reset ~/.claude to account A
  fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokA'));
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('A'), numStartups: 9, projects: { x: 1 } }));
  vscode.__overrides['claudeAccounts.switchMode'] = 'swap';
  vscode.__log.error.length = 0;

  const ext = require(path.join(OUT, 'extension.js'));
  const ctx = makeContext(path.join(HOME, 'storage-swap'));
  const api = await ext.activate(ctx);
  try {
    vscode.__script.inputs.push('個人 Pro');
    await vscode.commands.executeCommand('claudeAccounts.captureCurrentLogin');
    assert.equal(api.registry.list().length, 1, 'placeholder profile reused');
    const personal = api.registry.active();
    assert.equal(personal.label, '個人 Pro');
    assert.equal(personal.identity.accountUuid, 'acct-A');

    // user logs into the company account (what `claude auth login` would write)
    fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokB'));
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('B'), numStartups: 9, projects: { x: 1 } }));
    vscode.__script.inputs.push('公司 Team');
    await vscode.commands.executeCommand('claudeAccounts.captureCurrentLogin');
    const company = api.registry.active();
    assert.equal(company.label, '公司 Team');
    assert.equal(api.registry.list().length, 2);

    // swap back to personal
    await vscode.commands.executeCommand('claudeAccounts.switchTo', personal.id);
    assert.equal(api.registry.activeId(), personal.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(claude, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, 'tokA');
    const gc = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8'));
    assert.equal(gc.oauthAccount.emailAddress, 'me@gmail.com');
    assert.equal(gc.numStartups, 9, 'other keys preserved');
    const vaultB = JSON.parse(ctx.secrets.__map.get(`claudeAccounts.vault.${company.id}`));
    assert.equal(JSON.parse(vaultB.credentials).claudeAiOauth.accessToken, 'tokB', 'outgoing login saved before swapping');

    // inactive company token expired → vaultOnly policy refreshes it in the vault
    const expired = JSON.parse(vaultB.credentials);
    expired.claudeAiOauth.expiresAt = Date.now() - 1000;
    await ctx.secrets.store(`claudeAccounts.vault.${company.id}`, JSON.stringify({ ...vaultB, credentials: JSON.stringify(expired) }));
    await vscode.commands.executeCommand('claudeAccounts.refreshUsage', company.id);
    await waitFor(() => api.monitor.views().find((x) => x.profile.id === company.id).fiveHour.utilization === 11, 'refreshed vault token usage');
    const v = api.monitor.views().find((x) => x.profile.id === company.id);
    assert.equal(v.fiveHour.utilization, 11, 'usage fetched with the refreshed token');
    const after = JSON.parse(JSON.parse(ctx.secrets.__map.get(`claudeAccounts.vault.${company.id}`)).credentials);
    assert.equal(after.claudeAiOauth.accessToken, 'tokB2');
    assert.equal(after.claudeAiOauth.refreshToken, 'refB2', 'rotated refresh token persisted');
    assert.equal(fs.readFileSync(path.join(claude, '.credentials.json'), 'utf8').includes('tokB2'), false, 'live credentials untouched');
  } finally {
    ctx.subscriptions.forEach((d) => d.dispose());
    delete vscode.__overrides['claudeAccounts.switchMode'];
  }
  assert.equal(vscode.__log.error.length, 0, 'no errors logged: ' + vscode.__log.error.join(' | '));
});

test('isolated mode: add account (new dir + shared config + login detection), sessions tree, bridge, dashboard state', async () => {
  delete vscode.__overrides['claudeAccounts.switchMode'];
  vscode.__log.error.length = 0;
  const claude = path.join(HOME, '.claude');
  fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokA'));
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('A') }));
  fs.writeFileSync(path.join(claude, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo mine' } }));
  fs.writeFileSync(path.join(claude, 'CLAUDE.md'), '# my rules');
  const ext = require(path.join(OUT, 'extension.js'));
  const storage = path.join(HOME, 'storage-add');
  const ctx = makeContext(storage);
  const api = await ext.activate(ctx);
  try {
    // simulate `claude auth login` finishing ~1s after the terminal opens
    const newDir = path.join(HOME, '.claude-profiles', 'side-project');
    const origCreate = vscode.window.createTerminal;
    vscode.window.createTerminal = (opts) => {
      const t = origCreate(opts);
      setTimeout(() => {
        fs.mkdirSync(newDir, { recursive: true });
        fs.writeFileSync(path.join(newDir, '.credentials.json'), creds('tokB'));
        fs.writeFileSync(path.join(newDir, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('B') }));
      }, 300);
      return t;
    };
    vscode.__script.inputs.push('Side Project');
    vscode.__script.quickPicks.push((items) => items.find((i) => i.action === 'new'));
    vscode.__script.quickPicks.push((items) => items.find((i) => i.share === true));
    await vscode.commands.executeCommand('claudeAccounts.addAccount');
    vscode.window.createTerminal = origCreate;
    const side = api.registry.list().find((p) => p.label === 'Side Project');
    assert.ok(side, 'profile created');
    assert.equal(side.configDir, newDir, 'slugified dir under profilesRoot');
    assert.ok(fs.lstatSync(path.join(newDir, 'CLAUDE.md')).isSymbolicLink(), 'shared config linked');
    const loginTerm = vscode.__log.terminals.at(-1);
    assert.equal(loginTerm.sent[0], `env CLAUDE_CONFIG_DIR=${newDir} claude auth login`);
    assert.equal(api.registry.get(side.id).identity.email, 'me@corp.com', 'identity picked up after login');
    assert.ok(vscode.__log.messages.some(([, m]) => /登入成功/.test(m)));

    // status-line bridge goes into the (shared, symlinked) settings.json once, preserving the original
    await vscode.commands.executeCommand('claudeAccounts.installStatuslineBridge');
    const settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    assert.match(settings.statusLine.command, /statusline-bridge\.sh/);
    assert.ok(fs.lstatSync(path.join(newDir, 'settings.json')).isSymbolicLink(), 'symlink kept, not replaced');
    const { originalFromBridgeCommand } = require(path.join(OUT, 'core', 'statuslineBridge.js'));
    assert.equal(originalFromBridgeCommand(settings.statusLine.command), 'echo mine');

    // a status-line snapshot for the side profile shows up as live usage
    fs.mkdirSync(path.join(newDir, '.account-switcher'), { recursive: true });
    fs.writeFileSync(path.join(newDir, '.account-switcher', 'statusline.json'), JSON.stringify({ session_id: 'x', model: { display_name: 'Sonnet' }, rate_limits: { five_hour: { used_percentage: 33, resets_at: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { used_percentage: 7, resets_at: Math.floor(Date.now() / 1000) + 86400 } } }));
    vscode.__overrides['claudeAccounts.usage.enabled'] = false;
    await vscode.commands.executeCommand('claudeAccounts.refreshUsage', side.id);
    const sv = api.monitor.views().find((v) => v.profile.id === side.id);
    assert.equal(sv.source, 'statusline');
    assert.equal(sv.fiveHour.utilization, 33);
    assert.ok(sv.bridgeInstalled);
    delete vscode.__overrides['claudeAccounts.usage.enabled'];

    // dashboard state
    const { buildDashState } = require(path.join(OUT, 'ext', 'ui', 'dashboard.js'));
    const st = buildDashState(api.registry, api.monitor);
    assert.equal(st.mode, 'isolated');
    assert.equal(st.profiles.length, 2);
    const dp = st.profiles.find((p) => p.id === side.id);
    assert.equal(dp.plan, 'Team');
    assert.equal(dp.isOrg, true);
    assert.ok(dp.configDir.startsWith('~'));
    assert.ok(JSON.stringify(st).indexOf('tok') === -1, 'no tokens leak into the webview state');

    // sessions tree lists sessions for the workspace, per profile
    const { SessionsTree } = require(path.join(OUT, 'ext', 'ui', 'sessionsTree.js'));
    const tree = new SessionsTree(api.registry);
    const roots = await tree.getChildren();
    assert.equal(roots.length, 2);
    const personalNode = roots.find((r) => r.profile.configDir === claude);
    const kids = await tree.getChildren(personalNode);
    assert.equal(kids[0].session.id, SID);
    const item = tree.getTreeItem(kids[0]);
    assert.equal(item.label, '實作帳號切換功能');
    assert.equal(item.command.command, 'claudeAccounts.session.actions');
    tree.dispose();
  } finally {
    ctx.subscriptions.forEach((d) => d.dispose());
  }
  assert.equal(vscode.__log.error.length, 0, 'no errors logged: ' + vscode.__log.error.join(' | '));
});

test('swap mode + official panel: company at 99% → personal Pro, same conversation reopened in the panel', async () => {
  vscode.__overrides['claudeAccounts.switchMode'] = 'swap';
  vscode.__officialInstalled = true;
  vscode.__log.error.length = 0;
  const opened = [];
  vscode.__commands.set('claude-vscode.editor.open', (...args) => opened.push(args));
  const claude = path.join(HOME, '.claude');
  const repo = path.join(HOME, 'repo');
  vscode.workspace.workspaceFolders = [{ name: 'repo', uri: vscode.Uri.file(repo), index: 0 }];

  // ~/.claude starts on the personal account; save it, then log into the company account and save that.
  fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokA'));
  fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('A'), numStartups: 1 }));
  const ext = require(path.join(OUT, 'extension.js'));
  const ctx = makeContext(path.join(HOME, 'storage-panel'));
  const api = await ext.activate(ctx);
  try {
    vscode.__script.inputs.push('個人 Pro');
    await vscode.commands.executeCommand('claudeAccounts.captureCurrentLogin');
    const personal = api.registry.active();
    fs.writeFileSync(path.join(claude, '.credentials.json'), creds('tokB'));
    fs.writeFileSync(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: oauthAccount('B'), numStartups: 1 }));
    vscode.__script.inputs.push('公司 Team');
    await vscode.commands.executeCommand('claudeAccounts.captureCurrentLogin');
    const company = api.registry.active();
    assert.equal(company.label, '公司 Team');

    // The company conversation, open in an official-panel tab and still running.
    const SID3 = '33333333-3333-4333-8333-333333333333';
    const dir = path.join(claude, 'projects', encodeProjectDirName(repo));
    const ts = new Date().toISOString();
    fs.writeFileSync(
      path.join(dir, `${SID3}.jsonl`),
      [
        { type: 'user', sessionId: SID3, cwd: repo, timestamp: ts, message: { role: 'user', content: '幫我整理 ZAP 掃描結果做簡報' } },
        { type: 'ai-title', sessionId: SID3, aiTitle: 'OWASP ZAP 結合 Laya 弱掃系統' },
        { type: 'assistant', sessionId: SID3, timestamp: ts, requestId: 'r9', message: { id: 'm9', model: 'claude-opus-5-5', content: [{ type: 'text', text: '第八輪完成了' }], usage: { input_tokens: 10, output_tokens: 500, cache_creation_input_tokens: 2000, cache_read_input_tokens: 148000 } } },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n') + '\n',
    );
    fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(claude, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID3, cwd: repo }));
    vscode.__addPanelTab('OWASP ZAP 結合 Laya 弱掃系統', 2);

    // "切換並接續對話" to the personal account
    vscode.__script.quickPicks.push((items) => {
      assert.equal(items[0].session.id, SID3, 'conversation in the focused panel tab is offered first');
      assert.match(items[0].description, /目前分頁/);
      return items[0];
    });
    vscode.__script.quickPicks.push((items) => {
      assert.equal(items[0].dest, 'panel', 'panel is the first (recommended) option');
      assert.match(items[0].detail, /\/compact/, 'large context → cost hint');
      return items[0];
    });
    vscode.__script.messages.push((buttons) => {
      assert.ok(buttons.includes('關閉並接續'));
      return '關閉並接續';
    });
    await vscode.commands.executeCommand('claudeAccounts.switchAndContinue', personal.id);

    assert.deepEqual(vscode.window.tabGroups.closed, ['OWASP ZAP 結合 Laya 弱掃系統'], 'old company tab closed first');
    assert.equal(JSON.parse(fs.readFileSync(path.join(claude, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, 'tokA', 'personal login is live');
    assert.equal(api.registry.activeId(), personal.id);
    assert.deepEqual(opened.at(-1), [SID3, undefined, 2], 'same conversation reopened in the same editor column');
    assert.ok(vscode.__log.messages.some(([, m]) => /在 Claude Code 面板重新開啟「OWASP ZAP 結合 Laya 弱掃系統」/.test(m)));
    const vaultB = JSON.parse(ctx.secrets.__map.get(`claudeAccounts.vault.${company.id}`));
    assert.equal(JSON.parse(vaultB.credentials).claudeAiOauth.accessToken, 'tokB', 'company login kept for later');

    // Later: plain switch back with the panel tab open → offer to reopen it under the new account.
    vscode.__addPanelTab('OWASP ZAP 結合 Laya 弱掃系統', 2);
    vscode.__script.messages.push((rest) => {
      assert.ok(rest.includes('切換並重開分頁'));
      assert.match(rest[0].detail, /重新開啟同一段對話/);
      return '切換並重開分頁';
    });
    vscode.__script.messages.push(undefined); // the "已切換" toast
    await vscode.commands.executeCommand('claudeAccounts.switchTo', company.id);
    assert.equal(JSON.parse(fs.readFileSync(path.join(claude, '.credentials.json'), 'utf8')).claudeAiOauth.accessToken, 'tokB');
    assert.equal(vscode.window.tabGroups.closed.length, 2);
    assert.deepEqual(opened.at(-1), [SID3, undefined, 2]);
    assert.ok(vscode.__log.messages.some(([, m]) => /重新開啟 1 個 Claude Code 面板分頁/.test(m)));

    // "重開目前對話" after a plain switch: focused tab → same conversation, with the configured prompt.
    vscode.__overrides['claudeAccounts.handoff.panelPrompt'] = '繼續';
    vscode.__addPanelTab('OWASP ZAP 結合 Laya 弱掃系統', 2);
    await vscode.commands.executeCommand('claudeAccounts.reopenInPanel');
    assert.deepEqual(opened.at(-1), [SID3, '繼續', 2]);
    delete vscode.__overrides['claudeAccounts.handoff.panelPrompt'];

    // Without the command (older official extension) the documented URI handler is used.
    vscode.__commands.delete('claude-vscode.editor.open');
    vscode.__addPanelTab('OWASP ZAP 結合 Laya 弱掃系統', 2);
    await vscode.commands.executeCommand('claudeAccounts.reopenInPanel');
    assert.match(vscode.__log.external.at(-1), new RegExp(`^vscode://anthropic\\.claude-code/open\\?session=${SID3}$`));
  } finally {
    ctx.subscriptions.forEach((d) => d.dispose());
    delete vscode.__overrides['claudeAccounts.switchMode'];
    vscode.__officialInstalled = false;
    fs.rmSync(path.join(claude, 'sessions'), { recursive: true, force: true });
  }
  assert.equal(vscode.__log.error.length, 0, 'no errors logged: ' + vscode.__log.error.join(' | '));
});
