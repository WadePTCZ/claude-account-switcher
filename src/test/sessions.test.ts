import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { encodeProjectDirName, samePath } from '../core/paths';
import {
  buildHandoffBrief,
  compareTranscripts,
  executeSessionCopy,
  findProjectDirs,
  listSessionsForCwd,
  liveSessions,
  planSessionCopy,
} from '../core/sessions';
import { LocalStatsCollector, modelFamily, ownershipRanges } from '../core/localStats';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cas-sess-'));
const SID = '11111111-2222-4333-8444-555555555555';
const SID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function line(o: object): string {
  return JSON.stringify(o) + '\n';
}

function assistant(id: string, ts: string, usage: object, content: any[] = [{ type: 'text', text: 'ok' }], model = 'claude-opus-4-5-20251101') {
  return line({ type: 'assistant', sessionId: SID, timestamp: ts, requestId: 'req_' + id, message: { id, model, role: 'assistant', content, usage } });
}

function makeSession(configDir: string, cwd: string, sid = SID): string {
  const dir = path.join(configDir, 'projects', encodeProjectDirName(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sid}.jsonl`);
  const t0 = Date.now() - 60 * 60_000;
  const iso = (m: number) => new Date(t0 + m * 60_000).toISOString();
  let s = '';
  s += line({ type: 'user', sessionId: sid, cwd, gitBranch: 'main', timestamp: iso(0), message: { role: 'user', content: '<command-name>/clear</command-name>' } });
  s += line({ type: 'user', sessionId: sid, cwd, gitBranch: 'feat/login', timestamp: iso(1), message: { role: 'user', content: '幫我重構登入流程，加上 OAuth' } });
  s += assistant('msg_1', iso(2), { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 });
  // streaming duplicate of the same message (same id+requestId) — must be counted once
  s += assistant('msg_1', iso(2), { input_tokens: 10, output_tokens: 50, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 }, [
    { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: path.join(cwd, 'src/auth.ts'), old_string: 'a', new_string: 'b' } },
  ]);
  s += line({ type: 'user', sessionId: sid, cwd, timestamp: iso(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  s += assistant('msg_2', iso(4), { input_tokens: 20, output_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 3000 }, [
    { type: 'tool_use', id: 't2', name: 'TodoWrite', input: { todos: [{ content: '寫測試', status: 'completed' }, { content: '更新文件', status: 'in_progress' }] } },
  ]);
  s += line({ type: 'user', sessionId: sid, cwd, timestamp: iso(5), message: { role: 'user', content: [{ type: 'text', text: '再補上錯誤處理' }] } });
  s += line({ type: 'summary', summary: 'OAuth 登入重構', leafUuid: 'x' });
  fs.writeFileSync(file, s);
  return file;
}

test('sessions: discovery, metadata and live registry', async () => {
  const cfg = tmp();
  const cwd = path.join(tmp(), 'my.repo');
  makeSession(cfg, cwd);
  makeSession(cfg, path.join(cwd, 'packages', 'web'), SID2); // sub-folder session counts for the workspace
  const dirs = await findProjectDirs(cfg, cwd);
  assert.equal(dirs.length, 2);
  const list = await listSessionsForCwd(cfg, cwd);
  assert.equal(list.length, 2);
  const s = list.find((x) => x.id === SID)!;
  assert.equal(s.title, 'OAuth 登入重構');
  assert.equal(s.firstPrompt, '幫我重構登入流程，加上 OAuth');
  assert.equal(s.lastPrompt, '再補上錯誤處理');
  assert.equal(s.gitBranch, 'feat/login');
  assert.equal(s.contextTokens, 20 + 7 + 3000);
  assert.ok(samePath(s.cwd!, cwd));

  fs.mkdirSync(path.join(cfg, 'sessions'));
  fs.writeFileSync(path.join(cfg, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, cwd }));
  fs.writeFileSync(path.join(cfg, 'sessions', '999999.json'), JSON.stringify({ pid: 999999, sessionId: SID2 }));
  const live = await liveSessions(cfg);
  assert.deepEqual(live.map((l) => l.sessionId), [SID]);
});

test('sessions: copy to another profile with side-cars, then detect newer / diverged', async () => {
  const a = tmp();
  const b = tmp();
  const cwd = path.join(tmp(), 'repo');
  const file = makeSession(a, cwd);
  fs.mkdirSync(path.join(path.dirname(file), SID, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(file), SID, 'subagents', 'agent-x.jsonl'), '{}\n');
  fs.mkdirSync(path.join(a, 'file-history', SID), { recursive: true });
  fs.writeFileSync(path.join(a, 'file-history', SID, 'abc@v1'), 'old');
  fs.mkdirSync(path.join(a, 'todos'));
  fs.writeFileSync(path.join(a, 'todos', `${SID}-agent-${SID}.json`), '[]');

  const [session] = await listSessionsForCwd(a, cwd);
  let plan = await planSessionCopy(session, b);
  assert.equal(plan.relation, 'missing');
  const r = await executeSessionCopy(plan);
  assert.equal(r.copiedFiles, 4);
  assert.ok(fs.existsSync(path.join(b, 'projects', encodeProjectDirName(cwd), SID, 'subagents', 'agent-x.jsonl')));
  assert.ok(fs.existsSync(path.join(b, 'file-history', SID, 'abc@v1')));
  assert.equal((await planSessionCopy(session, b)).relation, 'identical');

  // Continue in B → B is newer; handing back to A must copy B over A ("src-newer").
  fs.appendFileSync(plan.dstFile, line({ type: 'user', message: { content: 'in B' } }));
  assert.equal(await compareTranscripts(plan.srcFile, plan.dstFile), 'dst-newer');
  const [inB] = await listSessionsForCwd(b, cwd);
  assert.equal((await planSessionCopy(inB, a)).relation, 'src-newer');

  // Both continued independently → diverged; copy keeps a backup.
  fs.appendFileSync(plan.srcFile, line({ type: 'user', message: { content: 'in A too' } }));
  plan = await planSessionCopy(session, b);
  assert.equal(plan.relation, 'diverged');
  const r2 = await executeSessionCopy(plan);
  assert.ok(r2.backupFile && fs.existsSync(r2.backupFile));
  assert.equal(fs.readFileSync(plan.dstFile, 'utf8'), fs.readFileSync(plan.srcFile, 'utf8'));
});

test('sessions: handoff brief contains task, todos, files, recent turns', async () => {
  const cfg = tmp();
  const cwd = path.join(tmp(), 'repo');
  const file = makeSession(cfg, cwd);
  const md = await buildHandoffBrief({ file, sessionId: SID, fromLabel: '個人 Pro', cwd });
  assert.match(md, /# 工作交接：OAuth 登入重構/);
  assert.match(md, /## 最初的任務\n\n幫我重構登入流程，加上 OAuth/);
  assert.match(md, /- \[x\] 寫測試/);
  assert.match(md, /- \[ \] 更新文件（進行中）/);
  assert.match(md, /`src[\\/]auth\.ts`（1 次）/);
  assert.match(md, /\*\*使用者：\*\*\n\n再補上錯誤處理/);
  assert.doesNotMatch(md, /command-name/);
});

test('localStats: dedupes streamed lines, attributes handed-off history, reads incrementally', async () => {
  const cfg = tmp();
  const cwd = path.join(tmp(), 'repo');
  const file = makeSession(cfg, cwd);
  const c = new LocalStatsCollector();
  let s = await c.collect(cfg);
  // msg_1 counted once with the larger output (50), msg_2 once
  assert.equal(s.window7d.messages, 2);
  assert.equal(s.window7d.output, 57);
  assert.equal(s.window7d.cacheRead, 3000);
  assert.equal(s.byModel7d['Opus 4.5'].messages, 2);

  fs.appendFileSync(file, assistant('msg_3', new Date().toISOString(), { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }));
  s = await c.collect(cfg);
  assert.equal(s.window7d.messages, 3, 'appended line picked up');

  // Session handed from this profile to another 30 min ago → only earlier entries count here.
  const at = Date.now() - 30 * 60_000;
  const events = [{ sessionId: SID, fromDir: cfg, toDir: '/other', at }];
  s = await c.collect(cfg, { owned: (sid) => ownershipRanges(events, sid, cfg, (x, y) => x === y) });
  assert.equal(s.window7d.messages, 2, 'msg_3 belongs to the other account');
  const other = ownershipRanges(events, SID, '/other', (x, y) => x === y)!;
  assert.deepEqual(other, [[at, Infinity]]);
});

test('localStats: model family names', () => {
  assert.equal(modelFamily('claude-opus-4-5-20251101'), 'Opus 4.5');
  assert.equal(modelFamily('claude-sonnet-4-20250514'), 'Sonnet 4');
  assert.equal(modelFamily('claude-3-5-sonnet-20241022'), 'Sonnet 3.5');
  assert.equal(modelFamily('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelFamily('claude-opus-5-5'), 'Opus 5.5');
});

test('sessions: ai-title / custom-title precedence and tab-label matching', async () => {
  const { extractMeta, labelMatchesTitles } = await import('../core/sessions');
  const lines = [
    { type: 'user', cwd: '/r', message: { content: '幫我整理 ZAP 掃描結果做簡報' } },
    { type: 'ai-title', aiTitle: '舊標題' },
    { type: 'ai-title', aiTitle: 'OWASP ZAP 結合 Laya 弱掃系統' },
  ];
  const m = extractMeta(lines, []);
  assert.equal(m.title, 'OWASP ZAP 結合 Laya 弱掃系統', 'last ai-title wins over the first prompt');
  assert.equal(extractMeta([...lines, { type: 'custom-title', customTitle: '我的名字' }], []).title, '我的名字');
  assert.ok(labelMatchesTitles('OWASP ZAP 結合 Laya 弱掃系統', m.titles));
  assert.ok(labelMatchesTitles('OWASP ZAP 結合 Laya…', m.titles), 'truncated tab label');
  assert.ok(!labelMatchesTitles('OWASP', m.titles), 'too short to be sure');
  assert.ok(!labelMatchesTitles('Another chat', m.titles));
});
