import { strict as assert } from 'assert';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { identityFromOAuthAccount, identityFromProfileResponse, planLabel, writeOAuthAccount, readIdentity, sameLogin } from '../core/accountInfo';
import { FileCredentialLocation, isExpired, parseCredentialBlob, readCredentials, withUpdatedTokens } from '../core/credentials';
import { findClaudeExecutable } from '../core/claudeCli';
import { encodeProjectDirName, isInsideProjectsDir, keychainServiceName, normalizeDir, KEYCHAIN_BASE_SERVICE } from '../core/paths';
import { buildClaudeCommand, detectShellKind, quoteExecutable } from '../core/shell';
import { effectiveWindow, headroomScore, mergeSnapshots, normalizeApiUsage, normalizeStatuslineUsage, parseTime } from '../core/usage';
import { compactHistory, estimateEta, formatDuration, formatShortDuration, severity } from '../core/usageMath';
import { linkSharedItems } from '../core/sharedConfig';
import {
  buildBridgeCommand,
  installBridge,
  isBridgeCommand,
  originalFromBridgeCommand,
  readStatuslineSnapshot,
  SH_SCRIPT,
  uninstallBridge,
  writeBridgeScript,
} from '../core/statuslineBridge';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cas-test-'));

test('paths: project dir encoding mirrors Claude Code', () => {
  assert.equal(encodeProjectDirName('/Users/foo/Desktop/My.Proj_1'), '-Users-foo-Desktop-My-Proj-1');
  assert.equal(encodeProjectDirName('C:\\Users\\me\\repo'), 'C--Users-me-repo');
  assert.equal(normalizeDir('/tmp/x/'), '/tmp/x');
});

test('paths: keychain service name', () => {
  assert.equal(keychainServiceName(undefined), KEYCHAIN_BASE_SERVICE);
  const dir = '/Users/me/.claude-work';
  const h = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8);
  assert.equal(keychainServiceName(dir), `Claude Code-credentials-${h}`);
});

test('paths: a projects/ conversation folder is never a config dir', () => {
  const home = os.homedir();
  assert.equal(isInsideProjectsDir(path.join(home, '.claude', 'projects')), true);
  assert.equal(isInsideProjectsDir(path.join(home, '.claude', 'projects', 'C--Users-me-repo')), true);
  assert.equal(isInsideProjectsDir(path.join(home, '.claude', 'projects', 'C--Users-me-repo', 'sub')), true);
  assert.equal(isInsideProjectsDir(path.join(home, '.claude')), false);
  assert.equal(isInsideProjectsDir(path.join(home, '.claude-profiles', 'projects')), false, 'an account named "projects" is fine');
  const work = path.join(home, '.claude-work');
  assert.equal(isInsideProjectsDir(path.join(work, 'projects', 'x')), false);
  assert.equal(isInsideProjectsDir(path.join(work, 'projects', 'x'), [work]), true, 'projects/ of a known config dir');
  assert.equal(isInsideProjectsDir(path.join(home, '.Claude', 'Projects', 'x'), [], 'win32'), true);
  assert.equal(isInsideProjectsDir(path.join(home, '.Claude', 'Projects', 'x'), [], 'linux'), false, 'case-sensitive on Linux');
});

test('usage: normalizes the OAuth usage response', () => {
  const raw = {
    five_hour: { utilization: 35.0, resets_at: '2026-02-06T22:00:00+00:00' },
    seven_day: { utilization: 14.0, resets_at: '2026-02-12T20:00:00+00:00' },
    seven_day_sonnet: { utilization: 39.0, resets_at: '2026-02-09T14:00:00+00:00' },
    seven_day_opus: null,
    seven_day_oauth_apps: null,
    iguana_necktie: null,
    extra_usage: { is_enabled: true, monthly_limit: 100000, used_credits: 320.0, utilization: null },
  };
  const u = normalizeApiUsage(raw, 1000);
  assert.equal(u.fiveHour?.utilization, 35);
  assert.equal(u.fiveHour?.resetsAt, Date.parse('2026-02-06T22:00:00Z'));
  assert.equal(u.sevenDay?.utilization, 14);
  assert.deepEqual(u.others.map((o) => o.key), ['seven_day_sonnet']);
  assert.equal(u.others[0].label, '7 天 · Sonnet');
  assert.equal(u.extra?.monthlyLimit, 100000);
  assert.equal(u.extra?.usedCredits, 320);
});

