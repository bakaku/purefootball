// ---------- owner's browser fill ----------
// ESPN's core API refuses requests from Cloudflare (403 for every header variant) but answers browsers.
// The owner's browser (key in localStorage 'fillk') fetches player and team stats and posts them here.

// ======================= v20 features =======================
// ---------- shots, closing odds and team-style numbers from the ESPN summary ----------
// shot flags: 1 goal, 2 header, 4 penalty, 8 set piece, 16 own goal, 32 on target, 64 blocked, 128 woodwork,
// 256 fast break, 512 through ball, 1024 cross, 2048 headed pass, 4096 very close range, 8192 direct free kick (these feed shotXg)
const SHOT_V = 1; // detail.sv: rows carry the bits from 256 up and the passer (index 7)
const SHOT_RE = /^(shot-|goal|penalty---(scored|saved|missed|hit-woodwork)|own-goal)/;
function parseShots(s, teams) {
  const names = {};
  for (const side of ['home', 'away']) if (teams[side]?.name) names[teams[side].name] = side === 'home' ? 0 : 1;
  for (const c of s.header?.competitions?.[0]?.competitors || []) { const nm = c.team?.displayName; if (nm && !(nm in names)) names[nm] = c.homeAway === 'away' ? 1 : 0; }
  const out = [];
  for (const c of s.commentary || []) {
    const p = c.play || {}, ty = p.type?.type || '';
    if (!SHOT_RE.test(ty) || (p.period?.number || 0) >= 5) continue; // period 5 = shoot-out
    let side = names[p.team?.displayName];
    if (side == null) continue;
    const text = String(c.text || p.text || '');
    let f = 0;
    if (/^goal|^penalty---scored|^own-goal/.test(ty)) f |= 1;
    if (/header/i.test(ty) || /\bheader\b/i.test(text)) f |= 2;
    if (/^penalty/.test(ty)) f |= 4;
    else if (/following a (corner|set piece situation|free kick|throw in)|from a (direct )?free kick|direct free kick|from a corner/i.test(text)) f |= 8; // not "bottom left corner"
    // ESPN tags an own goal with the team that benefits (checked on 70 matches: goals per side = score)
    if (ty === 'own-goal') f |= 16;
    if (ty === 'shot-on-target' || ty === 'penalty---saved') f |= 32;
    if (ty === 'shot-blocked') f |= 64;
    if (/hit-woodwork$/.test(ty)) f |= 128;
    if (/fast break/i.test(text)) f |= 256;
    if (/through ball/i.test(text)) f |= 512;
    if (/with a cross/i.test(text)) f |= 1024;
    if (/headed pass/i.test(text)) f |= 2048;
    if (/very close range/i.test(text)) f |= 4096;
    if (/direct free kick|from a free kick/i.test(text)) f |= 8192;
    const mm = evMin(c.time?.displayValue || p.clock?.displayValue);
    const x = Number.isFinite(p.fieldPositionX) ? +p.fieldPositionX : null, y = Number.isFinite(p.fieldPositionY) ? +p.fieldPositionY : null;
    const who = p.participants?.[0]?.athlete?.displayName || '';
    out.push([mm ? mm.b + mm.x : 0, side, x, y, f, who, p.period?.number || 0, p.participants?.[1]?.athlete?.displayName || '']);
  }
  out.sort((a, b) => a[6] - b[6] || a[0] - b[0]);
  // v21 keeps the period (index 6) so stoppage time of the first half stays in the first half
  return out;
}
// v21: fouls / fouls won / offsides per player with minute and period, for the first-half vs second-half split
function parseActs(s) {
  const out = [];
  for (const c of s.commentary || []) {
    const p = c.play || {}, per = p.period?.number || 0;
    if (per < 1 || per > 4) continue;
    const text = String(c.text || p.text || ''), mm = evMin(c.time?.displayValue || p.clock?.displayValue), min = mm ? mm.b + mm.x : 0;
    let r;
    if ((r = text.match(/^Foul by (.+?) \(/))) out.push([min, per, 1, r[1]]);
    else if ((r = text.match(/^(.+?) \([^)]*\) wins a free kick/))) out.push([min, per, 2, r[1]]);
    else if ((r = text.match(/\. (.+?) is caught offside/))) out.push([min, per, 3, r[1]]);
  }
  return out;
}
// American moneyline -> implied probability
function mlProb(v) {
  const n = parseFloat(String(v ?? '').replace('+', ''));
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
}
// bookmaker closing odds (ESPN pickcenter, first provider), margin removed proportionally
function parseOdds(s) {
  for (const pc of s.pickcenter || []) {
    const ml = pc.moneyline || {};
    let h = mlProb(ml.home?.close?.odds), d = mlProb(ml.draw?.close?.odds), a = mlProb(ml.away?.close?.odds);
    if (h == null || d == null || a == null) { h = mlProb(pc.homeTeamOdds?.moneyLine); d = mlProb(pc.drawOdds?.moneyLine); a = mlProb(pc.awayTeamOdds?.moneyLine); }
    if (h == null || d == null || a == null) continue;
    const t = h + d + a;
    if (!(t > 0.9 && t < 1.4)) continue;
    return [+(h / t).toFixed(4), +(d / t).toFixed(4), +(a / t).toFixed(4)];
  }
  return null;
}
const STY_KEYS = { possessionPct: 'poss', totalPasses: 'pas', accuratePasses: 'pasa', totalCrosses: 'crs', totalLongBalls: 'lb', totalTackles: 'tk', interceptions: 'itc', foulsCommitted: 'fc', totalShots: 'sh', shotsOnTarget: 'sot', wonCorners: 'cor' };
const inBox = (x, y) => x != null && y != null && x >= 84.3 && y >= 20.4 && y <= 79.6;
// compact per-side numbers for the team style profile (no need to parse the big detail JSON later)
function styleOf(stats, shots) {
  const o = { h: {}, a: {} };
  for (const st of stats || []) { const k = STY_KEYS[st.k]; if (!k) continue; const h = parseFloat(st.h), a = parseFloat(st.a); if (Number.isFinite(h)) o.h[k] = h; if (Number.isFinite(a)) o.a[k] = a; }
  for (const [side, key] of [[0, 'h'], [1, 'a']]) {
    const t = o[key]; let spg = 0, peng = 0, opg = 0, bx = 0, dist = 0, nd = 0;
    for (const s of shots) {
      if (s[1] !== side) continue;
      if (s[4] & 16) continue; // own goals are not this side's shots
      if (s[4] & 1) { if (s[4] & 4) peng++; else if (s[4] & 8) spg++; else opg++; }
      if (s[4] & 4) continue;
      if (inBox(s[2], s[3])) bx++;
      if (s[2] != null && s[3] != null) { dist += Math.hypot((100 - s[2]) * 1.05, (s[3] - 50) * 0.68); nd++; }
    }
    Object.assign(t, { spg, peng, opg, bx, ns: nd, dist: +dist.toFixed(1) });
  }
  return o;
}
// shot xG from position and commentary text: logistic, fitted on 1,058 matches (30,225 shots, Jul-Dec 2026) against ESPN's own xG.
// Fitted on the first 65% and checked on the later 370 matches: 0.94 correlation with ESPN per team and match, average miss 0.24 goals.
// When ESPN has the team xG only the shape matters: each side's shots are rescaled to ESPN's total.
const PEN_XG = 0.788;
function shotXg(x, y, f) {
  if (f & 4) return PEN_XG;
  if (x == null || y == null) { x = 88; y = 50; }
  const dx = Math.max(0.5, (100 - x) * 1.05), dy = (y - 50) * 0.68, d = Math.hypot(dx, dy);
  let a = Math.atan2(7.32 * dx, dx * dx + dy * dy - 13.4); if (a < 0) a += Math.PI;
  const head = f & 2 ? 1 : 0, set = f & 8 && !(f & 8192);
  const z = -6.7782 - 0.1864 * d + 3.6237 * a + 2.1913 * Math.log(d) + head * (2.3816 - 0.2535 * d - 1.3673 * a)
    + (f & 8192 && !head ? 0.9182 : 0) + (f & 256 ? 0.7231 : 0) + (f & 512 ? 1.1128 : 0) - (f & 1024 ? 0.233 : 0) - (f & 2048 ? 0.3327 : 0) - (f & 4096 ? 0.2841 : 0) - (set ? 0.4437 : 0);
  return 1 / (1 + Math.exp(-z));
}
function xgTimeline(m, d) {
  const shots = d?.shots;
  if (!Array.isArray(shots)) return null;
  const raw = shots.map(s => (s[4] & 16) ? 0 : shotXg(s[2], s[3], s[4]));
  const espn = [m.hxg, m.axg], scaled = [false, false];
  for (const side of [0, 1]) {
    const tgt = espn[side];
    if (tgt == null) continue;
    let pen = 0, open = 0;
    shots.forEach((s, i) => { if (s[1] !== side || (s[4] & 16)) return; if (s[4] & 4) pen += raw[i]; else open += raw[i]; });
    const want = Math.max(0, tgt - pen);
    if (open > 0) { const k = want / open; shots.forEach((s, i) => { if (s[1] === side && !(s[4] & 16) && !(s[4] & 4)) raw[i] *= k; }); scaled[side] = true; }
  }
  const pts = shots.map((s, i) => [s[0], s[1], +raw[i].toFixed(3), s[4], s[5], s[2], s[3]]);
  const tot = [0, 1].map(side => +pts.filter(p => p[1] === side).reduce((n, p) => n + p[2], 0).toFixed(2));
  // chance of each result if every shot is an independent coin flip with its xG (own goals added as they happened)
  const dist = side => { let pr = [1]; for (const p of pts) { if (p[1] !== side || (p[3] & 16)) continue; const q = Math.min(0.99, p[2]), nx = new Array(pr.length + 1).fill(0); pr.forEach((v, k) => { nx[k] += v * (1 - q); nx[k + 1] += v * q; }); pr = nx; } return pr; };
  const og = [0, 1].map(side => pts.filter(p => p[1] === side && (p[3] & 16)).length);
  const ph = dist(0), pa = dist(1); let w = 0, dr = 0, l = 0;
  ph.forEach((a, i) => pa.forEach((b, j) => { const g1 = i + og[0], g2 = j + og[1]; if (g1 > g2) w += a * b; else if (g1 === g2) dr += a * b; else l += a * b; }));
  return { pts, tot, espn, scaled, est: m.xgest === 1, wdl: [+w.toFixed(3), +dr.toFixed(3), +l.toFixed(3)] };
}
// re-read a finished match's summary for shots / odds / style (no pstats rewrite)
async function refreshDetail(env, m) {
  const s = await espn(ESPN + m.league + '/summary?event=' + m.id);
  const p = parseSummary(s);
  if (!p.final) { await env.DB.prepare('UPDATE matches SET dv=1 WHERE id=?').bind(m.id).run(); return null; }
  const o = p.odds || [null, null, null];
  await env.DB.prepare('UPDATE matches SET detail=?, dv=2, oh=?, od=?, oa=?, sty=? WHERE id=?').bind(JSON.stringify(p.detail), o[0], o[1], o[2], JSON.stringify(p.sty), m.id).run();
  return p;
}
async function tickRefresh(env, now) {
  // read this season's finished matches once more when the parser changes (v21: half-by-half events; v24: set-piece goal flag)
  if (!(await kvGet(env, 'dvreset:24'))) {
    await env.DB.prepare("UPDATE matches SET dv=NULL WHERE dv=2 AND detail_state='final' AND kickoff>=?").bind(seasonStart(curSeason(new Date(now)))).run();
    await kvSet(env, 'dvreset:24', { at: now });
  }
  const r = await env.DB.prepare("SELECT id, league FROM matches WHERE dv IS NULL AND detail_state='final' AND kickoff>=? ORDER BY kickoff DESC LIMIT 2").bind(seasonStart(curSeason(new Date(now)))).all();
  for (const m of r.results || []) { try { await refreshDetail(env, m); } catch (e) { await env.DB.prepare('UPDATE matches SET dv=0 WHERE id=?').bind(m.id).run(); } }
}

