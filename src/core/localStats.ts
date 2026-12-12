/**
 * Local token accounting from Claude Code transcripts (no network).
 * Reads each JSONL incrementally (append-only files → remember the byte offset), de-duplicates
 * streamed assistant lines by message id, and attributes copied (handed-off) history only to the
 * account that actually produced it.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { projectsDir } from './paths';
import { statOrUndefined } from './fsx';

export interface Totals {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
  messages: number;
}

export interface TokenStats {
  window5h: Totals;
  today: Totals;
  window7d: Totals;
  byModel7d: Record<string, Totals>;
  computedAt: number;
}

interface Entry {
  t: number;
  model: string;
  sessionId?: string;
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
}

interface FileState {
  offset: number;
  mtime: number;
  entries: Map<string, Entry>;
}

const KEEP_MS = 8 * 24 * 3600_000;

export function emptyTotals(): Totals {
  return { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, messages: 0 };
}

export function totalTokens(t: Totals): number {
  return t.input + t.output + t.cacheCreate + t.cacheRead;
}

function add(t: Totals, e: Entry): void {
  t.input += e.input;
  t.output += e.output;
  t.cacheCreate += e.cacheCreate;
  t.cacheRead += e.cacheRead;
  t.messages += 1;
}

export function entryFromLine(l: any): { key: string; entry: Entry } | undefined {
  if (l?.type !== 'assistant') return undefined;
  const m = l.message;
  const u = m?.usage;
  if (!u || typeof u.input_tokens !== 'number') return undefined;
  if (m.model === '<synthetic>') return undefined;
  const t = Date.parse(l.timestamp);
  if (Number.isNaN(t)) return undefined;
  const key = `${m.id ?? l.uuid}:${l.requestId ?? ''}`;
  return {
    key,
    entry: {
      t,
      model: typeof m.model === 'string' ? m.model : 'unknown',
      sessionId: typeof l.sessionId === 'string' ? l.sessionId : undefined,
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheCreate: u.cache_creation_input_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
    },
  };
}

/** Model id → short family name for display ("claude-opus-4-5-20251101" → "Opus 4.5"). */
export function modelFamily(model: string): string {
  const m = /claude-(?:(\d+)-(\d+)-)?(opus|sonnet|haiku|fable|mythos)(?:-(\d+)(?:-(\d+))?)?/i.exec(model);
  if (!m) return model;
  const name = m[3][0].toUpperCase() + m[3].slice(1).toLowerCase();
  let ver = '';
  if (m[1]) ver = `${m[1]}.${m[2]}`; // legacy "claude-3-5-sonnet-…"
  else if (m[4] && m[4].length <= 2) ver = m[5] && m[5].length <= 2 ? `${m[4]}.${m[5]}` : m[4];
  return ver ? `${name} ${ver}` : name;
}

/** Ranges [start, end) during which a profile owned a session; undefined ⇒ owned entirely. */
export type OwnershipFn = (sessionId: string) => Array<[number, number]> | undefined;

export class LocalStatsCollector {
  private files = new Map<string, FileState>();

  async collect(
    configDir: string,
    opts: { fiveHourStart?: number; sevenDayStart?: number; owned?: OwnershipFn; now?: number } = {},
  ): Promise<TokenStats> {
    const now = opts.now ?? Date.now();
    const prefix = path.join(configDir, 'projects') + path.sep;
    const seen = new Set<string>();
    for (const f of await this.transcriptFiles(configDir, now)) {
      seen.add(f.file);
      await this.ingest(f.file, f.size, f.mtime, now);
    }
    for (const k of [...this.files.keys()]) if (k.startsWith(prefix) && !seen.has(k)) this.files.delete(k);

    const start5 = opts.fiveHourStart ?? now - 5 * 3600_000;
    const start7 = opts.sevenDayStart ?? now - 7 * 24 * 3600_000;
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const stats: TokenStats = { window5h: emptyTotals(), today: emptyTotals(), window7d: emptyTotals(), byModel7d: {}, computedAt: now };
    const counted = new Set<string>();
    for (const [file, st] of this.files) {
      if (!file.startsWith(prefix)) continue;
      for (const [key, e] of st.entries) {
        if (counted.has(key)) continue; // same message appearing in a copied side-car
        counted.add(key);
        if (e.sessionId && opts.owned) {
          const ranges = opts.owned(e.sessionId);
          if (ranges && !ranges.some(([a, b]) => e.t >= a && e.t < b)) continue;
        }
        if (e.t >= start5) add(stats.window5h, e);
        if (e.t >= midnight.getTime()) add(stats.today, e);
        if (e.t >= start7) {
          add(stats.window7d, e);
          const fam = modelFamily(e.model);
          add((stats.byModel7d[fam] ??= emptyTotals()), e);
        }
      }
    }
    return stats;
  }