test('usage: folds a structured limits[] array when flat keys are null', () => {
  const u = normalizeApiUsage({
    five_hour: null,
    seven_day: null,
    limits: [
      { type: 'five_hour', utilization: 12, resets_at: 1767225600 },
      { type: 'seven_day', utilization: 40, resets_at: '2026-01-08T08:00:00Z' },
      { type: 'seven_day_opus', label: 'Opus weekly', utilization: 70 },
    ],
  });
  assert.equal(u.fiveHour?.utilization, 12);
  assert.equal(u.fiveHour?.resetsAt, 1767225600 * 1000);
  assert.equal(u.sevenDay?.utilization, 40);
  assert.equal(u.others[0].label, 'Opus weekly');
});

test('usage: status-line rate_limits + merge + effective windows', () => {
  const sl = normalizeStatuslineUsage({ rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 2000 }, seven_day: { used_percentage: 41.2, resets_at: 9_000_000_000 } } }, 5000);
  assert.ok(sl);
  assert.equal(sl!.fiveHour?.resetsAt, 2000 * 1000);
  const api = normalizeApiUsage({ five_hour: { utilization: 10, resets_at: null }, seven_day_opus: { utilization: 80, resets_at: null } }, 1000);
  const m = mergeSnapshots(api, sl)!;
  assert.equal(m.source, 'statusline');
  assert.equal(m.fiveHour?.utilization, 23.5);
  assert.equal(m.others[0].key, 'seven_day_opus', 'model windows come from the API snapshot');
  assert.equal(effectiveWindow(m.fiveHour, 2_000_001)?.utilization, 0, 'reset passed → 0');
  assert.equal(headroomScore(m, 1000), 80);
  assert.equal(parseTime('1738425600'), 1738425600000);
});

test('usageMath: ETA from a rising series, ignoring samples before a reset', () => {
  const now = 10 * 3600_000;
  const samples = [
    { t: now - 40 * 60_000, five: 90 }, // previous window
    { t: now - 30 * 60_000, five: 5 },
    { t: now - 20 * 60_000, five: 10 },
    { t: now - 10 * 60_000, five: 15 },
    { t: now, five: 20 },
  ];
  // +5% per 10 min = 30%/h → from 20% hits 100% in 2h40m
  const eta = estimateEta(samples, 20, now + 4 * 3600_000, now)!;
  assert.ok(Math.abs(eta.ratePerHour - 30) < 0.01);
  assert.ok(Math.abs(eta.hitAt! - (now + (80 / 30) * 3600_000)) < 1000);
  assert.equal(eta.resetsFirst, false, 'window resets in 4h, limit hit in 2h40m');
  const soon = estimateEta(samples, 20, now + 2 * 3600_000, now)!;
  assert.equal(soon.resetsFirst, true, 'window resets in 2h, before the limit');
  assert.equal(estimateEta(samples.slice(0, 2), 5, undefined, now), undefined, 'not enough points after the reset');
});

test('usageMath: formatting + history compaction', () => {
  assert.equal(formatDuration(2 * 3600_000 + 13 * 60_000), '2 小時 13 分');
  assert.equal(formatDuration(3 * 86400_000 + 4 * 3600_000), '3 天 4 小時');
  assert.equal(formatShortDuration(2 * 3600_000 + 5 * 60_000), '2h05m');
  assert.equal(severity(85, 80, 95), 'warn');
  const now = 100 * 60_000;
  const s = Array.from({ length: 30 }, (_, i) => ({ t: i * 60_000 + 1, five: i }));
  const c = compactHistory(s, now);
  assert.equal(c.length, 6, 'one point per 5-minute bucket');
  assert.equal(c[c.length - 1].five, 29, 'latest sample of the bucket kept');
});