// ---------- per-match player rating (0-10 scale, 6.0 = neutral) ----------
// Weights hand-set, then scaled so 2026/27 starters average ~6.8 with sd ~0.7 in every position group.
// Every term of the rating, by theme, before scaling. matchRating() adds them up; the verdict page uses the same terms to say why.
function ratingParts(r, grp) {
  const n = v => +v || 0, mins = n(r.mins);
  if (mins < 10) return null;
  const f = Math.min(1, mins / 90), home = r.team_id === r.home_id;
  const gf = home ? r.home_score : r.away_score, ga = home ? r.away_score : r.home_score;
  if (gf == null || ga == null) return null;
  const off = Math.max(0, n(r.shots) - n(r.sot)), hasx = r.hasx ?? (r.xg != null), back = grp === 'GK' || grp === 'DEF';
  const p = {
    result: (gf > ga ? 0.3 : gf < ga ? -0.3 : 0) * f,
    goals: n(r.goals) * (grp === 'FWD' ? 0.9 : grp === 'MID' ? 1.0 : 1.1), assists: n(r.assists) * 0.65,
    og: -0.8 * n(r.og), cards: -0.3 * n(r.yc) - 1.5 * n(r.rc),
    shots: 0, create: 0, dribble: 0, pass: 0, defend: 0, duels: 0, lost: 0, keep: 0,
    base: (grp === 'GK' ? 0.3 : 0) + (grp === 'FWD' ? 0.15 : 0),
    back: back ? (ga === 0 && mins >= 60 ? (grp === 'GK' ? 0.5 : 0.4) : -0.15 * ga * f) : 0,
  };
  if (hasx) {
    p.shots = 0.7 * n(r.xg) + 0.08 * n(r.sot) - 0.03 * off;
    p.create = 0.7 * n(r.xa) + 0.12 * n(r.kp) + 0.15 * n(r.bcc);
    p.dribble = 0.15 * n(r.drb) - 0.04 * (n(r.drt) - n(r.drb)) + 0.03 * n(r.prog);
    p.pass = 0.015 * n(r.ft3) + 0.006 * n(r.pasa) - 0.03 * (n(r.pas) - n(r.pasa));
    p.defend = 0.15 * n(r.tkw) + 0.05 * (n(r.tk) - n(r.tkw)) + 0.15 * n(r.itc) + 0.03 * n(r.rec) + (back ? 0.06 : 0.04) * n(r.clr) + 0.2 * n(r.blk);
    p.duels = 0.04 * n(r.dw) - 0.04 * n(r.dl) + 0.05 * n(r.aw) - 0.03 * n(r.al);
    p.lost = -0.06 * n(r.tov);
    if (grp === 'GK') p.keep = 0.6 * n(r.gp);
  } else p.shots = 0.15 * n(r.sot) - 0.03 * off;
  if (grp === 'GK') p.keep += 0.18 * n(r.saves);
  return p;
}
function ratingScale(sum) {
  let s = 6 + 0.7 * sum;
  if (s > 8.5) s = 8.5 + (s - 8.5) * 0.6;
  return Math.round(clamp(s, 3, 10) * 10) / 10;
}
function matchRating(r, grp) {
  const p = ratingParts(r, grp);
  return p && ratingScale(Object.values(p).reduce((a, b) => a + b, 0));
}
const PX_SEL = 'x.player_id IS NOT NULL AND COALESCE(x.xe,0)<2 hasx, x.xe, ' + PXM.map(k => 'x.' + k).join(', ');
// most-played position per player (subs have no position in the match feed)
async function usualPos(env, ids) {
  const out = {};
  if (!ids.length) return out;
  const r = await env.DB.prepare('SELECT player_id, pos, SUM(mins) m FROM pstats WHERE player_id IN (' + ids.map(lit).join(',') + ') AND pos IS NOT NULL GROUP BY player_id, pos').all();
  const best = {};
  for (const x of r.results || []) if (!best[x.player_id] || x.m > best[x.player_id]) { best[x.player_id] = x.m; out[x.player_id] = x.pos; }
  return out;
}
async function matchRatings(env, m) {
  if (!m.completed || m.home_score == null) return null;
  const rows = (await env.DB.prepare('SELECT p.player_id, p.team_id, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.yc, p.rc, p.saves, p.conc, p.og, ' + PX_SEL + ' FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.match_id=?').bind(m.id).all()).results || [];
  if (!rows.length) return null;
  const need = rows.filter(r => !r.pos).map(r => r.player_id), up = await usualPos(env, need);
  const out = {}; let motm = null, hasx = 0;
  for (const r of rows) {
    const grp = posGroup(r.pos || up[r.player_id]);
    const v = matchRating({ ...r, home_id: m.home_id, home_score: m.home_score, away_score: m.away_score }, grp);
    if (v == null) continue;
    out[r.player_id] = v; if (r.hasx) hasx++;
    // same tie-break as the verdict: goals and assists, then minutes
    const o = motm && rows.find(x => x.player_id === motm), ga = x => (+x.goals || 0) + (+x.assists || 0);
    if (!o || v > out[motm] || (v === out[motm] && (ga(r) - ga(o) || r.mins - o.mins || (r.player_id < motm ? 1 : -1)) > 0)) motm = r.player_id;
  }
  return { r: out, motm, full: hasx > 0 };
}