  private async transcriptFiles(configDir: string, now: number): Promise<{ file: string; size: number; mtime: number }[]> {
    const out: { file: string; size: number; mtime: number }[] = [];
    const walk = async (dir: string, depth: number) => {
      let entries: import('fs').Dirent[] = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of entries) {
        const p = path.join(dir, d.name);
        if (d.isDirectory() && depth < 4) await walk(p, depth + 1);
        else if (d.isFile() && d.name.endsWith('.jsonl')) {
          const st = await statOrUndefined(p);
          if (st && st.mtimeMs >= now - KEEP_MS) out.push({ file: p, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    await walk(projectsDir(configDir), 0);
    return out;
  }

  private async ingest(file: string, size: number, mtime: number, now: number): Promise<void> {
    let st = this.files.get(file);
    if (!st || size < st.offset) {
      st = { offset: 0, mtime: 0, entries: new Map() };
      this.files.set(file, st);
    }
    if (size > st.offset) {
      const fh = await fsp.open(file, 'r');
      try {
        // Large first reads are chunked to bound memory.
        while (st.offset < size) {
          const len = Math.min(size - st.offset, 8 * 1024 * 1024);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, st.offset);
          const lastNl = buf.lastIndexOf(0x0a, bytesRead - 1);
          if (lastNl < 0) {
            if (st.offset + bytesRead < size) {
              st.offset += bytesRead; // a single >8 MB line (huge tool output) — skip it
              continue;
            }
            break; // incomplete trailing line; wait for more
          }
          const text = buf.subarray(0, lastNl + 1).toString('utf8');
          for (const line of text.split('\n')) {
            if (!line || line[0] !== '{' || !line.includes('"usage"')) continue;
            let j: any;
            try {
              j = JSON.parse(line);
            } catch {
              continue;
            }
            const r = entryFromLine(j);
            if (!r || r.entry.t < now - KEEP_MS) continue;
            const prev = st.entries.get(r.key);
            if (!prev || r.entry.output >= prev.output) st.entries.set(r.key, r.entry);
          }
          st.offset += lastNl + 1;
        }
      } finally {
        await fh.close();
      }
    }
    st.mtime = mtime;
    for (const [k, e] of st.entries) if (e.t < now - KEEP_MS) st.entries.delete(k);
  }
}

// ─── Handoff ownership ────────────────────────────────────────────────────────

export interface HandoffEvent {
  sessionId: string;
  fromDir: string;
  toDir: string;
  at: number;
}

/** Time ranges during which `profileDir` was the account writing to `sessionId`. */
export function ownershipRanges(events: HandoffEvent[], sessionId: string, profileDir: string, same: (a: string, b: string) => boolean): Array<[number, number]> | undefined {
  const ev = events.filter((e) => e.sessionId === sessionId).sort((a, b) => a.at - b.at);
  if (!ev.length) return undefined;
  const ranges: Array<[number, number]> = [];
  let owner = ev[0].fromDir;
  let since = -Infinity;
  for (const e of ev) {
    if (same(owner, profileDir)) ranges.push([since, e.at]);
    owner = e.toDir;
    since = e.at;
  }
  if (same(owner, profileDir)) ranges.push([since, Infinity]);
  return ranges;
}