test('credentials: parse, hex decode, patch tokens without losing other keys', async () => {
  const raw = JSON.stringify({
    claudeAiOauth: { accessToken: 'sk-ant-oat01-a', refreshToken: 'sk-ant-ort01-b', expiresAt: 1000, scopes: ['user:inference'], subscriptionType: 'pro', rateLimitTier: 'default_claude_pro' },
    mcpOAuth: { foo: { token: 'x' } },
  });
  const b = parseCredentialBlob(raw)!;
  assert.equal(b.oauth?.subscriptionType, 'pro');
  assert.ok(isExpired(b.oauth, 0, 2000));
  assert.ok(parseCredentialBlob(Buffer.from(raw).toString('hex'))?.oauth, 'security -w may print hex');
  const patched = JSON.parse(withUpdatedTokens(b, { accessToken: 'new', expiresAt: 99, refreshToken: undefined }));
  assert.equal(patched.claudeAiOauth.accessToken, 'new');
  assert.equal(patched.claudeAiOauth.refreshToken, 'sk-ant-ort01-b', 'undefined fields keep old value');
  assert.deepEqual(patched.mcpOAuth, { foo: { token: 'x' } });

  const dir = tmp();
  const loc = new FileCredentialLocation(path.join(dir, '.credentials.json'));
  await loc.write(raw);
  if (process.platform !== 'win32') assert.equal(fs.statSync(loc.file).mode & 0o777, 0o600);
  const found = await readCredentials(dir, 'linux');
  assert.equal(found?.blob.oauth?.accessToken, 'sk-ant-oat01-a');
});

test('accountInfo: identity + plan labels + oauthAccount rewrite keeps other keys', async () => {
  const id = identityFromOAuthAccount({ accountUuid: 'u1', emailAddress: 'me@corp.com', organizationName: 'Corp', organizationUuid: 'o1' });
  assert.equal(id?.email, 'me@corp.com');
  const p = identityFromProfileResponse({ account: { uuid: 'u2', email_address: 'x@y.z' }, organization: { uuid: 'o2', name: 'Org', organization_type: 'claude_team', rate_limit_tier: 'default_raven' } });
  assert.equal(p?.subscriptionType, 'team');
  assert.equal(planLabel('max', 'default_claude_max_20x'), 'Max 20x');
  assert.equal(planLabel('pro'), 'Pro');

  const dir = tmp();
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ numStartups: 7, projects: { a: 1 }, oauthAccount: { emailAddress: 'old@x' } }));
  await writeOAuthAccount(dir, { emailAddress: 'new@x', accountUuid: 'u9' });
  const j = JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8'));
  assert.equal(j.numStartups, 7);
  assert.deepEqual(j.projects, { a: 1 });
  assert.equal((await readIdentity(dir))?.email, 'new@x');
});

test('accountInfo: same login = same account in the same organization', () => {
  const pro = { accountUuid: 'u1', email: 'Me@x.com', organizationUuid: 'personal' };
  assert.equal(sameLogin(pro, { accountUuid: 'u1', email: 'me@x.com', organizationUuid: 'personal' }), true);
  assert.equal(sameLogin(pro, { accountUuid: 'u1', email: 'me@x.com', organizationUuid: 'team' }), false, 'same person in another org (Pro vs Team) has its own quota');
  assert.equal(sameLogin(pro, { accountUuid: 'u1' }), true, 'organization unknown on one side');
  assert.equal(sameLogin(pro, { accountUuid: 'u2', email: 'me@x.com' }), false);
  assert.equal(sameLogin({ email: 'me@x.com' }, { email: 'ME@X.com' }), true, 'email when there is no uuid');
  assert.equal(sameLogin(pro, undefined), false);
});