// ---------- similar players: distance between percentile profiles in the same position group ----------
async function simPool(env) {
  const cs = curSeason(), k = 'sim1:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const D = await pctDists(env);
  const [b, x] = await Promise.all([
    env.DB.prepare("SELECT player_id, pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc, MAX(kickoff||'|'||team_id||'|'||league||'|'||COALESCE(tname,'')||'|'||COALESCE(name,'')) lt FROM pstats WHERE kickoff>=? AND mins>0 GROUP BY player_id, pos").bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT player_id, ' + PXM.map(kk => 'SUM(CASE WHEN ' + kk + ' IS NOT NULL THEN mins ELSE 0 END) m_' + kk + ', SUM(' + kk + ') ' + kk).join(', ') + ' FROM px WHERE season=? AND mins>0 GROUP BY player_id').bind(cs).all(),
  ]);
  const P = {};
  const g0 = () => { const t = { mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {}, pm: {}, lt: '' }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = P[r.player_id] ??= g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; if (r.pos) t.pm[r.pos] = (t.pm[r.pos] || 0) + (r.mins || 0); if ((r.lt || '') > t.lt) t.lt = r.lt; }
  for (const r of x.results || []) { const t = P[r.player_id]; if (!t) continue; for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const list = [];
  for (const [id, t] of Object.entries(P)) {
    const pos = Object.keys(t.pm).sort((p, q) => t.pm[q] - t.pm[p] || (p < q ? -1 : 1))[0]; if (!pos || t.mins < PCT_MIN) continue;
    const grp = posGroup(pos), Dg = D[grp]; if (!Dg) continue;
    const v = RADAR[grp].map(key => { const val = pctVal(t, key), arr = Dg[key]; return val == null || !arr || arr.length < 10 ? null : Math.round(100 * pctOf(arr, +val.toFixed(4), PCT_EXTRA[key]?.low)); });
    const [, team, league, tname, ...nm] = t.lt.split('|');
    list.push([id, nm.join('|'), team, tname, league, grp, t.mins, v, pos]);
  }
  const out = { season: cs, list };
  await kvSet(env, k, out);
  return out;
}
async function apiSimilar(env, id, u) {
  const scope = ['all', 'league', 'other', 'top5'].includes(u.searchParams.get('scope')) ? u.searchParams.get('scope') : 'all';
  const pool = await simPool(env), me = pool.list.find(p => p[0] === id);
  const labels = k => { const m = MET[k] || PCT_EXTRA[k]; return { k, zh: m.zh, en: m.en }; };
  if (!me) return json({ id, scope, error: 'pool', min: PCT_MIN }, 200, 300);
  const keys = RADAR[me[5]], have = keys.map((_, i) => me[7][i] != null);
  const need = Math.max(3, have.filter(Boolean).length - 2);
  const out = [];
  for (const p of pool.list) {
    if (p[0] === id || p[5] !== me[5]) continue;
    if (scope === 'league' && p[4] !== me[4]) continue;
    if (scope === 'other' && p[2] === me[2]) continue;
    if (scope === 'top5' && !OLD_LEAGUES.includes(p[4])) continue;
    let sq = 0, n = 0, worst = null;
    keys.forEach((_, i) => { const a = me[7][i], b2 = p[7][i]; if (a == null || b2 == null) return; const dd = b2 - a; sq += dd * dd; n++; if (!worst || Math.abs(dd) > Math.abs(worst[1])) worst = [keys[i], dd]; });
    if (n < need) continue;
    const dist = Math.sqrt(sq / n);
    out.push({ id: p[0], name: p[1], team: p[2], tname: p[3], league: p[4], mins: p[6], v: p[7], sim: Math.round(100 - dist), dist, n, worst });
  }
  out.sort((a, b) => a.dist - b.dist || b.mins - a.mins || (a.id < b.id ? -1 : 1));
  return json({ id, scope, grp: me[5], me: { id, name: me[1], team: me[2], tname: me[3], league: me[4], mins: me[6], v: me[7] }, keys: keys.map(labels), pool: pool.list.filter(p => p[5] === me[5]).length, list: out.slice(0, 5).map(x => ({ ...x, dist: +x.dist.toFixed(2) })) }, 200, 300);
}

// ---------- prediction record: model vs bookmaker closing odds ----------
async function apiRecord(env) {
  const cs = curSeason(), ck = 'rec1:' + cs;
  const c = await kvGet(env, ck, 10 * MIN);
  if (c) return c;
  const keys = LEAGUES.filter(l => !l[2]).map(l => l[0]);
  const data = await Promise.all(keys.map(key => predictionAuditLeague(env, key)));
  const odds = {};
  for (const r of (await env.DB.prepare('SELECT id, oh, od, oa FROM matches WHERE season=? AND completed=1 AND oh IS NOT NULL').bind(cs).all()).results || []) odds[String(r.id)] = [r.oh, r.od, r.oa];
  const cov = await env.DB.prepare("SELECT COUNT(*) n, SUM(CASE WHEN dv IS NOT NULL THEN 1 ELSE 0 END) done FROM matches WHERE season=? AND detail_state='final' AND league NOT LIKE 'uefa.%'").bind(cs).first();
  const matches = [];
  keys.forEach((key, i) => {
    for (const m of data[i].matches) {
      if (Date.parse(m[1]) < Date.parse(seasonStart(cs))) continue;
      matches.push([m[0], m[1], key, m[4], m[5], m[6], m[7], m[8], odds[String(m[0])] || null, m[9] === 'live' ? 1 : 0, m[2], m[3]]);
    }
  });
  matches.sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : (a[0] < b[0] ? -1 : 1));
  const out = { season: cs, matches, refreshed: { n: cov?.n || 0, done: cov?.done || 0 } };
  await kvSet(env, ck, out);
  return out;
}

