/**
 * Claude Code session (conversation) discovery and cross-profile handoff.
 *
 * Layout inside a config dir:
 *   projects/<encoded-cwd>/<sessionId>.jsonl          main transcript (append-only)
 *   projects/<encoded-cwd>/<sessionId>/subagents/...  sub-agent transcripts, tool results
 *   file-history/<sessionId>/                         checkpoints used by /rewind
 *   todos/<sessionId>-agent-*.json, tasks/<sessionId>/, session-env/<sessionId>/
 *   sessions/<pid>.json                               live process registry
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as readline from 'readline';
import { encodeProjectDirName, projectsDir, samePath } from './paths';
import { copyRecursive, exists, hashPrefix, isPidAlive, parseJsonLines, readHeadTail, readJsonOrUndefined, statOrUndefined } from './fsx';

export interface SessionInfo {
  id: string;
  file: string;
  projectDirName: string;
  configDir: string;
  cwd?: string;
  title?: string;
  /** every name the session may be shown under (official panel tab label, /resume list…) */
  titles?: string[];
  firstPrompt?: string;
  lastPrompt?: string;
  gitBranch?: string;
  model?: string;
  /** tokens in the context at the last assistant turn (input + cache) — what a resume will re-send */
  contextTokens?: number;
  mtime: number;
  size: number;
}

const SESSION_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;

export function messageText(message: any): string | undefined {
  const c = message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts = c.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}

/** True for user lines that are real prompts (not tool results, meta, slash-command plumbing). */
export function isRealUserPrompt(line: any): boolean {
  if (line?.type !== 'user' || line.isMeta || line.isSidechain) return false;
  const text = messageText(line.message);
  if (!text) return false;
  const t = text.trimStart();
  return !(
    t.startsWith('<command-') ||
    t.startsWith('<local-command') ||
    t.startsWith('Caveat:') ||
    t.startsWith('<system-reminder>') ||
    t.startsWith('[Request interrupted')
  );
}