test('shell: env is set inline for each shell family', () => {
  assert.equal(buildClaudeCommand('posix', 'claude', ['--resume', 'abc'], '/home/me/.claude-profiles/work'), 'env CLAUDE_CONFIG_DIR=/home/me/.claude-profiles/work claude --resume abc');
  assert.equal(buildClaudeCommand('posix', 'claude', ["it's"], undefined), `env -u CLAUDE_CONFIG_DIR claude 'it'\\''s'`);
  assert.equal(buildClaudeCommand('pwsh', 'claude', ['讀取 交接'], 'C:\\Users\\me\\p'), "$env:CLAUDE_CONFIG_DIR='C:\\Users\\me\\p'; claude '讀取 交接'");
  assert.equal(buildClaudeCommand('cmd', 'claude', [], undefined), 'set "CLAUDE_CONFIG_DIR=" && claude');
  assert.equal(detectShellKind('/usr/bin/fish'), 'fish');
  assert.equal(detectShellKind('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), 'pwsh');
  assert.equal(detectShellKind('/bin/zsh'), 'posix');
});

test('shell: executable paths with spaces still run in every shell', () => {
  const exe = 'C:\\Program Files\\Claude\\claude.exe';
  assert.equal(buildClaudeCommand('cmd', quoteExecutable('cmd', exe), ['auth', 'login'], undefined), 'set "CLAUDE_CONFIG_DIR=" && "C:\\Program Files\\Claude\\claude.exe" auth login');
  assert.equal(buildClaudeCommand('pwsh', quoteExecutable('pwsh', exe), ['auth', 'login'], 'C:\\p'), "$env:CLAUDE_CONFIG_DIR='C:\\p'; & 'C:\\Program Files\\Claude\\claude.exe' auth login");
  assert.equal(quoteExecutable('pwsh', 'C:\\Users\\me\\.local\\bin\\claude.exe'), 'C:\\Users\\me\\.local\\bin\\claude.exe', 'no spaces → unchanged');
  assert.equal(quoteExecutable('posix', '/home/a b/.local/bin/claude'), "'/home/a b/.local/bin/claude'");
});

test('claudeCli: uses an installed claude only when the bare command is not on PATH', async () => {
  const files = new Set<string>();
  const isFile = async (f: string) => [...files].some((x) => x.toLowerCase() === f.toLowerCase()); // like NTFS
  const win = { home: 'C:\\Users\\me', platform: 'win32' as const, isFile, env: { PATH: 'C:\\Windows\\System32;"C:\\tools"', PATHEXT: '.COM;.EXE;.BAT;.CMD' } };
  assert.equal(await findClaudeExecutable(win), undefined, 'nothing installed → keep `claude`');
  files.add('C:\\Users\\me\\.local\\bin\\claude.exe');
  assert.equal(await findClaudeExecutable(win), 'C:\\Users\\me\\.local\\bin\\claude.exe', 'native install whose folder is not on PATH');
  files.add('C:\\tools\\claude.cmd');
  assert.equal(await findClaudeExecutable(win), undefined, 'on PATH (quoted entry, PATHEXT) → keep `claude`');
  files.clear();
  const ext = 'C:\\Users\\me\\.vscode\\extensions\\anthropic.claude-code-2.1.333-win32-x64';
  files.add(ext + '\\resources\\native-binary\\claude.exe');
  assert.equal(await findClaudeExecutable({ ...win, bundledDirs: [ext] }), ext + '\\resources\\native-binary\\claude.exe', "official extension's bundled binary");
  const linux = { home: '/home/me', platform: 'linux' as const, env: { PATH: '/usr/bin:/bin' }, isFile: async (f: string) => f === '/home/me/.local/bin/claude' };
  assert.equal(await findClaudeExecutable(linux), '/home/me/.local/bin/claude');
});

test('shell: posix command actually runs with the right env', { skip: process.platform === 'win32' }, () => {
  const cmd = buildClaudeCommand('posix', 'sh -c', ['printf %s "$CLAUDE_CONFIG_DIR"'], "/tmp/with space/it's");
  const out = execFileSync('sh', ['-c', cmd], { env: { ...process.env, CLAUDE_CONFIG_DIR: 'inherited' } }).toString();
  assert.equal(out, "/tmp/with space/it's");
  const unset = execFileSync('sh', ['-c', buildClaudeCommand('posix', 'sh -c', ['printf %s "${CLAUDE_CONFIG_DIR-unset}"'], undefined)], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: 'inherited' },
  }).toString();
  assert.equal(unset, 'unset');
});

