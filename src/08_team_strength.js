// ---------- team strength ----------
// Attack/defence from goals (xG later), shrunk toward the league average by TM_K goals.
// TM_K=6 was the best of 1..12 when backtested on 2026/27 top-5 league matches (log loss 0.988 vs 1.059 base rates, 1.106 table order).
const TM_K = 3;
// Team strength model (Maher-style Poisson with shrinkage toward league average).
// ms: [{home_id, away_id, hg, ag}] finished league matches. k: prior strength in goals.
function tmFit(ms, k = 4, it = 40) {
  const T = {};
  const t = id => T[id] ??= { id, n: 0, gf: 0, ga: 0, att: 1, def: 1 };
  let H = 0, A = 0, W = 0;
  // m.wt: weight of a match (last season's matches count less); m.old: not part of this season's games played
  for (const m of ms) { const q = m.wt ?? 1; H += q * m.hg; A += q * m.ag; W += q; const h = t(m.home_id), a = t(m.away_id); if (!m.old) { h.n++; a.n++; } h.gf += q * m.hg; h.ga += q * m.ag; a.gf += q * m.ag; a.ga += q * m.hg; }
  W = W || 1; H = Math.max(0.3, H / W); A = Math.max(0.3, A / W);
  const L = Object.values(T);
  for (let i = 0; i < it; i++) {
    for (const x of L) x.ea = x.ed = 0;
    for (const m of ms) { const h = T[m.home_id], a = T[m.away_id], q = m.wt ?? 1;
      h.ea += q * H * a.def; a.ea += q * A * h.def;   // expected goals scored if att=1
      h.ed += q * A * a.att; a.ed += q * H * h.att;   // expected goals conceded if def=1
    }
    for (const x of L) { x.att = (x.gf + k) / (x.ea + k); x.def = (x.ga + k) / (x.ed + k); }
    const ma = L.reduce((s, x) => s + x.att, 0) / L.length, md = L.reduce((s, x) => s + x.def, 0) / L.length;
    for (const x of L) { x.att /= ma; x.def /= md; }
  }
  return { H, A, T };
}
function tmPois(l, n = 10) { const p = []; let f = Math.exp(-l); for (let i = 0; i <= n; i++) { p.push(f); f *= l / (i + 1); } return p; }
// P(home win, draw, away win) and expected goals for a fixture
function tmProb(M, hid, aid) {
  const h = M.T[hid] || { att: 1, def: 1 }, a = M.T[aid] || { att: 1, def: 1 };
  const lh = M.H * h.att * a.def, la = M.A * a.att * h.def;
  const ph = tmPois(lh), pa = tmPois(la); let w = 0, d = 0, l = 0;
  for (let i = 0; i < ph.length; i++) for (let j = 0; j < pa.length; j++) { const p = ph[i] * pa[j]; if (i > j) w += p; else if (i === j) d += p; else l += p; }
  const s = w + d + l; return { w: w / s, d: d / s, l: l / s, lh, la };
}
// strength vs a league-average opponent, half home half away: expected points per game
function tmPpg(M, id) {
  const avg = '__avg__'; const T2 = { ...M.T, [avg]: { att: 1, def: 1 } }; const M2 = { ...M, T: T2 };
  const h = tmProb(M2, id, avg), a = tmProb(M2, avg, id);
  return ((3 * h.w + h.d) + (3 * a.l + a.d)) / 2;
}
// Backtest: walk forward by matchday. ms sorted by kickoff, each {kickoff, home_id, away_id, hg, ag}.
// Compares the model with two baselines: league base rates, and "higher in the table wins".
function tmBacktest(ms, opts = {}) {
  const k = opts.k ?? 4, minPlayed = opts.minPlayed ?? 40;
  const R = { model: { ll: 0, br: 0, hit: 0 }, base: { ll: 0, br: 0, hit: 0 }, table: { ll: 0, br: 0, hit: 0 }, n: 0 };
  const res = m => m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
  const add = (o, p, r) => { const q = Math.max(1e-6, p[r]); o.ll += -Math.log(q); o.br += p.reduce((s, x, i) => s + (x - (i === r ? 1 : 0)) ** 2, 0); const best = p.indexOf(Math.max(...p)); if (best === r) o.hit++; };
  // group into rounds of ~matchweeks: a new block whenever a gap of >= 2 days appears
  let i = 0;
  while (i < ms.length) {
    let j = i + 1; while (j < ms.length && (Date.parse(ms[j].kickoff) - Date.parse(ms[j - 1].kickoff)) < 2 * 864e5) j++;
    if (i >= minPlayed) {
      const past = ms.slice(0, i), M = tmFit(tmBlend(past, opts.w || 0).concat(opts.prior || []), k);
      // base rates
      const c = [0, 0, 0]; for (const m of past) c[res(m)]++; const bp = c.map(x => (x + 1) / (past.length + 3));
      // table: ppg per team; favourite = higher ppg; probabilities from past favourite outcomes
      const pp = {}; for (const m of past) { const r = res(m); for (const [id, pts] of [[m.home_id, [3, 1, 0][r]], [m.away_id, [0, 1, 3][r]]]) { const x = pp[id] ??= { p: 0, n: 0 }; x.p += pts; x.n++; } }
      const ppg = id => pp[id] ? pp[id].p / pp[id].n : 1.35;
      const fc = [0, 0, 0]; for (const m of past) { const hf = ppg(m.home_id) >= ppg(m.away_id); const r = res(m); fc[hf ? r : 2 - r]++; } // [fav win, draw, fav lose]
      const fp = fc.map(x => (x + 1) / (past.length + 3));
      for (const m of ms.slice(i, j)) {
        const r = res(m), p = tmProb(M, m.home_id, m.away_id);
        add(R.model, [p.w, p.d, p.l], r); add(R.base, bp, r);
        const hf = ppg(m.home_id) >= ppg(m.away_id); add(R.table, hf ? fp : [fp[2], fp[1], fp[0]], r);
        R.n++;
      }
    }
    i = j;
  }
  for (const key of ['model', 'base', 'table']) { const o = R[key]; o.ll = +(o.ll / R.n).toFixed(4); o.br = +(o.br / R.n).toFixed(4); o.hit = +(o.hit / R.n).toFixed(3); }
  return R;
}

