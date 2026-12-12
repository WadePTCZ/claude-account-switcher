/**
 * Polls usage for every account, merges API + status-line data, keeps a shared history
 * (usage-cache.json, shared across VS Code windows so they don't all hit the API), computes
 * ETA / local token stats, and raises threshold / reset / auto-switch alerts.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { ApiError, fetchProfile, fetchUsage } from '../core/anthropicApi';
import { LocalStatsCollector, TokenStats } from '../core/localStats';
import { defaultConfigDir } from '../core/paths';
import { liveSessions, LiveSession } from '../core/sessions';
import { bridgeInstalledIn, readStatuslineSnapshot, StatuslineSnapshot } from '../core/statuslineBridge';
import { effectiveWindow, FIVE_HOURS, headroomScore, mergeSnapshots, NormalizedUsage, SEVEN_DAYS, UsageSource, UsageWindow } from '../core/usage';
import { compactHistory, estimateEta, Eta, formatClock, formatDuration, Sample } from '../core/usageMath';
import { config } from './config';
import { errMsg, log } from './log';
import { Profile, ProfileRegistry } from './profiles';
import { JsonFileStore } from './store';
import { TokenError, TokenProvider } from './tokens';

export type ErrorKind = 'nocreds' | 'expired' | 'auth' | 'rate' | 'network' | 'other';

interface ProfileUsageState {
  api?: NormalizedUsage;
  error?: { message: string; kind: ErrorKind; at: number };
  lastAttemptAt?: number;
  backoffUntil?: number;
  backoffMs?: number;
  identityCheckedAt?: number;
  history: Sample[];
}

interface UsageCacheDoc {
  version: 1;
  profiles: Record<string, ProfileUsageState>;
  notified: Record<string, number>;
}

export interface ProfileView {
  profile: Profile;
  isActive: boolean;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  others: UsageWindow[];
  extra?: NormalizedUsage['extra'];
  score?: number;
  eta?: Eta;
  dataAt?: number;
  source?: UsageSource;
  error?: ProfileUsageState['error'];
  history: Sample[];
  stats?: TokenStats;
  statsShared?: boolean;
  live: LiveSession[];
  statusline?: StatuslineSnapshot;
  bridgeInstalled: boolean;
  fetching: boolean;
}

export interface SwitchSuggestion {
  from: Profile;
  to: Profile;
  reason: string;
}

const TICK_MS = 30_000;
const STATS_EVERY_MS = 2 * 60_000;
const BRIDGE_CHECK_MS = 5 * 60_000;

export class UsageMonitor implements vscode.Disposable {
  private readonly store: JsonFileStore<UsageCacheDoc>;
  private readonly collector = new LocalStatsCollector();
  private readonly updated = new vscode.EventEmitter<void>();
  readonly onDidUpdate = this.updated.event;
  private readonly suggest = new vscode.EventEmitter<SwitchSuggestion>();
  readonly onSuggestSwitch = this.suggest.event;

  private timer?: NodeJS.Timeout;
  private ticking = false;
  private fetching = new Set<string>();
  private statusline = new Map<string, StatuslineSnapshot>();
  private live = new Map<string, LiveSession[]>();
  private stats = new Map<string, TokenStats>();
  private statsAt = 0;
  private bridge = new Map<string, boolean>();
  private bridgeAt = 0;
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly registry: ProfileRegistry, private readonly tokens: TokenProvider, storageDir: string) {
    this.store = new JsonFileStore<UsageCacheDoc>(path.join(storageDir, 'usage-cache.json'), () => ({ version: 1, profiles: {}, notified: {} }));
    this.subs.push(this.store, this.store.onDidChange(() => this.updated.fire()));
  }

  async start(): Promise<void> {
    await this.store.load();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  private state(id: string): ProfileUsageState {
    return this.store.get().profiles[id] ?? { history: [] };
  }

  /** Force a refresh now (ignores intervals; userInitiated also allows a one-off token refresh). */
  async refresh(profileId?: string, userInitiated = false): Promise<void> {
    const targets = profileId ? [this.registry.get(profileId)].filter((p): p is Profile => !!p) : this.registry.usable();
    if (config.usageEnabled) await Promise.all(targets.map((p) => this.fetchOne(p, { force: true, userInitiated })));
    await this.readLocal(true);
    this.updated.fire();
    await this.evaluateAlerts();
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.readLocal(false);
      if (config.usageEnabled) {
        const activeId = this.registry.activeId();
        await Promise.all(this.registry.usable().map((p) => this.fetchOne(p, { force: false, isActive: p.id === activeId })));
      }
      this.updated.fire();
      await this.evaluateAlerts();
    } catch (err) {
      log.error('用量更新失敗', err);
    } finally {
      this.ticking = false;
    }
  }

  private dirFor(p: Profile): string {
    return config.mode === 'swap' ? defaultConfigDir() : p.configDir;
  }

  /** Status-line cache, live sessions, bridge state and local token stats — all local file reads. */
  private async readLocal(forceStats: boolean): Promise<void> {
    const profiles = this.registry.list();
    const activeId = this.registry.activeId();
    const now = Date.now();
    for (const p of profiles) {
      const dir = this.dirFor(p);
      if (config.mode === 'swap' && p.id !== activeId) {
        this.live.set(p.id, []);
        continue; // shared dir: live data belongs to whoever is logged in
      }
      const snap = await readStatuslineSnapshot(dir).catch(() => undefined);
      if (snap) {
        const prev = this.statusline.get(p.id);
        this.statusline.set(p.id, snap);
        if (snap.usage && (!prev || snap.capturedAt > prev.capturedAt)) await this.addSample(p.id, snap.usage);
      }
      this.live.set(p.id, await liveSessions(dir).catch(() => []));
    }
    if (forceStats || now - this.bridgeAt > BRIDGE_CHECK_MS) {
      this.bridgeAt = now;
      for (const p of profiles) this.bridge.set(p.id, await bridgeInstalledIn(this.dirFor(p)).catch(() => false));
    }
    if (config.localStatsEnabled && (forceStats || now - this.statsAt > STATS_EVERY_MS)) {
      this.statsAt = now;
      const dirsDone = new Map<string, TokenStats>();
      for (const p of profiles) {
        const dir = this.dirFor(p);
        if (config.mode === 'swap' && p.id !== activeId) continue;
        const merged = mergeSnapshots(this.state(p.id).api, this.statusline.get(p.id)?.usage);
        const five = merged?.fiveHour?.resetsAt && merged.fiveHour.resetsAt > now ? merged.fiveHour.resetsAt - FIVE_HOURS : undefined;
        const seven = merged?.sevenDay?.resetsAt && merged.sevenDay.resetsAt > now ? merged.sevenDay.resetsAt - SEVEN_DAYS : undefined;
        try {
          const s =
            dirsDone.get(dir) ??
            (await this.collector.collect(dir, {
              fiveHourStart: five,
              sevenDayStart: seven,
              owned: config.mode === 'isolated' ? this.registry.ownership(dir) : undefined,
            }));
          dirsDone.set(dir, s);
          this.stats.set(p.id, s);
        } catch (err) {
          log.warn(`本機統計失敗（${p.label}）：${errMsg(err)}`);
        }
      }
    }
  }

  private async addSample(id: string, u: NormalizedUsage): Promise<void> {
    const sample: Sample = { t: u.fetchedAt, five: u.fiveHour?.utilization ?? null, seven: u.sevenDay?.utilization ?? null };
    const last = this.state(id).history.at(-1);
    if (last && last.t >= sample.t) return;
    await this.store.update((d) => {
      const cur = d.profiles[id] ?? { history: [] };
      if ((cur.history.at(-1)?.t ?? 0) >= sample.t) return;
      d.profiles[id] = { ...cur, history: compactHistory([...cur.history, sample]) };
    });
  }

  private async fetchOne(p: Profile, opts: { force: boolean; isActive?: boolean; userInitiated?: boolean }): Promise<void> {
    if (this.fetching.has(p.id)) return;
    const now = Date.now();
    const st = this.state(p.id);
    let interval = opts.isActive ? config.pollIntervalMs : config.pollIntervalMs * config.inactiveMultiplier;
    const sl = this.statusline.get(p.id);
    if (sl?.usage && now - sl.capturedAt < interval) interval *= 3; // live status-line data covers 5h/7d already
    const isDue = (s: ProfileUsageState) => {
      if (opts.force) return true; // concurrent duplicates are already dropped via `fetching`
      if (s.backoffUntil && now < s.backoffUntil) return false;
      return now - Math.max(s.lastAttemptAt ?? 0, s.api?.fetchedAt ?? 0) >= interval;
    };
    if (!isDue(st)) return;
    // Claim the slot in the shared cache (re-read from disk) so other windows skip this round.
    let claimed = false;
    await this.store.update((d) => {
      const cur = d.profiles[p.id] ?? { history: [] };
      if (!isDue(cur)) return;
      d.profiles[p.id] = { ...cur, lastAttemptAt: now };
      claimed = true;
    });
    if (!claimed) return;

    this.fetching.add(p.id);
    this.updated.fire();
    try {
      let token = await this.tokens.accessToken(p, { userInitiated: opts.userInitiated });
      let result;
      try {
        result = await fetchUsage(token);
      } catch (err) {
        if (!(err instanceof ApiError) || !err.isAuth) throw err;
        // Claude Code may have rotated the token since we read it — re-read, then (if allowed) refresh.
        const again = await this.tokens.accessToken(p, { userInitiated: opts.userInitiated });
        if (again !== token) token = again;
        else if (opts.userInitiated || config.tokenRefresh === 'all' || (config.tokenRefresh === 'vaultOnly' && !this.tokens.isLive(p))) {
          token = (await this.tokens.refresh(p)).accessToken;
        } else throw err;
        result = await fetchUsage(token);
      }
      const usage = result.usage;
      await this.store.update((d) => {
        const cur = d.profiles[p.id] ?? { history: [] };
        const sample: Sample = { t: usage.fetchedAt, five: usage.fiveHour?.utilization ?? null, seven: usage.sevenDay?.utilization ?? null };
        d.profiles[p.id] = { ...cur, api: usage, error: undefined, backoffMs: undefined, backoffUntil: undefined, history: compactHistory([...(cur.history ?? []), sample]) };
      });
      if (!st.identityCheckedAt || now - st.identityCheckedAt > 24 * 3600_000 || !p.identity?.subscriptionType) {
        await this.enrichIdentity(p, token);
      }
    } catch (err) {
      await this.recordError(p, err);
    } finally {
      this.fetching.delete(p.id);
    }
  }

  private async enrichIdentity(p: Profile, token: string): Promise<void> {
    try {
      const id = await fetchProfile(token);
      const cred = await this.tokens.load(p);
      const sub = cred?.blob.oauth?.subscriptionType ?? undefined;
      const tier = cred?.blob.oauth?.rateLimitTier ?? undefined;
      await this.registry.update(p.id, { identity: { ...(id ?? {}), ...(sub ? { subscriptionType: sub } : {}), ...(tier ? { rateLimitTier: tier } : {}) } });
    } catch (err) {
      log.debug(`無法取得「${p.label}」的帳號資料：${errMsg(err)}`);
    } finally {
      await this.store.update((d) => {
        d.profiles[p.id] = { ...(d.profiles[p.id] ?? { history: [] }), identityCheckedAt: Date.now() };
      });
    }
  }

  private async recordError(p: Profile, err: unknown): Promise<void> {
    let kind: ErrorKind = 'other';
    let backoff: number | undefined;
    if (err instanceof TokenError) kind = err.kind === 'nocreds' ? 'nocreds' : err.kind === 'expired' ? 'expired' : 'auth';
    else if (err instanceof ApiError) {
      if (err.isRateLimited) {
        kind = 'rate';
        const prev = this.state(p.id).backoffMs ?? 0;
        backoff = err.retryAfterMs ?? Math.min(60 * 60_000, Math.max(5 * 60_000, prev * 2));
      } else if (err.isAuth) kind = 'auth';
    } else if (/ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|逾時|socket/i.test(errMsg(err))) {
      kind = 'network';
      backoff = 2 * 60_000;
    }
    if (kind !== 'nocreds' && kind !== 'expired') log.warn(`「${p.label}」用量查詢失敗：${errMsg(err)}`);
    await this.store.update((d) => {
      const cur = d.profiles[p.id] ?? { history: [] };
      d.profiles[p.id] = {
        ...cur,
        error: { message: errMsg(err), kind, at: Date.now() },
        backoffMs: backoff,
        backoffUntil: backoff ? Date.now() + backoff : undefined,
      };
    });
  }

  // ─── Views ────────────────────────────────────────────────────────────────

  view(p: Profile, now = Date.now()): ProfileView {
    const st = this.state(p.id);
    const sl = this.statusline.get(p.id);
    const merged = mergeSnapshots(st.api, sl?.usage);
    const fiveHour = effectiveWindow(merged?.fiveHour, now);
    const sevenDay = effectiveWindow(merged?.sevenDay, now);
    const isActive = this.registry.activeId() === p.id;
    return {
      profile: p,
      isActive,
      fiveHour,
      sevenDay,
      others: (merged?.others ?? []).map((w) => effectiveWindow(w, now)!).filter(Boolean),
      extra: merged?.extra,
      score: headroomScore(merged, now),
      eta: estimateEta(st.history, fiveHour?.utilization, fiveHour?.resetsAt, now),
      dataAt: merged?.fetchedAt,
      source: merged?.source,
      error: st.error,
      history: st.history.filter((s) => s.t >= now - 24 * 3600_000),
      stats: this.stats.get(p.id),
      statsShared: config.mode === 'swap',
      live: this.live.get(p.id) ?? [],
      statusline: sl,
      bridgeInstalled: this.bridge.get(p.id) ?? false,
      fetching: this.fetching.has(p.id),
    };
  }

  views(): ProfileView[] {
    const now = Date.now();
    return this.registry.usable().map((p) => this.view(p, now));
  }

  /** Account with the most headroom (excluding `exceptId`), only among ones with fresh-enough data. */
  recommend(exceptId?: string): ProfileView | undefined {
    const now = Date.now();
    return this.views()
      .filter((v) => v.profile.id !== exceptId && v.score !== undefined && v.error?.kind !== 'nocreds' && (!v.dataAt || now - v.dataAt < 24 * 3600_000))
      .sort((a, b) => (a.score ?? 100) - (b.score ?? 100))[0];
  }

  // ─── Alerts ───────────────────────────────────────────────────────────────

  private async claimNotice(key: string, level: number): Promise<boolean> {
    if ((this.store.get().notified[key] ?? 0) >= level) return false;
    let ok = false;
    await this.store.update((d) => {
      if ((d.notified[key] ?? 0) >= level) return;
      d.notified[key] = level;
      ok = true;
      const cutoff = Date.now() - 8 * 24 * 3600_000;
      for (const [k, v] of Object.entries(d.notified)) {
        const ts = Number(k.split('|')[2]);
        if (Number.isFinite(ts) && ts < cutoff && v) delete d.notified[k];
      }
    });
    return ok;
  }

  private async evaluateAlerts(): Promise<void> {
    const now = Date.now();
    const thresholds = config.thresholds;
    const warnAt = thresholds[0] ?? 80;
    const activeId = this.registry.activeId();
    for (const v of this.views()) {
      const p = v.profile;
      // Threshold warnings — only for the account this window is using.
      if (v.isActive) {
        for (const w of [v.fiveHour, v.sevenDay]) {
          if (!w || typeof w.utilization !== 'number') continue;
          const level = [...thresholds].reverse().find((t) => w.utilization! >= t);
          if (!level) continue;
          const key = `${p.id}|${w.key}|${w.resetsAt ?? 0}`;
          if (await this.claimNotice(key, level)) {
            const reset = w.resetsAt ? `，${formatDuration(w.resetsAt - now)}後重置（${formatClock(w.resetsAt)}）` : '';
            const msg = `Claude「${p.label}」${w.label}用量已達 ${Math.round(w.utilization)}%${reset}`;
            const other = this.recommend(p.id);
            const actions = other && (other.score ?? 100) < level - 10 ? [`切換到「${other.profile.label}」並接續`] : [];
            // Never await a toast here: it stays pending until dismissed and would stall polling.
            const shown = level >= 95 ? vscode.window.showWarningMessage(msg, ...actions) : vscode.window.showInformationMessage(msg, ...actions);
            void shown.then((pick) => {
              if (pick && other) this.suggest.fire({ from: p, to: other.profile, reason: 'accepted' });
            });
          }
        }
      }
      // Reset notices — for any account (useful when waiting to switch back).
      const mode = config.notifyOnReset;
      const raw = this.state(p.id).api;
      if (mode !== 'off' && raw) {
        for (const w of [raw.fiveHour, raw.sevenDay]) {
          if (!w?.resetsAt || w.resetsAt > now || now - w.resetsAt > 30 * 60_000) continue;
          if (mode === 'whenHigh' && (w.utilization ?? 0) < warnAt) continue;
          const key = `${p.id}|${w.key}|${w.resetsAt}|reset`;
          if (await this.claimNotice(key, 1)) {
            const action = p.id !== activeId ? ['切換回此帳號'] : [];
            void vscode.window.showInformationMessage(`Claude「${p.label}」的${w.label}額度已重置`, ...action).then((pick) => {
              if (pick) void vscode.commands.executeCommand('claudeAccounts.switchTo', p.id);
            });
          }
        }
      }
    }
    // Auto-switch suggestion for the active account.
    const autoMode = config.autoSwitchMode;
    const active = this.views().find((v) => v.isActive);
    const binding = this.registry.binding();
    if (autoMode === 'off' || !active || active.score === undefined || binding?.lock) return;
    if (active.score < config.autoSwitchThreshold) return;
    const best = this.recommend(active.profile.id);
    if (!best || (best.score ?? 100) >= config.autoSwitchThreshold - 10) return;
    const key = `${active.profile.id}|autoswitch|${active.fiveHour?.resetsAt ?? 0}-${active.sevenDay?.resetsAt ?? 0}`;
    if (await this.claimNotice(key, 1)) {
      this.suggest.fire({
        from: active.profile,
        to: best.profile,
        reason: autoMode === 'auto' ? 'auto' : 'suggest',
      });
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.subs.forEach((s) => s.dispose());
    this.updated.dispose();
    this.suggest.dispose();
  }
}