test('sharedConfig: links items, never overwrites', { skip: process.platform === 'win32' }, async () => {
  const src = tmp();
  const dst = tmp();
  fs.writeFileSync(path.join(src, 'settings.json'), '{}');
  fs.mkdirSync(path.join(src, 'agents'));
  fs.writeFileSync(path.join(dst, 'CLAUDE.md'), 'mine');
  fs.writeFileSync(path.join(src, 'CLAUDE.md'), 'shared');
  const r = await linkSharedItems(src, dst, ['settings.json', 'agents', 'CLAUDE.md', 'skills', '../evil']);
  assert.deepEqual(r.linked.sort(), ['agents', 'settings.json']);
  assert.ok(fs.lstatSync(path.join(dst, 'agents')).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(dst, 'CLAUDE.md'), 'utf8'), 'mine');
  assert.equal(r.skipped.length, 3);
  const again = await linkSharedItems(src, dst, ['settings.json']);
  assert.equal(again.skipped[0].reason, '已連結');
});

test('statusline bridge: command round-trip + install/uninstall keeps the original', async () => {
  const cmd = buildBridgeCommand('/x/statusline-bridge.sh', 'bash ~/.claude/statusline.sh', 'linux');
  assert.ok(isBridgeCommand(cmd));
  assert.equal(originalFromBridgeCommand(cmd), 'bash ~/.claude/statusline.sh');
  const win = buildBridgeCommand('C:\\s\\statusline-bridge.ps1', 'node x.js', 'win32');
  assert.equal(originalFromBridgeCommand(win), 'node x.js');

  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ model: 'opus', statusLine: { type: 'command', command: 'echo hi', padding: 0 } }));
  assert.equal(await installBridge(dir, '/x/statusline-bridge.sh', 'linux'), 'installed');
  assert.equal(await installBridge(dir, '/x/statusline-bridge.sh', 'linux'), 'already');
  let s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(s.model, 'opus');
  assert.equal(s.statusLine.padding, 0);
  assert.equal(originalFromBridgeCommand(s.statusLine.command), 'echo hi');
  assert.ok(await uninstallBridge(dir));
  s = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(s.statusLine.command, 'echo hi');

  const empty = tmp();
  await installBridge(empty, '/x/statusline-bridge.sh', 'linux');
  await uninstallBridge(empty);
  assert.equal(JSON.parse(fs.readFileSync(path.join(empty, 'settings.json'), 'utf8')).statusLine, undefined);
});

test('statusline bridge: the shell script caches JSON and forwards to the original command', { skip: process.platform === 'win32' }, async () => {
  const storage = tmp();
  const profile = tmp();
  const script = await writeBridgeScript(storage, 'linux');
  assert.equal(fs.readFileSync(script, 'utf8'), SH_SCRIPT);
  const input = JSON.stringify({
    session_id: 's-1',
    model: { display_name: 'Opus' },
    workspace: { current_dir: '/repo' },
    rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } },
  });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: profile };
  const own = execFileSync('sh', ['-c', buildBridgeCommand(script, undefined, 'linux')], { input, env }).toString();
  assert.equal(own, '5h 24% · 7d 41%');
  const snap = await readStatuslineSnapshot(profile);
  assert.equal(snap?.sessionId, 's-1');
  assert.equal(snap?.cwd, '/repo');
  assert.equal(snap?.usage?.fiveHour?.utilization, 23.5);
  const fwd = execFileSync('sh', ['-c', buildBridgeCommand(script, 'cat | wc -c | tr -d " "', 'linux')], { input, env }).toString().trim();
  assert.equal(Number(fwd), Buffer.byteLength(input), 'original status line receives the same stdin');
});