function oneLine(s: string | undefined, max = 120): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function extractMeta(lines: any[], fromTail: any[]): Partial<SessionInfo> {
  const meta: Partial<SessionInfo> = {};
  for (const l of lines) {
    if (!meta.cwd && typeof l?.cwd === 'string') meta.cwd = l.cwd;
    if (!meta.firstPrompt && isRealUserPrompt(l)) meta.firstPrompt = oneLine(messageText(l.message), 200);
    if (meta.cwd && meta.firstPrompt) break;
  }
  const all = [...lines, ...fromTail];
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let summary: string | undefined;
  for (const l of all) {
    if (l?.type === 'custom-title' && typeof l.customTitle === 'string') customTitle = l.customTitle;
    if (l?.type === 'ai-title' && typeof l.aiTitle === 'string') aiTitle = l.aiTitle; // rewritten as the session evolves: last wins
    if (l?.type === 'summary' && typeof l.summary === 'string') summary = l.summary;
    if (typeof l?.gitBranch === 'string' && l.gitBranch) meta.gitBranch = l.gitBranch;
    if (isRealUserPrompt(l)) meta.lastPrompt = oneLine(messageText(l.message), 200);
    if (l?.type === 'assistant' && l.message) {
      if (typeof l.message.model === 'string' && l.message.model !== '<synthetic>') meta.model = l.message.model;
      const u = l.message.usage;
      if (u && typeof u.input_tokens === 'number') {
        meta.contextTokens =
          (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
      }
    }
  }
  // Same precedence Claude Code uses: user-set name > AI title > legacy summary > first prompt.
  meta.title = oneLine(customTitle ?? aiTitle ?? summary ?? meta.firstPrompt, 80);
  meta.titles = [customTitle, aiTitle, summary, meta.firstPrompt].filter((t): t is string => !!t).map((t) => t.replace(/\s+/g, ' ').trim());
  return meta;
}

export async function readSessionInfo(file: string, configDir: string): Promise<SessionInfo | undefined> {
  const st = await statOrUndefined(file);
  if (!st?.isFile()) return undefined;
  const { head, tail } = await readHeadTail(file, 96 * 1024);
  const meta = extractMeta(parseJsonLines(head), parseJsonLines(tail));
  return {
    id: path.basename(file, '.jsonl'),
    file,
    projectDirName: path.basename(path.dirname(file)),
    configDir,
    mtime: st.mtimeMs,
    size: st.size,
    ...meta,
  };
}

async function listDirs(p: string): Promise<string[]> {
  try {
    return (await fsp.readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

async function sessionFilesIn(dir: string): Promise<{ file: string; mtime: number }[]> {
  let names: string[] = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const out: { file: string; mtime: number }[] = [];
  for (const n of names) {
    if (!SESSION_FILE_RE.test(n)) continue;
    const f = path.join(dir, n);
    const st = await statOrUndefined(f);
    if (st?.isFile()) out.push({ file: f, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const cwdCache = new Map<string, string | null>();

async function projectDirCwd(dir: string): Promise<string | undefined> {
  if (cwdCache.has(dir)) return cwdCache.get(dir) ?? undefined;
  for (const { file } of (await sessionFilesIn(dir)).slice(0, 3)) {
    const { head } = await readHeadTail(file, 32 * 1024);
    const cwd = parseJsonLines(head).find((l) => typeof l?.cwd === 'string')?.cwd;
    if (cwd) {
      cwdCache.set(dir, cwd);
      return cwd;
    }
  }
  cwdCache.set(dir, null);
  return undefined;
}

export function isInside(child: string, parent: string): boolean {
  if (samePath(child, parent)) return true;
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Project folders (inside one config dir) whose sessions ran in `cwd` or one of its sub-folders. */
export async function findProjectDirs(configDir: string, cwd: string, includeSubdirs = true): Promise<string[]> {
  const root = projectsDir(configDir);
  const names = await listDirs(root);
  const enc = encodeProjectDirName(cwd);
  const ci = process.platform === 'win32' || process.platform === 'darwin';
  const eq = (a: string, b: string) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  const starts = (a: string, b: string) => (ci ? a.toLowerCase().startsWith(b.toLowerCase()) : a.startsWith(b));
  const found = new Set<string>();
  for (const n of names) {
    if (eq(n, enc) || (enc.length > 200 && starts(n, enc.slice(0, 200)))) found.add(path.join(root, n));
  }
  const candidates = names.filter((n) => !found.has(path.join(root, n)) && (includeSubdirs ? starts(n, enc + '-') : false));
  // Long paths are truncated+hashed by Claude Code and encodings can collide, so confirm via the transcript's cwd.
  if (found.size === 0) candidates.push(...names.filter((n) => !starts(n, enc)));
  for (const n of candidates) {
    const dir = path.join(root, n);
    const real = await projectDirCwd(dir);
    if (real && (includeSubdirs ? isInside(real, cwd) : samePath(real, cwd))) found.add(dir);
  }
  return [...found];
}

export async function listSessionsForCwd(configDir: string, cwd: string, limit = 30): Promise<SessionInfo[]> {
  const files: { file: string; mtime: number }[] = [];
  for (const dir of await findProjectDirs(configDir, cwd)) files.push(...(await sessionFilesIn(dir)));
  files.sort((a, b) => b.mtime - a.mtime);
  const out: SessionInfo[] = [];
  for (const { file } of files.slice(0, limit)) {
    const info = await readSessionInfo(file, configDir);
    if (info && (info.firstPrompt || info.title)) out.push(info);
  }
  return out;
}

export async function findSessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  const root = projectsDir(configDir);
  for (const n of await listDirs(root)) {
    const f = path.join(root, n, `${sessionId}.jsonl`);
    if (await exists(f)) return f;
  }
  return undefined;
}

export interface LiveSession {
  pid: number;
  sessionId?: string;
  cwd?: string;
  startedAt?: number;
}

/** Running Claude Code processes registered in <configDir>/sessions/<pid>.json. */
export async function liveSessions(configDir: string): Promise<LiveSession[]> {
  const dir = path.join(configDir, 'sessions');
  let names: string[] = [];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const out: LiveSession[] = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const j = await readJsonOrUndefined(path.join(dir, n));
    const pid = Number(j?.pid ?? path.basename(n, '.json'));
    if (!isPidAlive(pid)) continue;
    out.push({
      pid,
      sessionId: typeof j?.sessionId === 'string' ? j.sessionId : undefined,
      cwd: typeof j?.cwd === 'string' ? j.cwd : undefined,
      startedAt: typeof j?.startedAt === 'number' ? j.startedAt : undefined,
    });
  }
  return out;
}

// ─── Cross-profile copy ────────────────────────────────────────────────────────

export type TranscriptRelation = 'missing' | 'identical' | 'src-newer' | 'dst-newer' | 'diverged';

/** Transcripts are append-only, so "A is a prefix of B" means B is strictly newer. */
export async function compareTranscripts(src: string, dst: string): Promise<TranscriptRelation> {
  const [s, d] = await Promise.all([statOrUndefined(src), statOrUndefined(dst)]);
  if (!s) throw new Error(`找不到來源對話：${src}`);
  if (!d) return 'missing';
  if (s.size === d.size) {
    return (await hashPrefix(src, s.size)) === (await hashPrefix(dst, d.size)) ? 'identical' : 'diverged';
  }
  if (s.size > d.size) return (await hashPrefix(src, d.size)) === (await hashPrefix(dst, d.size)) ? 'src-newer' : 'diverged';
  return (await hashPrefix(dst, s.size)) === (await hashPrefix(src, s.size)) ? 'dst-newer' : 'diverged';
}

export interface CopyPlan {
  sessionId: string;
  srcConfigDir: string;
  dstConfigDir: string;
  srcFile: string;
  dstFile: string;
  relation: TranscriptRelation;
}

export async function planSessionCopy(session: SessionInfo, dstConfigDir: string): Promise<CopyPlan> {
  // Same cwd ⇒ same encoded folder name in every profile, so reuse the source folder's name verbatim.
  const dstFile = path.join(projectsDir(dstConfigDir), session.projectDirName, `${session.id}.jsonl`);
  return {
    sessionId: session.id,
    srcConfigDir: session.configDir,
    dstConfigDir,
    srcFile: session.file,
    dstFile,
    relation: samePath(session.configDir, dstConfigDir) ? 'identical' : await compareTranscripts(session.file, dstFile),
  };
}

export interface CopyResult {
  copiedFiles: number;
  backupFile?: string;
}

/** Copy transcript + side-car state. Only call for 'missing' | 'src-newer' | 'diverged' (after the user agreed). */
export async function executeSessionCopy(plan: CopyPlan): Promise<CopyResult> {
  if (plan.relation === 'identical' || plan.relation === 'dst-newer') return { copiedFiles: 0 };
  let backupFile: string | undefined;
  if (plan.relation === 'diverged') {
    backupFile = `${plan.dstFile}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await fsp.copyFile(plan.dstFile, backupFile);
  }
  let copiedFiles = await copyRecursive(plan.srcFile, plan.dstFile);
  const id = plan.sessionId;
  const srcProj = path.dirname(plan.srcFile);
  const dstProj = path.dirname(plan.dstFile);
  copiedFiles += await copyRecursive(path.join(srcProj, id), path.join(dstProj, id));
  for (const sub of ['file-history', 'session-env', 'tasks']) {
    copiedFiles += await copyRecursive(path.join(plan.srcConfigDir, sub, id), path.join(plan.dstConfigDir, sub, id));
  }
  const todos = path.join(plan.srcConfigDir, 'todos');
  try {
    for (const n of await fsp.readdir(todos)) {
      if (n.startsWith(id)) copiedFiles += await copyRecursive(path.join(todos, n), path.join(plan.dstConfigDir, 'todos', n));
    }
  } catch {
    /* no todos */
  }
  return { copiedFiles, backupFile };
}

// ─── Brief handoff ────────────────────────────────────────────────────────────

export interface BriefInput {
  file: string;
  sessionId: string;
  fromLabel: string;
  cwd?: string;
  maxTurns?: number;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export async function buildHandoffBrief(input: BriefInput): Promise<string> {
  const maxTurns = input.maxTurns ?? 12;
  let firstPrompt: string | undefined;
  let summary: string | undefined;
  let gitBranch: string | undefined;
  let todos: any[] | undefined;
  const files = new Map<string, number>();
  const turns: { role: 'user' | 'assistant'; text: string }[] = [];

  const rl = readline.createInterface({ input: fs.createReadStream(input.file, 'utf8'), crlfDelay: Infinity });
  for await (const raw of rl) {
    if (!raw || raw[0] !== '{') continue;
    let l: any;
    try {
      l = JSON.parse(raw);
    } catch {
      continue;
    }
    if (l.isSidechain) continue;
    if (l.type === 'summary' && typeof l.summary === 'string') summary = l.summary;
    if (typeof l.gitBranch === 'string' && l.gitBranch) gitBranch = l.gitBranch;
    if (isRealUserPrompt(l)) {
      const text = messageText(l.message)!;
      if (!firstPrompt) firstPrompt = text;
      turns.push({ role: 'user', text });
    } else if (l.type === 'assistant' && Array.isArray(l.message?.content)) {
      const text = messageText(l.message);
      if (text) turns.push({ role: 'assistant', text });
      for (const c of l.message.content) {
        if (c?.type !== 'tool_use') continue;
        if (EDIT_TOOLS.has(c.name)) {
          const fp = c.input?.file_path ?? c.input?.notebook_path;
          if (typeof fp === 'string') files.set(fp, (files.get(fp) ?? 0) + 1);
        }
        if (c.name === 'TodoWrite' && Array.isArray(c.input?.todos)) todos = c.input.todos;
      }
    }
    if (turns.length > maxTurns * 4) turns.splice(0, turns.length - maxTurns * 2);
  }

  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n…（已截斷）' : s);
  const rel = (p: string) => (input.cwd && isInside(p, input.cwd) ? path.relative(input.cwd, p) || p : p);
  const out: string[] = [];
  out.push(`# 工作交接：${oneLine(summary ?? firstPrompt, 80) ?? input.sessionId}`);
  out.push('');
  out.push(`- 來源帳號：${input.fromLabel}`);
  if (input.cwd) out.push(`- 工作目錄：\`${input.cwd}\``);
  if (gitBranch) out.push(`- Git 分支：\`${gitBranch}\``);
  out.push(`- 原始 Session ID：\`${input.sessionId}\``);
  out.push(`- 完整對話紀錄（JSONL）：\`${input.file}\``);
  out.push('');
  if (firstPrompt) {
    out.push('## 最初的任務');
    out.push('');
    out.push(clip(firstPrompt.trim(), 4000));
    out.push('');
  }
  if (todos?.length) {
    out.push('## 待辦清單（最後狀態）');
    out.push('');
    for (const t of todos) {
      const mark = t.status === 'completed' ? 'x' : ' ';
      const extra = t.status === 'in_progress' ? '（進行中）' : '';
      out.push(`- [${mark}] ${t.content ?? t.activeForm ?? ''}${extra}`);
    }
    out.push('');
  }
  if (files.size) {
    out.push('## 已修改的檔案');
    out.push('');
    for (const [f, n] of [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)) out.push(`- \`${rel(f)}\`（${n} 次）`);
    out.push('');
  }
  const recent = turns.slice(-maxTurns);
  if (recent.length) {
    out.push(`## 最近的對話（最後 ${recent.length} 則）`);
    out.push('');
    for (const t of recent) {
      out.push(`**${t.role === 'user' ? '使用者' : 'Claude'}：**`);
      out.push('');
      out.push(clip(t.text.trim(), t.role === 'user' ? 2000 : 1500));
      out.push('');
    }
  }
  out.push('---');
  out.push('請以上述內容為準接續工作；若需要更早的細節，可讀取上方的 JSONL 對話紀錄。');
  return out.join('\n');
}

/**
 * Does a tab/list label refer to a session with these titles? Labels may be truncated with "…"
 * (or "..."), and whitespace may differ.
 */
export function labelMatchesTitles(label: string, titles: string[] | undefined): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const l = norm(label).replace(/(…|\.\.\.)$/, '').trim();
  if (l.length < 2 || !titles?.length) return false;
  return titles.some((t) => {
    const n = norm(t).replace(/(…|\.\.\.)$/, '').trim();
    if (!n) return false;
    if (n === l) return true;
    const [short, long] = n.length < l.length ? [n, l] : [l, n];
    return short.length >= 8 && long.startsWith(short); // one side truncated
  });
}
