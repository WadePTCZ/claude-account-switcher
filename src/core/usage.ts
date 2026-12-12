/**
 * Usage data model + normalizers for the two sources we read:
 *  1. GET https://api.anthropic.com/api/oauth/usage  (undocumented; same call Claude Code's /usage makes)
 *  2. Claude Code's status-line JSON (`rate_limits`), captured by our optional status-line bridge
 */

export interface UsageWindow {
  key: string;
  label: string;
  utilization: number | null; // percent 0..100
  resetsAt?: number; // epoch ms
  windowMs?: number;
}

export interface ExtraUsage {
  enabled: boolean;
  monthlyLimit?: number | null; // in cents
  usedCredits?: number | null; // in cents
  utilization?: number | null;
}

export type UsageSource = 'api' | 'statusline';

export interface NormalizedUsage {
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  others: UsageWindow[];
  extra?: ExtraUsage;
  fetchedAt: number;
  source: UsageSource;
}

export const FIVE_HOURS = 5 * 3600_000;
export const SEVEN_DAYS = 7 * 24 * 3600_000;

const KNOWN_LABELS: Record<string, string> = {
  five_hour: '5 小時',
  seven_day: '7 天（全部模型）',
  seven_day_opus: '7 天 · Opus',
  seven_day_sonnet: '7 天 · Sonnet',
  seven_day_oauth_apps: '7 天 · OAuth 應用',
  seven_day_cowork: '7 天 · Cowork',
};

export function prettyLabel(key: string): string {
  if (KNOWN_LABELS[key]) return KNOWN_LABELS[key];
  const m = /^seven_day_(.+)$/.exec(key);
  if (m) return `7 天 · ${titleCase(m[1])}`;
  return titleCase(key);
}

function titleCase(s: string): string {
  return s
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

/** Accepts ISO strings, epoch seconds or epoch ms. */
export function parseTime(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') {
    if (/^\d+(\.\d+)?$/.test(v)) return parseTime(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function windowMsFor(key: string): number | undefined {
  if (/five|5h|session/i.test(key)) return FIVE_HOURS;
  if (/seven|7d|week/i.test(key)) return SEVEN_DAYS;
  return undefined;
}

function toWindow(key: string, o: any): UsageWindow | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const utilization = num(o.utilization ?? o.used_percentage ?? o.percent_used ?? o.percentage);
  const resetsAt = parseTime(o.resets_at ?? o.reset_at ?? o.resetsAt ?? o.reset_time);
  if (utilization === null && resetsAt === undefined) return undefined;
  return { key, label: prettyLabel(key), utilization, resetsAt, windowMs: windowMsFor(key) };
}

export function normalizeApiUsage(raw: any, now = Date.now()): NormalizedUsage {
  const result: NormalizedUsage = { others: [], fetchedAt: now, source: 'api' };
  if (!raw || typeof raw !== 'object') return result;

  for (const [key, value] of Object.entries(raw)) {
    if (key === 'extra_usage' || key === 'limits') continue;
    const w = toWindow(key, value);
    if (!w) continue;
    if (key === 'five_hour') result.fiveHour = w;
    else if (key === 'seven_day') result.sevenDay = w;
    else result.others.push(w);
  }

  // Newer responses may carry a structured `limits` array; fold it in without duplicating keys.
  if (Array.isArray(raw.limits)) {
    for (const l of raw.limits) {
      const key = String(l?.key ?? l?.type ?? l?.name ?? l?.id ?? l?.scope ?? l?.window ?? 'limit');
      const w = toWindow(key, l);
      if (!w) continue;
      if (typeof l?.label === 'string' && l.label) w.label = l.label;
      const isFive = /five_hour|5h|session/i.test(key) && !/seven|week|7d/i.test(key);
      const isSevenAll = /^(seven_day|weekly|week|7d)$/i.test(key);
      if (isFive && !result.fiveHour?.utilization) result.fiveHour = { ...w, windowMs: FIVE_HOURS };
      else if (isSevenAll && !result.sevenDay?.utilization) result.sevenDay = { ...w, windowMs: SEVEN_DAYS };
      else if (!result.others.some((o) => o.key === w.key)) result.others.push(w);
    }
  }

  const e = raw.extra_usage;
  if (e && typeof e === 'object') {
    result.extra = {
      enabled: !!e.is_enabled,
      monthlyLimit: num(e.monthly_limit),
      usedCredits: num(e.used_credits),
      utilization: num(e.utilization),
    };
  }
  result.others.sort((a, b) => a.label.localeCompare(b.label));
  return result;
}

export function normalizeStatuslineUsage(statusline: any, capturedAt: number): NormalizedUsage | undefined {
  const rl = statusline?.rate_limits;
  if (!rl || typeof rl !== 'object') return undefined;
  const fiveHour = toWindow('five_hour', rl.five_hour);
  const sevenDay = toWindow('seven_day', rl.seven_day);
  if (!fiveHour && !sevenDay) return undefined;
  const others: UsageWindow[] = [];
  for (const [key, value] of Object.entries(rl)) {
    if (key === 'five_hour' || key === 'seven_day') continue;
    const w = toWindow(key, value);
    if (w) others.push(w);
  }
  return { fiveHour, sevenDay, others, fetchedAt: capturedAt, source: 'statusline' };
}

/**
 * If a window's reset time has passed since the data was fetched, the real value is now 0.
 * We surface that instead of a stale number.
 */
export function effectiveWindow(w: UsageWindow | undefined, now = Date.now()): UsageWindow | undefined {
  if (!w) return undefined;
  if (w.resetsAt !== undefined && w.resetsAt <= now) return { ...w, utilization: 0, resetsAt: undefined };
  return w;
}

/** Highest utilization among the windows that actually block you (5h, 7d, model-specific 7d). */
export function headroomScore(u: NormalizedUsage | undefined, now = Date.now()): number | undefined {
  if (!u) return undefined;
  const values = [u.fiveHour, u.sevenDay, ...u.others.filter((o) => /seven_day_(opus|sonnet)$/.test(o.key))]
    .map((w) => effectiveWindow(w, now)?.utilization)
    .filter((v): v is number => typeof v === 'number');
  if (!values.length) return undefined;
  return Math.max(...values);
}

/** Newer of two snapshots, with windows missing from the newer one filled from the older. */
export function mergeSnapshots(a: NormalizedUsage | undefined, b: NormalizedUsage | undefined): NormalizedUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const [newer, older] = a.fetchedAt >= b.fetchedAt ? [a, b] : [b, a];
  return {
    ...newer,
    fiveHour: newer.fiveHour ?? older.fiveHour,
    sevenDay: newer.sevenDay ?? older.sevenDay,
    others: newer.others.length ? newer.others : older.others,
    extra: newer.extra ?? older.extra,
  };
}