// ---------- team style profile ----------
async function apiStyle(env, league) {
  const cs = curSeason(), ck = 'sty1:' + league;
  const c = await kvGet(env, ck, HOUR);
  if (c) return c;
  const rows = (await env.DB.prepare('SELECT id, home_id, away_id, home_name, away_name, home_score hg, away_score ag, hxg, axg, xgest, sty FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL').bind(league, cs).all()).results || [];
  const T = {};
  const t0 = (id, name) => T[id] ??= { id, name, n: 0, ns: 0, poss: 0, pas: 0, pasa: 0, opas: 0, crs: 0, lb: 0, def: 0, sh: 0, osh: 0, sot: 0, gf: 0, ga: 0, nx: 0, nxe: 0, xg: 0, xga: 0, xsh: 0, xosh: 0, spg: 0, peng: 0, opg: 0, bx: 0, shn: 0, dist: 0, nd: 0, cor: 0 };
  for (const m of rows) {
    const H = t0(m.home_id, m.home_name), A = t0(m.away_id, m.away_name);
    H.n++; A.n++; H.gf += m.hg; H.ga += m.ag; A.gf += m.ag; A.ga += m.hg;
    let s = null; try { s = m.sty ? JSON.parse(m.sty) : null; } catch (e) { s = null; }
    if (!s || !s.h || s.h.poss == null || s.a.poss == null) continue;
    for (const [me, op, a, b, xg, xga] of [[H, A, s.h, s.a, m.hxg, m.axg], [A, H, s.a, s.h, m.axg, m.hxg]]) {
      me.ns++; me.poss += a.poss; me.pas += a.pas || 0; me.pasa += a.pasa || 0; me.opas += b.pas || 0; me.crs += a.crs || 0; me.lb += a.lb || 0;
      me.def += (a.tk || 0) + (a.itc || 0) + (a.fc || 0); me.sh += a.sh || 0; me.osh += b.sh || 0; me.sot += a.sot || 0; me.cor += a.cor || 0;
      me.spg += a.spg || 0; me.peng += a.peng || 0; me.opg += a.opg || 0; me.bx += a.bx || 0; me.shn += (a.sh || 0); me.dist += a.dist || 0; me.nd += a.ns || 0;
      if (xg != null && xga != null) { me.nx++; if (m.xgest === 1) me.nxe++; me.xg += xg; me.xga += xga; me.xsh += a.sh || 0; me.xosh += b.sh || 0; }
    }
  }
  const r2 = (v, d = 2) => v == null || !Number.isFinite(v) ? null : +v.toFixed(d);
  const teams = Object.values(T).map(t => {
    const goals = t.spg + t.peng + t.opg;
    return {
      id: t.id, name: t.name, n: t.n, ns: t.ns, nx: t.nx, nxe: t.nxe,
      poss: t.ns ? r2(t.poss / t.ns, 1) : null,
      pacc: t.pas ? r2(100 * t.pasa / t.pas, 1) : null,
      pas: t.ns ? r2(t.pas / t.ns, 0) : null,
      ppda: t.def ? r2(t.opas / t.def, 1) : null,
      sh: t.ns ? r2(t.sh / t.ns, 1) : null,
      osh: t.ns ? r2(t.osh / t.ns, 1) : null,
      xgsh: t.xsh ? r2(t.xg / t.xsh, 3) : null,
      xgash: t.xosh ? r2(t.xga / t.xosh, 3) : null,
      xg: t.nx ? r2(t.xg / t.nx) : null, xga: t.nx ? r2(t.xga / t.nx) : null,
      crs: t.ns ? r2(t.crs / t.ns, 1) : null,
      lbp: t.pas ? r2(100 * t.lb / t.pas, 1) : null,
      box: t.nd ? r2(100 * t.bx / Math.max(1, t.nd), 1) : null,
      dist: t.nd ? r2(t.dist / t.nd, 1) : null,
      spg: t.spg, peng: t.peng, opg: t.opg, goals,
      spShare: goals ? r2(100 * (t.spg + t.peng) / goals, 1) : null,
    };
  }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const out = { league, season: cs, matches: rows.length, covered: rows.filter(m => m.sty).length, teams };
  await kvSet(env, ck, out);
  return out;
}

// ---------- UEFA league-phase simulation inputs ----------
const UEFA_KEYS = ['uefa.champions', 'uefa.europa', 'uefa.europa.conf'];
async function apiCupSim(env, league) {
  const cs = curSeason(), ck = 'cs2:' + league;
  const c = await kvGet(env, ck, 30 * MIN);
  if (c) return c;
  // strength from every UEFA match of this season (all three cups) plus last season's at weight 0.4
  const all = (await env.DB.prepare("SELECT id, league, season, stage, kickoff, completed, home_id, home_name, away_id, away_name, home_score hg, away_score ag, home_so, away_so, leg, hxg, axg, xgest FROM matches WHERE league LIKE 'uefa.%' AND season>=? ORDER BY kickoff").bind(cs - 1).all()).results || [];
  const fitMs = [];
  for (const m of all) {
    if (!m.completed || m.hg == null || m.ag == null) continue;
    const xgOk = m.hxg != null && m.axg != null;
    const hg = xgOk ? (1 - TM_XW) * m.hg + TM_XW * m.hxg : m.hg, ag = xgOk ? (1 - TM_XW) * m.ag + TM_XW * m.axg : m.ag;
    fitMs.push(m.season === cs ? { home_id: m.home_id, away_id: m.away_id, hg, ag } : { home_id: m.home_id, away_id: m.away_id, hg, ag, old: 1, wt: TM_PRIOR });
  }
  const M = tmFit(fitMs, TM_K);
  const phase = all.filter(m => m.league === league && m.season === cs && m.stage === 'league-phase');
  const T = {};
  const t0 = (id, name) => T[id] ??= { id, name, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, agf: 0, aw: 0, pts: 0 };
  const left = [];
  for (const m of phase) {
    const h = t0(m.home_id, m.home_name), a = t0(m.away_id, m.away_name);
    if (m.completed && m.hg != null && m.ag != null) {
      h.p++; a.p++; h.gf += m.hg; h.ga += m.ag; a.gf += m.ag; a.ga += m.hg; a.agf += m.ag;
      if (m.hg > m.ag) { h.w++; a.l++; h.pts += 3; } else if (m.hg < m.ag) { a.w++; h.l++; a.pts += 3; a.aw++; } else { h.d++; a.d++; h.pts++; a.pts++; }
    } else {
      const p = tmProb(M, m.home_id, m.away_id);
      left.push([String(m.id), m.home_id, m.away_id, +p.lh.toFixed(3), +p.la.toFixed(3), m.kickoff]);
    }
  }
  const str = {};
  for (const id of Object.keys(T)) { const x = M.T[id]; str[id] = [x ? +x.att.toFixed(3) : 1, x ? +x.def.toFixed(3) : 1, x ? x.n : 0]; }
  // knockout fixtures between known teams (ESPN lists later rounds with placeholder sides): [stage, leg, home, away, done, hg, ag, home pens, away pens]
  const kom = all.filter(m => m.league === league && m.season === cs && KO.includes(m.stage));
  const ko = kom.length;
  const km = kom.filter(m => T[m.home_id] && T[m.away_id]).map(m => { const d = m.completed && m.hg != null && m.ag != null; return [m.stage, m.leg || null, m.home_id, m.away_id, d ? 1 : 0, d ? m.hg : null, d ? m.ag : null, d ? m.home_so : null, d ? m.away_so : null, String(m.id), m.kickoff]; });
  const out = { league, season: cs, H: +M.H.toFixed(3), A: +M.A.toFixed(3), teams: Object.values(T), left, str, played: phase.length - left.length, total: phase.length, ko, km, fitN: fitMs.length, xgE: all.filter(m => m.completed && m.hxg != null && m.xgest === 1).length };
  await kvSet(env, ck, out);
  return out;
}

