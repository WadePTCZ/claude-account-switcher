/** Burn-rate / ETA estimation and human-readable time formatting (zh-TW). */

export interface Sample {
  t: number; // epoch ms
  five?: number | null;
  seven?: number | null;
}

export interface Eta {
  /** % per hour, over the recent slope */
  ratePerHour: number;
  /** epoch ms when 100% is projected, undefined if not rising */
  hitAt?: number;
  /** true if the window resets before the projected hit */
  resetsFirst: boolean;
}

/**
 * Least-squares slope of the 5h utilization over the last `lookbackMs`, restricted to samples
 * after the most recent drop (a drop means the window reset — older points belong to another window).
 */
export function estimateEta(
  samples: Sample[],
  current: number | null | undefined,
  resetsAt: number | undefined,
  now = Date.now(),
  lookbackMs = 45 * 60_000,
): Eta | undefined {
  if (current === null || current === undefined) return undefined;
  const pts = samples
    .filter((s) => typeof s.five === 'number' && s.t <= now && s.t >= now - lookbackMs)
    .map((s) => ({ t: s.t, v: s.five as number }));
  let start = 0;
  for (let i = 1; i < pts.length; i++) if (pts[i].v + 0.5 < pts[i - 1].v) start = i;
  const p = pts.slice(start);
  if (p.length < 2 || p[p.length - 1].t - p[0].t < 5 * 60_000) return undefined;
  const n = p.length;
  const mt = p.reduce((a, b) => a + b.t, 0) / n;
  const mv = p.reduce((a, b) => a + b.v, 0) / n;
  let num = 0;
  let den = 0;
  for (const q of p) {
    num += (q.t - mt) * (q.v - mv);
    den += (q.t - mt) ** 2;
  }
  if (den === 0) return undefined;
  const perMs = num / den;
  const ratePerHour = perMs * 3600_000;
  if (perMs <= 0 || current >= 100) {
    return { ratePerHour: Math.max(0, ratePerHour), hitAt: current >= 100 ? now : undefined, resetsFirst: current < 100 };
  }
  const hitAt = now + (100 - current) / perMs;
  return { ratePerHour, hitAt, resetsFirst: resetsAt !== undefined && resetsAt <= hitAt };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return '現在';
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 1) return '不到 1 分鐘';
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h ? `${d} 天 ${h} 小時` : `${d} 天`;
  if (h > 0) return m ? `${h} 小時 ${m} 分` : `${h} 小時`;
  return `${m} 分`;
}

export function formatShortDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMin = Math.max(1, Math.round(ms / 60_000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

export function formatAgo(t: number | undefined, now = Date.now()): string {
  if (!t) return '從未';
  const ms = now - t;
  if (ms < 45_000) return '剛剛';
  return `${formatDuration(ms)}前`;
}

export function formatClock(t: number): string {
  const d = new Date(t);
  const sameDay = new Date().toDateString() === d.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(n));
}

export type Severity = 'ok' | 'warn' | 'critical';
export function severity(pct: number | null | undefined, warn = 80, critical = 95): Severity {
  if (pct === null || pct === undefined) return 'ok';
  if (pct >= critical) return 'critical';
  if (pct >= warn) return 'warn';
  return 'ok';
}

/** Down-sample history: keep at most one point per `bucketMs`, drop points older than `maxAgeMs`. */
export function compactHistory(samples: Sample[], now = Date.now(), maxAgeMs = 7 * 24 * 3600_000, bucketMs = 5 * 60_000): Sample[] {
  const recent = samples.filter((s) => s.t >= now - maxAgeMs).sort((a, b) => a.t - b.t);
  const byBucket = new Map<number, Sample>();
  for (const s of recent) byBucket.set(Math.floor(s.t / bucketMs), s); // last sample of each bucket wins
  return [...byBucket.values()];
}