// Team xG per finished match from ESPN team statistics (xG, set-play xG, xG on target). Newest first; old seasons follow once current is done.
const XG_KEYS = ['expectedGoals', 'expectedGoalsSetPlay', 'expectedGoalsOnTarget', 'totalShots', 'touchesInOppBox', 'penAreaEntries', 'touches', 'ppda', 'possWonAtt3rd', 'attemptsIbox'];
function xgStmt(env, id, h, a) {
  const num = v => Number.isFinite(+v) && v !== null && v !== '' ? +(+v).toFixed(3) : null;
  const hx = num(h.expectedGoals), ax = num(a.expectedGoals);
  // ESPN leaves old seasons at zero: no usable xG when both sides are 0 and there were shots
  const ok = hx != null && ax != null && (hx + ax > 0.05 || (+h.totalShots || 0) + (+a.totalShots || 0) === 0);
  const ni = v => Number.isFinite(+v) && v !== null && v !== '' ? Math.round(+v) : null;
  // box touches / entries only count when both sides have touches (old feeds answer zeros)
  const tk = ni(h.touches) > 0 && ni(a.touches) > 0;
  return env.DB.prepare('UPDATE matches SET ' + (ok ? 'hxg=?, axg=?, hxsp=?, axsp=?, hxot=?, axot=?, xgest=NULL, xv=CASE WHEN xgest=1 AND ext=1 THEN NULL ELSE xv END' : 'hxg=COALESCE(?, CASE WHEN xgest IN (1,3) THEN hxg END), axg=COALESCE(?, CASE WHEN xgest IN (1,3) THEN axg END), hxsp=COALESCE(?, CASE WHEN xgest IN (1,3) THEN hxsp END), axsp=COALESCE(?, CASE WHEN xgest IN (1,3) THEN axsp END), hxot=?, axot=?') + ', xgst=?, htib=?, atib=?, hpae=?, apae=?, htch=?, atch=?, hppda=?, appda=?, hpwa=?, apwa=?, hsib=?, asib=?, tv=? WHERE id=?')
    .bind(ok ? hx : null, ok ? ax : null, ok ? num(h.expectedGoalsSetPlay) : null, ok ? num(a.expectedGoalsSetPlay) : null, ok ? num(h.expectedGoalsOnTarget) : null, ok ? num(a.expectedGoalsOnTarget) : null, ok ? 1 : 2,
      tk ? ni(h.touchesInOppBox) : null, tk ? ni(a.touchesInOppBox) : null, tk ? ni(h.penAreaEntries) : null, tk ? ni(a.penAreaEntries) : null, tk ? ni(h.touches) : null, tk ? ni(a.touches) : null,
      tk ? num(h.ppda) : null, tk ? num(a.ppda) : null, tk ? ni(h.possWonAtt3rd) : null, tk ? ni(a.possWonAtt3rd) : null, tk ? ni(h.attemptsIbox) : null, tk ? ni(a.attemptsIbox) : null, tk ? 1 : 2, id);
}
async function tickTeamXg(env) {
  const q = (await env.DB.prepare('SELECT id, league, home_id, away_id, xgfail FROM matches WHERE xgst IS NULL AND completed=1 ORDER BY kickoff DESC LIMIT 2').all()).results || [];
  const stmts = [];
  for (const m of q) {
    try {
      const get = async tid => { const j = await espnCore(env, CORE + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/' + tid + '/statistics/0'); const o = {}; for (const c of j.splits?.categories || []) for (const x of c.stats || []) o[x.name] = x.value; return o; };
      const [h, a] = await Promise.all([get(m.home_id), get(m.away_id)]);
      stmts.push(xgStmt(env, m.id, h, a));
    } catch (e) {
      const f = (m.xgfail || 0) + (coreBlocked ? 0 : 1);
      stmts.push(env.DB.prepare('UPDATE matches SET xgfail=?, xgst=? WHERE id=?').bind(f, f >= 5 ? 3 : null, m.id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return q.length;
}
// fit data: goals, or goals blended with xG (w = xG weight) where the match has xG for both sides
const tmBlend = (ms, w) => !w ? ms : ms.map(m => m.hx == null ? m : { ...m, hg: (1 - w) * m.hg + w * m.hx, ag: (1 - w) * m.ag + w * m.ax });
// Chosen by walk-forward backtests on 2026/27 (342 matches) and checked out of sample on 2017/18 against 538 and closing odds:
// xG half, last season's matches at weight 0.4, shrinkage 3 goals. Log loss 0.952 vs 0.987 goals-only this season.
const TM_XW = 0.5, TM_PRIOR = 0.4;
// last season's league matches as a weak prior (promoted teams have none and start at league average)
async function tmPrior(env, league, season) {
  const k = 'tpr:' + league + ':' + season;
  let c = await kvGet(env, k, DAY);
  if (!c) {
    const r = await env.DB.prepare('SELECT home_id, away_id, home_score hg, away_score ag FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL').bind(league, season).all();
    c = (r.results || []).map(m => [m.home_id, m.away_id, +m.hg, +m.ag]);
    await kvSet(env, k, c);
  }
  return c.map(([home_id, away_id, hg, ag]) => ({ home_id, away_id, hg, ag, old: 1, wt: TM_PRIOR }));
}
// Everything the strength page and the "why the gap" breakdown share: matches, xG, prior, which model, the fit.
async function tmBase(env, league) {
  const season = curSeason();
  const r = await env.DB.prepare('SELECT id, kickoff, home_id, home_name, away_id, away_name, home_score hg, away_score ag, hxg, axg, hxsp, axsp, hxot, axot, xgest FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL ORDER BY kickoff').bind(league, season).all();
  const ms = (r.results || []).map(m => {
    const ok = m.hxg != null && m.axg != null;
    return { id: String(m.id), kickoff: m.kickoff, home_id: m.home_id, home_name: m.home_name, away_id: m.away_id, away_name: m.away_name, hg: +m.hg, ag: +m.ag,
      hx: ok ? +m.hxg : null, ax: ok ? +m.axg : null, hsp: ok ? m.hxsp : null, asp: ok ? m.axsp : null, hot: ok ? m.hxot : null, aot: ok ? m.axot : null, xe: ok && m.xgest === 1 ? 1 : 0 };
  });
  const prior = await tmPrior(env, league, season - 1);
  const xgN = ms.filter(m => m.hx != null).length, cov = ms.length ? xgN / ms.length : 0;
  const xgE = ms.filter(m => m.xe).length, xgK = xgN + (xgE ? 'e' + xgE : ''); // xgE: matches with our own estimate
  // backtests only change when a match finishes or new xG arrives
  let bt = null, btx = null;
  if (ms.length >= 60) {
    const bk = 'tbt:' + league + ':' + ms.length + ':' + xgK + ':' + prior.length, cb = await kvGet(env, bk, 7 * DAY);
    if (cb) ({ bt, btx } = cb);
    else {
      const o = { k: TM_K, minPlayed: Math.round(ms.length * 0.4), prior };
      bt = tmBacktest(ms, o);
      if (cov >= 0.8) btx = tmBacktest(ms, { ...o, w: TM_XW });
      await kvSet(env, bk, { bt, btx });
    }
  }
  const w = btx && btx.model.ll < bt.model.ll ? TM_XW : 0;
  const M = tmFit(tmBlend(ms, w).concat(prior), TM_K);
  // teams of this season only (the prior brings in relegated sides)
  const cur = new Set(); for (const m of ms) { cur.add(m.home_id); cur.add(m.away_id); }
  return { season, ms, prior, M, w, xgN, xgE, xgK, cov, bt, btx, cur };
}

// ---------- why points differ from the rating ----------
// Evidence people already use for "lucky or good": chance quality (xG, or shots on target when xG is missing),
// finishing and goalkeeping against the league norm, one-goal games, goals from the 85th minute on, penalties, red cards, own goals.
const LATE_MIN = 85;
function evMin(s) { const m = String(s || '').match(/(\d+)'?(?:\s*\+\s*(\d+))?/); return m ? { b: +m[1], x: m[2] ? +m[2] : 0 } : null; }
// ev: [{t, m, team, so}] from the stored match detail. Own goals are tagged with the team that benefits (checked on 548 matches).
function matchFacts(ev, hid, aid, hg, ag) {
  const f = { goals: [], pen: [0, 0], pm: [0, 0], og: [0, 0], red: [], ok: false };
  const side = t => t === hid ? 0 : t === aid ? 1 : -1;
  for (const e of ev || []) {
    if (e.so) continue;
    const t = String(e.t || '').toLowerCase(), s = side(e.team), mm = evMin(e.m);
    if (s < 0) continue;
    if (t.includes('red card')) { f.red.push([s, mm ? mm.b + mm.x / 100 : null]); continue; }
    if (t.startsWith('penalty') && !t.includes('scored')) { f.pm[s]++; continue; }
    const og = t.includes('own goal'), pen = t.startsWith('penalty');
    if (!(og || pen || t.startsWith('goal'))) continue;
    if (og) f.og[s]++; if (pen) f.pen[s]++;
    f.goals.push([s, mm ? mm.b : null, mm ? mm.x : 0]);
  }
  const n = [0, 0]; for (const g of f.goals) n[g[0]]++;
  f.ok = n[0] === hg && n[1] === ag && f.goals.every(g => g[1] != null);
  return f;
}
const ptsOf = (a, b) => a > b ? 3 : a === b ? 1 : 0;
function pwdl(lh, la) { const ph = tmPois(lh, 12), pa = tmPois(la, 12); let w = 0, d = 0, l = 0; for (let i = 0; i < ph.length; i++) for (let j = 0; j < pa.length; j++) { const p = ph[i] * pa[j]; if (i > j) w += p; else if (i === j) d += p; else l += p; } const s = w + d + l; return [w / s, d / s, l / s]; }
// ms: [{id, kickoff, home_id, away_id, hg, ag, hx, ax, ev, st}], M: fitted model, M0: same fit with almost no shrinkage
function luckCompute(ms, M, M0) {
  const num = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : null; };
  // league norms
  let G = 0, OG = 0, SOT = 0, nS = 0, X = 0, nX = 0, one = 0, sh = 0, SP = 0;
  const rows = ms.map(m => {
    const st = {}; for (const s of m.st || []) st[s.k] = s;
    const hs = num(st.totalShots?.h), as = num(st.totalShots?.a), hst = num(st.shotsOnTarget?.h), ast = num(st.shotsOnTarget?.a);
    const f = matchFacts(m.ev, m.home_id, m.away_id, m.hg, m.ag);
    if (hst != null && ast != null) { G += m.hg + m.ag - f.og[0] - f.og[1]; OG += f.og[0] + f.og[1]; SOT += hst + ast; sh += (hs || 0) + (as || 0); nS++; }
    if (m.hx != null) { X += m.hx + m.ax; nX++; SP += (m.hsp || 0) + (m.asp || 0); }
    if (Math.abs(m.hg - m.ag) <= 1) one++;
    return { m, hs, as, hst, ast, f };
  });
  const conv = SOT ? G / SOT : 0.3;
  const T = {}, tm = id => T[id] ??= { id, gp: 0, pts: 0, xpts: 0, xpts0: 0, xc: 0, xcN: 0, xs: 0, gf: 0, ga: 0, ogf: 0, oga: 0, sh: 0, sha: 0, sot: 0, sota: 0, nS: 0, gS: 0, gaS: 0, xgf: 0, xga: 0, nX: 0, gX: 0, gaX: 0, spf: 0, spa: 0, otf: 0, ota: 0, nOT: 0, gOT: 0, gaOT: 0, one: [0, 0, 0], late: 0, nL: 0, pen: [0, 0], pm: [0, 0], red: [0, 0] };
  const out = rows.map(({ m, hs, as, hst, ast, f }) => {
    const p = tmProb(M, m.home_id, m.away_id), p0 = tmProb(M0, m.home_id, m.away_id);
    // chance quality: xG if we have it, else shots on target x league conversion
    let cx = null, xs = null;
    if (m.hx != null) { cx = [m.hx, m.ax]; xs = 'xg'; } else if (hst != null && ast != null) { cx = [hst * conv, ast * conv]; xs = 'sot'; }
    const cp = cx ? pwdl(cx[0], cx[1]) : null;
    // score at the end of the 84th minute
    let late = null;
    if (f.ok) { const s = [0, 0]; for (const g of f.goals) if (g[1] < LATE_MIN) s[g[0]]++; late = s; }
    for (const [id, i] of [[m.home_id, 0], [m.away_id, 1]]) {
      const t = tm(id), gf = i ? m.ag : m.hg, ga = i ? m.hg : m.ag, o = 1 - i;
      const P = ptsOf(gf, ga), e = i ? 3 * p.l + p.d : 3 * p.w + p.d, e0 = i ? 3 * p0.l + p0.d : 3 * p0.w + p0.d;
      t.gp++; t.pts += P; t.xpts += e; t.xpts0 += e0; t.gf += gf; t.ga += ga; t.ogf += f.og[i]; t.oga += f.og[o];
      if (cp) { t.xc += i ? 3 * cp[2] + cp[1] : 3 * cp[0] + cp[1]; t.xcN++; if (xs === 'xg') t.xs++; }
      if (hst != null && ast != null) { t.sh += (i ? as : hs) || 0; t.sha += (i ? hs : as) || 0; t.sot += i ? ast : hst; t.sota += i ? hst : ast; t.nS++; t.gS += gf - f.og[i]; t.gaS += ga - f.og[o]; }
      if (m.hx != null) { t.xgf += i ? m.ax : m.hx; t.xga += i ? m.hx : m.ax; t.nX++; t.gX += gf - f.og[i]; t.gaX += ga - f.og[o]; t.spf += (i ? m.asp : m.hsp) || 0; t.spa += (i ? m.hsp : m.asp) || 0; }
      // xG on target: what the shots that hit the target were worth; goals above it = finishing past the keeper, below it on the other side = goalkeeping
      if (m.hot != null && m.aot != null) { t.otf += i ? m.aot : m.hot; t.ota += i ? m.hot : m.aot; t.nOT++; t.gOT += gf - f.og[i]; t.gaOT += ga - f.og[o]; }
      if (Math.abs(gf - ga) <= 1) t.one[gf > ga ? 0 : gf === ga ? 1 : 2]++;
      if (late) { t.late += P - ptsOf(late[i], late[o]); t.nL++; }
      t.pen[0] += f.pen[i]; t.pen[1] += f.pen[o]; t.pm[0] += f.pm[i]; t.pm[1] += f.pm[o];
      for (const r of f.red) t.red[r[0] === i ? 1 : 0]++;
    }
    const r3 = x => +x.toFixed(3), r2 = x => x == null ? null : +x.toFixed(2);
    return { id: m.id, d: m.kickoff, h: m.home_id, a: m.away_id, hg: m.hg, ag: m.ag, p: [r3(p.w), r3(p.d), r3(p.l)],
      s: [hs, as], sot: [hst, ast], cx: cx ? cx.map(r2) : null, xs, cp: cp ? cp.map(r3) : null,
      late, pen: f.pen, pm: f.pm, og: f.og, red: f.red };
  });
  const teams = Object.values(T).map(t => {
    const r1 = x => +x.toFixed(1), r3 = x => +x.toFixed(3);
    return { id: t.id, gp: t.gp, pts: t.pts, xpts: r1(t.xpts), diff: r1(t.pts - t.xpts), shrink: r1((t.pts - t.xpts) - (t.pts - t.xpts0)),
      xc: t.xcN ? r1(t.xc) : null, xcN: t.xcN, xs: t.xs, gf: t.gf, ga: t.ga, ogf: t.ogf, oga: t.oga,
      nS: t.nS, sh: t.sh, sha: t.sha, sot: t.sot, sota: t.sota,
      // finishing: own goals (not own goals) per shot on target; keeping: share of shots on target faced that did not go in
      conv: t.sot ? r3(t.gS / t.sot) : null, save: t.sota ? r3(1 - t.gaS / t.sota) : null,
      gAbove: t.nS ? r1(t.gS - t.sot * conv) : null, gSaved: t.nS ? r1(t.sota * conv - t.gaS) : null,
      nX: t.nX, xgf: r1(t.xgf), xga: r1(t.xga), gAboveX: t.nX ? r1(t.gX - t.xgf) : null, gSavedX: t.nX ? r1(t.xga - t.gaX) : null,
      spf: r1(t.spf), spa: r1(t.spa), nOT: t.nOT, otf: r1(t.otf), ota: r1(t.ota), shotQ: t.nOT ? r1(t.otf - t.xgf) : null, finOT: t.nOT ? r1(t.gOT - t.otf) : null, keepOT: t.nOT ? r1(t.ota - t.gaOT) : null,
      one: t.one, late: t.late, nL: t.nL, pen: t.pen, pm: t.pm, red: t.red };
  }).sort((a, b) => b.diff - a.diff);
  const n = ms.length || 1;
  return { n: ms.length, late: LATE_MIN, norms: { conv: +conv.toFixed(3), sotPg: nS ? +(SOT / nS / 2).toFixed(2) : null, shPg: nS ? +(sh / nS / 2).toFixed(2) : null, xgPg: nX ? +(X / nX / 2).toFixed(2) : null, spPg: nX ? +(SP / nX / 2).toFixed(2) : null, nX, nS, one: +(one / n).toFixed(3) }, teams, matches: out };
}
async function savePreds(env, league, now) {
  const r = await apiTeamRating(env, league);
  if (!r.fix || !r.fix.length) return;
  const soon = (await env.DB.prepare('SELECT id FROM matches WHERE league=? AND completed=0 AND kickoff>? AND kickoff<?').bind(league, iso(now), iso(now + 2 * DAY)).all()).results || [];
  const ids = new Set(soon.map(x => String(x.id)));
  const rows = r.fix.filter(f => ids.has(f[0])).map(f => '(' + [f[0], league, f[3], f[4], now].map(lit).join(',') + ')');
  if (rows.length) await env.DB.prepare('INSERT OR REPLACE INTO pred(match_id, league, pw, pd, t) VALUES ' + rows.join(',')).run();
}
// what the model would have said before each match, using only the matches played on earlier days
function tmWalk(ms, w, prior = [], minPast = prior.length ? 0 : 20) {
  const out = {}; let fit = null, upTo = -1;
  const day = m => String(m.kickoff).slice(0, 10);
  for (let i = 0; i < ms.length; i++) {
    let j = 0; while (j < ms.length && day(ms[j]) < day(ms[i])) j++;
    if (j < minPast) continue;
    if (j !== upTo) { fit = tmFit(tmBlend(ms.slice(0, j), w).concat(prior), TM_K); upTo = j; }
    const p = tmProb(fit, ms[i].home_id, ms[i].away_id); out[ms[i].id] = [+p.w.toFixed(3), +p.d.toFixed(3), +p.l.toFixed(3)];
  }
  return out;
}
async function apiTeamLuck(env, league) {
  const k = 'tl3:' + league;
  const c = await kvGet(env, k, HOUR);
  if (c) return c;
  const B = await tmBase(env, league);
  const r = await env.DB.prepare("SELECT id, json_extract(detail, '$.events') ev, json_extract(detail, '$.stats') st FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL").bind(league, B.season).all();
  const D = {}; for (const x of r.results || []) { try { D[x.id] = { ev: x.ev ? JSON.parse(x.ev) : [], st: x.st ? JSON.parse(x.st) : [] }; } catch (e) { /* skip */ } }
  const ms = B.ms.map(m => ({ ...m, ...(D[m.id] || { ev: [], st: [] }) }));
  // same data with no prior and almost no shrinkage: the difference is how much the model's caution moved each team
  const M0 = tmFit(tmBlend(B.ms, B.w), 0.5);
  const L = luckCompute(ms, B.M, M0);
  // honest pre-match view: walk-forward chances (no later results used), and the chances actually stored before kickoff where we have them
  const wk = 'twf:' + league + ':' + B.ms.length + ':' + B.xgK + ':' + B.w + ':' + B.prior.length;
  let WF = await kvGet(env, wk, 7 * DAY);
  if (!WF) { WF = tmWalk(B.ms, B.w, B.prior); await kvSet(env, wk, WF); }
  let PR = {};
  try { const pr = await env.DB.prepare('SELECT match_id, pw, pd FROM pred WHERE league=?').bind(league).all(); for (const x of pr.results || []) PR[x.match_id] = [x.pw, x.pd, +Math.max(0, 1 - x.pw - x.pd).toFixed(3)]; } catch (e) { /* optional */ }
  for (const m of L.matches) { m.wf = WF[m.id] || null; m.pre = PR[m.id] || null; }
  for (const t of L.teams) {
    let x = 0, p = 0, n = 0;
    for (const m of L.matches) { if (!m.wf || (m.h !== t.id && m.a !== t.id)) continue; const h = m.h === t.id, gf = h ? m.hg : m.ag, ga = h ? m.ag : m.hg; x += 3 * (h ? m.wf[0] : m.wf[2]) + m.wf[1]; p += ptsOf(gf, ga); n++; }
    t.wf = { n, pts: p, xpts: +x.toFixed(1), diff: +(p - x).toFixed(1) };
  }
  const names = {}; for (const m of B.ms) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  for (const t of L.teams) t.name = names[t.id];
  // what the page needs to replay the season from the model itself (how big a gap chance alone produces)
  const model = { H: +B.M.H.toFixed(4), A: +B.M.A.toFixed(4), k: TM_K, w: B.w, wp: TM_PRIOR, T: Object.fromEntries(Object.values(B.M.T).map(t => [t.id, [+t.att.toFixed(4), +t.def.toFixed(4)]])),
    // last season's matches, which every refit in the replay includes exactly like the real fit
    pm: B.prior.map(m => [m.home_id, m.away_id, m.hg, m.ag]) };
  const out = { league, season: B.season, w: B.w, xgE: B.xgE, ...L, model };
  await kvSet(env, k, out);
  return out;
}

async function predictionAuditLeague(env, league) {
  const currentSeason = curSeason();
  const key = 'pa4:' + currentSeason + ':' + league;
  const cached = await kvGet(env, key, 5 * MIN);
  if (cached) return cached;
  const { results = [] } = await env.DB.prepare(`
    SELECT m.id, m.season, m.kickoff, m.home_id, m.home_name, m.away_id, m.away_name,
           m.home_score hg, m.away_score ag, CASE WHEN m.hxg IS NOT NULL AND m.axg IS NOT NULL THEN m.hxg END hx,
           CASE WHEN m.hxg IS NOT NULL AND m.axg IS NOT NULL THEN m.axg END ax, p.pw, p.pd, p.t saved
    FROM matches m
    LEFT JOIN pred p ON p.match_id=m.id AND p.league=m.league
    WHERE m.league=? AND m.completed=1 AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
    ORDER BY m.kickoff, m.id
  `).bind(league).all();

  const first = await env.DB.prepare(`
    SELECT MIN(p.t) AS t FROM pred p JOIN matches m ON m.id=p.match_id AND m.league=p.league
    WHERE p.league=? AND p.t>0 AND p.t<ROUND((julianday(m.kickoff)-2440587.5)*86400000)
      AND p.pw BETWEEN 0 AND 1 AND p.pd BETWEEN 0 AND 1 AND p.pw+p.pd<=1.000000001
  `).bind(league).first();
  const cutoff = first?.t ?? Infinity;
  const history = results.filter(m => m.season === currentSeason && Date.parse(m.kickoff) < cutoff);
  let replay = {};
  if (history.length) {
    const prior = results.filter(m => m.season === currentSeason - 1 && m.kickoff < history[0].kickoff)
      .map(m => ({ home_id: m.home_id, away_id: m.away_id, hg: m.hg, ag: m.ag, old: 1, wt: TM_PRIOR }));
    const replayKey = 'paw2:' + currentSeason + ':' + league;
    // 回测参数用本赛季数据选定，命中率可能略偏高。
    const xgWeight = league === 'esp.1' ? 0 : TM_XW;
    const inputs = JSON.stringify([xgWeight, prior, history.map(m => [m.id, m.kickoff, m.home_id, m.away_id, m.hg, m.ag, m.hx, m.ax])]);
    const stored = await kvGet(env, replayKey);
    if (stored?.inputs === inputs) replay = stored.probs;
    else {
      replay = tmWalk(history, xgWeight, prior);
      await kvSet(env, replayKey, { inputs, probs: replay });
    }
  }

  const summary = { n: 0, model: 0, table: 0, modelBrierSum: 0, tableBrierSum: 0, baseBrierSum: 0 };
  const outcomes = [0, 0, 0]; // All earlier UTC matchdays in this league, including prior seasons.
  const matches = [];
  const standings = new Map();
  function seasonTable(season) {
    if (!standings.has(season)) standings.set(season, new Map());
    return standings.get(season);
  }
  const ppg = record => record ? record.pts / record.played : 1.35;
  for (let start = 0; start < results.length;) {
    const day = results[start].kickoff.slice(0, 10);
    const played = outcomes[0] + outcomes[1] + outcomes[2];
    const baseline = outcomes.map(count => played ? count / played : 1 / 3);
    let end = start;
    // Read the table before the UTC matchday, then apply the entire day's results.
    while (end < results.length && results[end].kickoff.startsWith(day)) {
      const m = results[end++];
      const live = Number.isFinite(m.saved) && m.saved > 0 && m.saved < Date.parse(m.kickoff)
        && Number.isFinite(m.pw) && Number.isFinite(m.pd) && m.pw >= 0 && m.pd >= 0 && m.pw + m.pd <= 1 + 1e-9;
      const forecast = live ? [m.pw, m.pd] : replay[m.id];
      if (!forecast) continue;
      const win = Math.round(1000 * forecast[0]), draw = Math.round(1000 * forecast[1]);
      const probs = [win, draw, 1000 - win - draw];
      const outcome = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
      const model = probs.indexOf(Math.max(...probs));
      const teams = seasonTable(m.season);
      const table = ppg(teams.get(m.home_id)) >= ppg(teams.get(m.away_id)) ? 0 : 2;
      summary.n++;
      summary.model += Number(model === outcome);
      summary.table += Number(table === outcome);
      for (let k = 0; k < 3; k++) {
        const actual = Number(k === outcome);
        summary.modelBrierSum += (probs[k] / 1000 - actual) ** 2;
        summary.baseBrierSum += (baseline[k] - actual) ** 2;
      }
      summary.tableBrierSum += table === outcome ? 0 : 2;
      matches.push([m.id, m.kickoff, m.home_id, m.away_id, m.home_name, m.away_name, m.hg, m.ag, probs, live ? 'live' : 'backtest']);
    }
    for (let i = start; i < end; i++) {
      const m = results[i];
      outcomes[m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2]++;
      const teams = seasonTable(m.season);
      for (const [id, pts] of [[m.home_id, ptsOf(m.hg, m.ag)], [m.away_id, ptsOf(m.ag, m.hg)]]) {
        if (!teams.has(id)) teams.set(id, { pts: 0, played: 0 });
        const record = teams.get(id);
        record.pts += pts;
        record.played++;
      }
    }
    start = end;
  }
  const out = { summary, matches };
  // Bound cached payloads as the archive grows. The response can still include the complete history.
  if (matches.length <= 2500) await kvSet(env, key, out);
  return out;
}

async function apiPredictionAudit(env, league) {
  const keys = LEAGUES.filter(l => !l[2]).map(l => l[0]);
  const data = await Promise.all(keys.map(key => predictionAuditLeague(env, key)));
  const leagues = Object.fromEntries(keys.map((key, i) => [key, data[i].summary]));
  return { leagues, matches: data[keys.indexOf(league)].matches };
}

function leaguePer(ms) {
  const draws = ms.filter(m => m.hg === m.ag).length;
  return ms.length ? (3 * ms.length - draws) / (2 * ms.length) : 1.35;
}

// Rank before rounding, exactly as on the strength table.
function scaleRatings(teams, per) {
  teams.sort((a, b) => b.ppg - a.ppg || b.pts - a.pts);
  const avg = teams.length ? teams.reduce((s, t) => s + t.ppg, 0) / teams.length : per;
  teams.forEach((t, i) => { t.ppg = +(t.ppg * per / avg).toFixed(2); t.rank = i + 1; });
}

function teamTrend(B, ids, names) {
  const { ms, prior, w, season } = B, per = leaguePer(ms);
  const pts = [], teams = {}, points = {};
  for (const id of ids) { teams[id] = { name: names[id], r: [] }; points[id] = 0; }
  function append(M, end) {
    const rows = ids.map(id => {
      const side = M.T[id] || { att: 1, def: 1 };
      return { id, pts: points[id], ppg: tmPpg(M, id), att: Math.round(100 * side.att), def: Math.round(100 / side.def) };
    });
    scaleRatings(rows, per);
    for (const t of rows) teams[t.id].r.push([t.ppg, t.att, t.def, t.rank]);
    pts.push({ d: end ? ms[end - 1].kickoff.slice(0, 10) : null, n: end });
  }
  append(ms.length ? tmFit(prior, TM_K) : B.M, 0);
  const blended = tmBlend(ms, w);
  for (let i = 0; i < ms.length;) {
    const m = ms[i++];
    points[m.home_id] += ptsOf(m.hg, m.ag);
    points[m.away_id] += ptsOf(m.ag, m.hg);
    if (i === ms.length) append(B.M, i);
    else if (Date.parse(ms[i].kickoff) - Date.parse(m.kickoff) >= 2 * DAY)
      append(tmFit(blended.slice(0, i).concat(prior), TM_K), i);
  }
  return { season, per: +per.toFixed(3), pts, teams };
}

async function apiTeamTrend(env, league) {
  const outer = 'tt1:' + league;
  const cached = await kvGet(env, outer, HOUR);
  if (cached) return cached;
  const B = await tmBase(env, league);
  const left = (await env.DB.prepare('SELECT home_id, home_name, away_id, away_name FROM matches WHERE league=? AND season=? AND completed=0').bind(league, B.season).all()).results || [];
  const names = {};
  for (const m of left.concat(B.ms)) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  const ids = Object.keys(names);
  const key = ['ttw1', league, B.season, B.ms.length, B.xgK, B.w, B.prior.length, ids.join(',')].join(':');
  let out = await kvGet(env, key, 7 * DAY);
  if (!out) {
    out = { league, ...teamTrend(B, ids, names) };
    await kvSet(env, key, out);
  }
  await kvSet(env, outer, out);
  return out;
}
async function apiTeamRating(env, league) {
  const k = 'tr7:' + league;
  const c = await kvGet(env, k, HOUR);
  if (c) return c;
  const { season, ms, M, w, xgN, xgE, cov, bt: bt0, btx, cur, prior } = await tmBase(env, league);
  const left = (await env.DB.prepare('SELECT id, kickoff, home_id, home_name, home_abbr, away_id, away_name, away_abbr FROM matches WHERE league=? AND season=? AND completed=0 ORDER BY kickoff').bind(league, season).all()).results || [];
  const names = {};
  for (const m of left) { names[m.home_id] ??= m.home_name; names[m.away_id] ??= m.away_name; }
  for (const m of ms) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  for (const m of left) { cur.add(m.home_id); cur.add(m.away_id); }
  const enough = ms.length >= 40, fixtures = [], abbr = {};
  const againstAvg = {};
  const byTeam = {};
  if (enough) {
    for (const id of cur) {
      const home = tmProb(M, id, '__avg__'), away = tmProb(M, '__avg__', id);
      againstAvg[id] = [3 * away.l + away.d, 3 * home.w + home.d];
      byTeam[id] = [];
    }
    for (const m of left) {
      const h = m.home_id, a = m.away_id, p = tmProb(M, h, a);
      abbr[h] = m.home_abbr || names[h]; abbr[a] = m.away_abbr || names[a];
      const home = againstAvg[h][1] - (3 * p.w + p.d), away = againstAvg[a][0] - (3 * p.l + p.d);
      const round = x => +x.toFixed(3);
      const row = [String(m.id), h, a, m.kickoff, round(p.w), round(p.d), round(p.l), home, away];
      fixtures.push(row);
      byTeam[h].push(row); byTeam[a].push(row);
    }
  }
  const teams = Object.values(M.T).filter(t => cur.has(t.id)).map(t => {
    let playedBase = 0, pts = 0, xpts = 0, gf = 0, ga = 0;
    for (const m of ms) {
      if (m.home_id !== t.id && m.away_id !== t.id) continue;
      const p = tmProb(M, m.home_id, m.away_id), h = m.home_id === t.id, res = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
      if (enough) playedBase += againstAvg[t.id][Number(h)];
      xpts += h ? 3 * p.w + p.d : 3 * p.l + p.d; pts += h ? [3, 1, 0][res] : [0, 1, 3][res];
      gf += h ? m.hg : m.ag; ga += h ? m.ag : m.hg; // real goals (the fit may use goals blended with xG)
    }
    // projection: points so far + expected points from each remaining fixture.
    // Every fixture hands out 3 - P(draw) <= 3 points in total, so the league total can never exceed what is available.
    let proj = pts, rem = 0;
    for (const m of left) {
      if (m.home_id !== t.id && m.away_id !== t.id) continue;
      const p = tmProb(M, m.home_id, m.away_id); proj += m.home_id === t.id ? 3 * p.w + p.d : 3 * p.l + p.d; rem++;
    }
    const schedule = enough ? byTeam[t.id] : [];
    const diff = row => row[row[1] === t.id ? 7 : 8];
    const sum = schedule.reduce((n, row) => n + diff(row), 0);
    const five = schedule.slice(0, 5);
    const next5 = five.map(([id,h,a,date,w,d,l]) => h === t.id ? [id,a,1,date,w,d,l] : [id,h,0,date,l,d,w]);
    return { sosLeft: rem && enough ? +(sum/rem).toFixed(2) : null,
      sosLeftTot: enough ? +sum.toFixed(1) : null,
      sosNext5: five.length ? +(five.reduce((n,row)=>n+diff(row),0)/five.length).toFixed(2) : null,
      sosPlayed: enough && t.n ? +((playedBase-xpts)/t.n).toFixed(2) : null,
      oppLeft: null, next5: enough ? next5 : null, id: t.id, name: names[t.id], gp: t.n, gf, ga, att: Math.round(100 * t.att), def: Math.round(100 / t.def), ppg: tmPpg(M, t.id), pts, xpts: +xpts.toFixed(1), diff: +(pts - xpts).toFixed(1), left: rem, proj: +proj.toFixed(1) };
  });
  const per = leaguePer(ms);
  scaleRatings(teams, per);
  const ratings = new Map(teams.map(t => [t.id,t.ppg]));
  for (const t of teams) {
    if (!enough || !t.left) continue;
    const opponents = byTeam[t.id].map(f => ratings.get(f[1] === t.id ? f[2] : f[1]));
    if (opponents.every(Number.isFinite)) t.oppLeft = +(opponents.reduce((a,b)=>a+b,0)/t.left).toFixed(2);
  }
  const bt = w ? btx : bt0;
  const projTotal = teams.reduce((s, t) => s + t.proj, 0), allGames = ms.length + left.length;
  const out = { league, season, sosFixtures: enough ? fixtures.map(row => [...row.slice(0, 7), +row[7].toFixed(3), +row[8].toFixed(3)]) : null, abbr, matches: ms.length, left: left.length, source: w ? 'blend' : 'goals', xgW: w, xgN, xgE, xgCov: +cov.toFixed(3), prior: prior.length, priorW: TM_PRIOR,
    // both models' backtests, so the page can show why this one is used
    bt2: bt0 ? { goals: { ll: bt0.model.ll, hit: bt0.model.hit }, blend: btx ? { ll: btx.model.ll, hit: btx.model.hit, w: TM_XW } : null } : null, home: +M.H.toFixed(2), away: +M.A.toFixed(2), perGame: +per.toFixed(3),
    totals: { pts: teams.reduce((s, t) => s + t.pts, 0), proj: Math.round(projTotal), max: 3 * allGames }, teams, backtest: bt,
    // remaining fixtures with model probabilities [id, home, away, P(home win), P(draw)]; the page runs the season simulation from these
    // (only once 40+ matches are in: before that the ratings are mostly noise)
    fix: fixtures.map(([id,h,a,date,w,d]) => [id,h,a,w,d]) };
  await kvSet(env, k, out);
  return out;
}
