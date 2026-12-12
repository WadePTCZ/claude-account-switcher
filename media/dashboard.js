// @ts-check
/* Claude Account Switcher — dashboard webview. Rendering only; every action is posted to the extension. */
(function () {
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  const tip = /** @type {HTMLElement} */ (document.getElementById('tip'));
  const isSidebar = document.body.classList.contains('layout-sidebar');
  /** @type {any} */
  let state = (vscode.getState() || {}).state;
  /** remember which <details> are open across re-renders */
  const openDetails = new Set();

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'state') {
      state = e.data.state;
      vscode.setState({ state });
      render();
    }
  });
  setInterval(() => render(), 15000); // keep countdowns fresh

  app.addEventListener('click', (e) => {
    const el = /** @type {HTMLElement} */ (e.target).closest('[data-act]');
    if (!el) return;
    e.preventDefault();
    const menu = el.closest('details.menu');
    if (menu) /** @type {HTMLDetailsElement} */ (menu).open = false;
    vscode.postMessage({ type: el.getAttribute('data-act'), id: el.getAttribute('data-id') || undefined });
  });
  app.addEventListener('toggle', (e) => {
    const d = /** @type {HTMLDetailsElement} */ (e.target);
    const key = d.getAttribute && d.getAttribute('data-key');
    if (!key) return;
    if (d.open) openDetails.add(key);
    else openDetails.delete(key);
  }, true);
  document.addEventListener('click', (e) => {
    document.querySelectorAll('details.menu[open]').forEach((d) => {
      if (!d.contains(/** @type {Node} */ (e.target))) /** @type {HTMLDetailsElement} */ (d).open = false;
    });
  });

  // ── formatting ─────────────────────────────────────────────
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function dur(ms) {
    if (!isFinite(ms)) return '—';
    if (ms <= 0) return '現在';
    const m = Math.round(ms / 60000);
    if (m < 1) return '不到 1 分鐘';
    const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
    if (d) return h ? `${d} 天 ${h} 小時` : `${d} 天`;
    if (h) return mm ? `${h} 小時 ${mm} 分` : `${h} 小時`;
    return `${mm} 分`;
  }
  function clock(t) {
    const d = new Date(t);
    const hh = String(d.getHours()).padStart(2, '0'), mi = String(d.getMinutes()).padStart(2, '0');
    return new Date().toDateString() === d.toDateString() ? `${hh}:${mi}` : `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mi}`;
  }
  const ago = (t) => (!t ? '從未' : Date.now() - t < 45000 ? '剛剛' : `${dur(Date.now() - t)}前`);
  function tok(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
    return String(Math.round(n));
  }
  const money = (cents) => (cents == null ? '—' : '$' + (cents / 100).toFixed(2));
  function sev(p) {
    if (p == null) return 'ok';
    if (p >= state.critical) return 'critical';
    if (p >= state.warn) return 'warn';
    return 'ok';
  }

  // ── pieces ─────────────────────────────────────────────────
  function meter(w, fallbackLabel) {
    const label = esc((w && w.label) || fallbackLabel);
    if (!w || w.utilization == null) {
      return `<div class="meter nodata"><div class="mrow"><span class="mlabel">${label}</span><span class="mval">—</span></div><div class="track"><div class="fill" data-w="0"></div></div></div>`;
    }
    const v = Math.max(0, Math.min(100, w.utilization));
    const s = sev(v);
    const stateText = v >= 100 ? '■ 已達上限' : s === 'critical' ? '■ 接近上限' : s === 'warn' ? '▲ 注意' : '';
    const reset = w.resetsAt ? `${dur(w.resetsAt - Date.now())}後重置 · ${clock(w.resetsAt)}` : '';
    return `<div class="meter sev-${s}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(v)}" aria-label="${label}">
      <div class="mrow"><span class="mlabel">${label}</span>${stateText ? `<span class="mstate">${stateText}</span>` : ''}<span class="mval">${Math.round(w.utilization)}%</span></div>
      <div class="track"><div class="fill" data-w="${v}"></div></div>
      ${reset ? `<div class="mreset">${reset}</div>` : ''}
    </div>`;
  }

  function etaLine(p) {
    const e = p.eta;
    if (!e || !p.fiveHour || p.fiveHour.utilization == null) return '';
    if (p.fiveHour.utilization >= 100) return '';
    if (!e.hitAt || e.ratePerHour <= 0.5) return `<div class="eta muted"><span class="sym">◇</span>近期用量平穩</div>`;
    if (e.resetsFirst) return `<div class="eta muted"><span class="sym">◇</span>以目前速度（每小時 +${e.ratePerHour.toFixed(0)}%），重置前不會用完</div>`;
    return `<div class="eta bad"><span class="sym">▲</span>以目前速度（每小時 +${e.ratePerHour.toFixed(0)}%），約 ${dur(e.hitAt - Date.now())}後（${clock(e.hitAt)}）用完 5 小時額度</div>`;
  }

  function sparkline(p) {
    const pts = (p.history || []).filter((h) => h[0] >= Date.now() - 24 * 3600e3);
    if (pts.length < 2) return `<div class="spark"><div class="cap"><span>近 24 小時 · 5 小時用量</span></div><div class="muted small">累積資料中…</div></div>`;
    const W = 300, H = 38, t1 = Date.now(), t0 = t1 - 24 * 3600e3;
    const x = (t) => ((t - t0) / (t1 - t0)) * W;
    const y = (v) => H - (Math.max(0, Math.min(100, v)) / 100) * H;
    const poly = pts.map((h) => `${x(h[0]).toFixed(1)},${y(h[1]).toFixed(1)}`).join(' ');
    const peak = Math.max(...pts.map((h) => h[1]));
    return `<div class="spark" data-spark="${esc(p.id)}">
      <div class="cap"><span>近 24 小時 · 5 小時用量</span><span>最高 ${Math.round(peak)}%</span></div>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="近 24 小時 5 小時用量走勢，最高 ${Math.round(peak)}%">
        <line class="base" x1="0" y1="${H}" x2="${W}" y2="${H}" vector-effect="non-scaling-stroke"/>
        <line class="guide" x1="0" y1="${y(state.warn)}" x2="${W}" y2="${y(state.warn)}" vector-effect="non-scaling-stroke"/>
        <polyline class="line" points="${poly}" vector-effect="non-scaling-stroke"/>
        <circle class="marker" r="4" cx="0" cy="0" visibility="hidden"/>
        <rect class="hit" x="0" y="-6" width="${W}" height="${H + 12}"/>
      </svg>
    </div>`;
  }

  function errorRow(p) {
    const e = p.error;
    if (!e) return '';
    const stale = p.dataAt ? `（資料停在 ${ago(p.dataAt)}）` : '';
    const map = {
      nocreds: ['尚未登入此帳號', `<button class="primary" data-act="login" data-id="${p.id}">登入</button>`],
      expired: [`Access token 已過期${stale}`, `<button data-act="refreshToken" data-id="${p.id}">更新 Token</button>`],
      auth: [`授權失敗${stale}`, `<button data-act="login" data-id="${p.id}">重新登入</button>`],
      rate: [`查詢太頻繁，稍後會自動重試${stale}`, ''],
      network: [`網路錯誤，稍後重試${stale}`, ''],
      other: [`${esc(e.message)}${stale}`, ''],
    };
    const [msg, btn] = map[e.kind] || map.other;
    return `<div class="err" title="${esc(e.message)}"><span>⚠ ${msg}</span>${btn}</div>`;
  }

  function card(p) {
    const cls = ['card', 'c' + (p.colorIndex % 5)];
    if (p.isActive) cls.push('active');
    const others = (p.others || []).filter((o) => o.utilization != null);
    const sub = [p.email, p.isOrg && p.org ? p.org : '', p.configDir].filter(Boolean).map(esc).join(' · ');
    const src = p.fetching ? '更新中…' : p.dataAt ? `${p.source === 'statusline' ? '狀態列' : 'API'} · ${ago(p.dataAt)}` : state.usageEnabled ? '尚無資料' : '用量查詢已停用';
    const sl = p.statusline && Date.now() - p.statusline.capturedAt < 10 * 60e3 ? p.statusline : null;
    const stats = p.stats
      ? `<div class="row" title="${esc(p.stats.byModel.map((m) => `${m[0]}：${tok(m[1])}`).join('\n'))}">本機 tokens${p.stats.shared ? '（共用目錄合計）' : ''}：5h ${tok(p.stats.w5)} · 今日 ${tok(p.stats.today)} · 7 天 ${tok(p.stats.w7)}</div>`
      : '';
    const extra = p.extra ? `<div class="row">額外用量：${money(p.extra.usedCredits)} / ${money(p.extra.monthlyLimit)}</div>` : '';
    const live = p.live ? `<div class="row live">${p.live} 個 Claude Code 執行中${sl && sl.model ? ` · ${esc(sl.model)}` : ''}${sl && sl.contextUsedPct != null ? ` · 上下文 ${Math.round(sl.contextUsedPct)}%` : ''}${sl && sl.costUsd != null ? ` · $${sl.costUsd.toFixed(2)}` : ''}</div>` : '';
    const isRec = state.recommendedId === p.id;
    const menuKey = 'menu-' + p.id;
    const moreKey = 'more-' + p.id;
    return `<section class="${cls.join(' ')}" aria-label="${esc(p.label)}">
      <header>
        <div class="title"><span class="dot" aria-hidden="true"></span><h2>${esc(p.label)}</h2>
          ${p.plan ? `<span class="badge">${esc(p.plan)}</span>` : ''}
          ${p.isActive ? `<span class="badge on">使用中</span>` : ''}
          ${isRec ? `<span class="badge rec">★ 建議</span>` : ''}
        </div>
        ${sub ? `<div class="sub">${sub}</div>` : ''}
      </header>
      ${meter(p.fiveHour, '5 小時')}
      ${meter(p.sevenDay, '7 天（全部模型）')}
      ${others.length ? `<details class="more-limits" data-key="${moreKey}" ${openDetails.has(moreKey) ? 'open' : ''}><summary>其他限制（${others.length}）</summary>${others.map((o) => meter(o, o.label)).join('')}</details>` : ''}
      ${etaLine(p)}
      ${sparkline(p)}
      <div class="meta">
        ${errorRow(p)}
        ${live}
        ${extra}
        ${stats}
        <div class="row">資料來源：${src}</div>
      </div>
      <div class="actions">
        ${p.isActive ? '' : `<button class="primary" data-act="switch" data-id="${p.id}">切換</button><button data-act="continue" data-id="${p.id}" title="把目前帳號的對話帶到這個帳號繼續">切換並接續對話</button>`}
        <button data-act="terminal" data-id="${p.id}" title="以此帳號開啟 Claude Code 終端機">終端機</button>
        <span class="spacer"></span>
        <details class="menu" data-key="${menuKey}"><summary aria-label="更多動作" title="更多動作">⋯</summary>
          <div class="items">
            <button data-act="refresh" data-id="${p.id}">重新整理用量</button>
            <button data-act="refreshToken" data-id="${p.id}">更新 Token</button>
            <button data-act="login" data-id="${p.id}">重新登入</button>
            <button data-act="rename" data-id="${p.id}">重新命名</button>
            <button data-act="bind" data-id="${p.id}">綁定此工作區…</button>
            ${state.mode === 'isolated' && p.configDir && p.configDir !== '~/.claude' ? `<button data-act="linkShared" data-id="${p.id}">共用 ~/.claude 設定</button>` : ''}
            <button class="danger" data-act="remove" data-id="${p.id}">移除帳號</button>
          </div>
        </details>
      </div>
    </section>`;
  }

  function render() {
    if (!state) return;
    const active = state.profiles.find((p) => p.isActive);
    const rec = state.profiles.find((p) => p.id === state.recommendedId);
    const recUse = (p) => [p.fiveHour && p.fiveHour.utilization != null ? `5h ${Math.round(p.fiveHour.utilization)}%` : '', p.sevenDay && p.sevenDay.utilization != null ? `7d ${Math.round(p.sevenDay.utilization)}%` : ''].filter(Boolean).join(' · ');
    const banner =
      active && rec
        ? `<div class="banner" role="status"><span class="msg">▲「${esc(active.label)}」用量偏高（${recUse(active)}），「${esc(rec.label)}」還有額度（${recUse(rec)}）。</span>
           <button class="primary" data-act="continue" data-id="${rec.id}">切換並接續對話</button><button data-act="switch" data-id="${rec.id}">只切換</button></div>`
        : '';
    const binding = state.binding ? `<span class="chip ${state.binding.lock ? 'lock' : ''}" title="此工作區綁定的帳號">${state.binding.lock ? '🔒' : '📌'} ${esc(state.binding.label)}</span>` : '';
    const hint =
      !state.anyBridge && state.profiles.length
        ? `<div class="hint"><span class="msg muted">安裝「狀態列橋接」後，Claude Code 執行時會即時回報用量，不需額外 API 查詢（原本的 statusLine 照常運作）。</span><button data-act="installBridge">安裝</button></div>`
        : '';
    app.innerHTML = `
      <div class="toolbar">
        <h1>Claude 帳號</h1>
        <span class="chip" title="${state.mode === 'isolated' ? '每個帳號獨立的 CLAUDE_CONFIG_DIR，可同時使用' : '共用 ~/.claude，切換時替換登入憑證'}">${state.mode === 'isolated' ? '隔離模式' : '切換模式'}</span>
        ${binding}
        <span class="spacer"></span>
        <button class="icon" data-act="add" title="新增帳號">＋</button>
        <button class="icon" data-act="refresh" title="全部重新整理">⟳</button>
        ${isSidebar ? `<button class="icon" data-act="panel" title="在編輯器中開啟面板">⤢</button>` : ''}
        <button class="icon" data-act="settings" title="設定">⚙</button>
      </div>
      ${banner}
      <div class="grid">${state.profiles.map(card).join('')}</div>
      ${hint}
    `;
    app.querySelectorAll('.fill[data-w]').forEach((el) => {
      /** @type {HTMLElement} */ (el).style.width = el.getAttribute('data-w') + '%';
    });
    app.querySelectorAll('details[data-key]').forEach((d) => {
      if (openDetails.has(d.getAttribute('data-key'))) /** @type {HTMLDetailsElement} */ (d).open = true;
    });
    wireSparklines();
  }

  function wireSparklines() {
    app.querySelectorAll('[data-spark]').forEach((wrap) => {
      const id = wrap.getAttribute('data-spark');
      const p = state.profiles.find((x) => x.id === id);
      const svg = wrap.querySelector('svg');
      const marker = wrap.querySelector('.marker');
      if (!p || !svg || !marker) return;
      const pts = p.history.filter((h) => h[0] >= Date.now() - 24 * 3600e3);
      const W = 300, H = 38, t1 = Date.now(), t0 = t1 - 24 * 3600e3;
      svg.addEventListener('mousemove', (ev) => {
        const r = svg.getBoundingClientRect();
        const t = t0 + ((ev.clientX - r.left) / r.width) * (t1 - t0);
        let best = pts[0];
        for (const h of pts) if (Math.abs(h[0] - t) < Math.abs(best[0] - t)) best = h;
        marker.setAttribute('visibility', 'visible');
        marker.setAttribute('cx', String(((best[0] - t0) / (t1 - t0)) * W));
        marker.setAttribute('cy', String(H - (Math.max(0, Math.min(100, best[1])) / 100) * H));
        tip.textContent = `${clock(best[0])} · 5h ${Math.round(best[1])}%`;
        tip.hidden = false;
        tip.style.left = Math.min(window.innerWidth - 120, ev.clientX + 12) + 'px';
        tip.style.top = ev.clientY - 28 + 'px';
      });
      svg.addEventListener('mouseleave', () => {
        tip.hidden = true;
        marker.setAttribute('visibility', 'hidden');
      });
    });
  }

  render();
  vscode.postMessage({ type: 'ready' });
})();
