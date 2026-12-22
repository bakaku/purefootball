// ---------- past seasons + detailed player stats + player rating ----------
// Past seasons are kept lean: one row per player per match in pold (WITHOUT ROWID, no extra index), top-5 leagues only.
// Detailed per-player stats (tackles, passes, xG ...) come from ESPN's core API, one request per player per match,
// stored in px (WITHOUT ROWID). Only seasons from last season on have them; older seasons return zeros.
const OLD_SEASONS = 2;
const OLD_LEAGUES = ['eng.1', 'esp.1', 'ger.1', 'ita.1', 'fra.1'];
const CORE = 'https://sports.core.api.espn.com/v2/sports/soccer/leagues/';
const seasonStart = s => iso(Date.UTC(s, 6, 1));
const PXMAP = { expectedGoals: 'xg', expectedAssists: 'xa', shotAssists: 'kp', bigChanceCreated: 'bcc', totalPasses: 'pas', accuratePasses: 'pasa', successfulFinalThirdPasses: 'ft3', totalTackles: 'tk', effectiveTackles: 'tkw', interceptions: 'itc', ballRecovery: 'rec', totalClearance: 'clr', outfielderBlock: 'blk', duelsWon: 'dw', duelsLost: 'dl', aerialsWon: 'aw', aerialsLost: 'al', touches: 'tch', wonContest: 'drb', totalContest: 'drt', turnover: 'tov', progressiveCarries: 'prog', goalsPrevented: 'gp', touchesInOppBox: 'tib', penAreaEntries: 'pae', finalThirdEntries: 'f3e', bigChanceMissed: 'bcm', possWonAtt3rd: 'pwa', possWonMid3rd: 'pwm', possWonDef3rd: 'pwd' };
const PXM = Object.values(PXMAP);
const PXCOLS = ['player_id', 'match_id', 'season', 'team_id', 'kickoff', 'pos', 'mins', ...PXM];
async function seedOld(env) {
  const cs = curSeason();
  for (let s = cs - OLD_SEASONS; s < cs; s++) {
    const key = 'seedold:' + s;
    if (await kvGet(env, key)) continue;
    const vals = [];
    for (const lg of OLD_LEAGUES) for (const ym of seasonMonths(s)) vals.push('(' + lit('month:' + lg + ':' + ym) + ',' + (1000 + vals.length) + ')');
    await env.DB.prepare('INSERT OR IGNORE INTO jobs(k,due) VALUES ' + vals.join(',')).run();
    await kvSet(env, key, { at: Date.now() });
  }
}
// fetch every player's detailed stats for one match; returns { stmt, state } (state 1 = stored, 2 = no data, null = retry)
async function extRows(env, m, detail) {
  const list = extList(detail);
  if (!list.length) return { state: 2 };
  let err = null;
  const one = async ([tid, p]) => {
    try {
      const j = await espnCore(env, CORE + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/' + tid + '/roster/' + p.id + '/statistics/0');
      const o = {};
      for (const c of j.splits?.categories || []) for (const x of c.stats || []) if (PXMAP[x.name] && x.value != null) o[PXMAP[x.name]] = Number(x.value);
      return [tid, p, o];
    } catch (e) { err ??= String(e && e.message || e).slice(0, 200); return null; }
  };
  // one request first: if the core API refuses us, the header check runs once instead of 30 times in parallel
  const res = [await one(list[0])];
  if (coreBlocked) return { state: null, blocked: true, ok: 0, total: list.length, err };
  res.push(...await Promise.all(list.slice(1).map(one)));
  // second chance for the ones that failed, while the tick's core budget lasts
  const failed = res.map((r, k) => r ? -1 : k).filter(k => k >= 0);
  for (const k of failed) { if (coreBlocked || coreN >= CORE_MAX) break; res[k] = await one(list[k]); }
  return { ...extBuild(env, m, list, res, detail), err, blocked: coreBlocked };
}
function extList(detail) {
  const list = [];
  for (const t of Object.values(detail?.teams || {})) for (const p of t.players || []) if (p.st || p.si) list.push([t.id, p]);
  return list;
}
// res[i] = [tid, p, o] or null for list[i]; o holds our px keys
function extBuild(env, m, list, res, detail) {
  const ok = res.filter(Boolean);
  if (ok.length < list.length * 0.6) return { state: null, ok: ok.length, total: list.length };
  // seasons without the detailed feed answer with all zeros
  if (!ok.some(([, , o]) => (o.pas || 0) > 0 || (o.tch || 0) > 0 || (o.tk || 0) > 0)) return { state: 2, ok: ok.length, total: list.length };
  const xe = estimatePx(detail, ok) ? 1 : null;
  const rows = ok.map(([tid, p, o]) => '(' + [p.id, m.id, m.season, tid, m.kickoff, p.pos === 'SUB' ? null : (p.pos || null), p.s?.mins || 0, ...PXM.map(k => o[k] ?? null), xe].map(lit).join(',') + ')');
  return { state: 1, ok: ok.length, total: list.length, stmt: env.DB.prepare('INSERT OR REPLACE INTO px(' + PXCOLS.join(',') + ',xe) VALUES ' + rows.join(',')) };
}
async function fetchOld(env, m) {
  const now = Date.now();
  let s;
  try { s = await espn(ESPN + m.league + '/summary?event=' + m.id); }
  catch (e) {
    const fails = (m.detail_fails || 0) + 1;
    await env.DB.prepare('UPDATE matches SET detail_try=?, detail_fails=?' + (fails >= 4 ? ", detail_state='gave_up'" : '') + ' WHERE id=?').bind(now, fails, m.id).run();
    return 'summary';
  }
  const p = parseSummary(s);
  // detailed stats only exist from last season on
  let ext = { state: 2 };
  if (p.final && m.season >= curSeason(new Date(now)) - 1) ext = await extRows(env, m, p.detail);
  const stmts = [env.DB.prepare('UPDATE matches SET detail=?, detail_state=?, detail_try=?, detail_fails=0, ext=?, ext_try=? WHERE id=?').bind(JSON.stringify(p.detail), p.final ? 'final' : 'gave_up', now, ext.state, now, m.id)];
  const rows = [];
  for (const t of Object.values(p.detail.teams)) for (const pl of t.players) {
    if (!pl.st && !pl.si) continue;
    const S = pl.s;
    rows.push('(' + [pl.id, m.id, m.season, m.league, t.id, m.kickoff, pl.pos === 'SUB' ? null : pl.pos, pl.st, S.mins, S.goals || 0, S.assists || 0, S.shots || 0, S.sot || 0, S.saves || 0, S.conc || 0].map(lit).join(',') + ')');
  }
  if (p.final && rows.length) stmts.push(env.DB.prepare('INSERT OR REPLACE INTO pold(player_id,match_id,season,league,team_id,kickoff,pos,starter,mins,goals,assists,shots,sot,saves,conc) VALUES ' + rows.join(',')));
  if (ext.stmt) stmts.push(ext.stmt);
  await env.DB.batch(stmts);
  return ext.state === 1 ? 'ext' : 'summary';
}
// one old match per tick when it needs detailed stats (~30 requests), up to 3 when it only needs the summary
async function tickOld(env, now) {
  const cs = curSeason(new Date(now)), curStart = seasonStart(cs);
  // the month imports land on the day of the first seed: start the per-match backfill the next UTC day to spread the writes
  const sd = await kvGet(env, 'seedold:' + (cs - 1));
  const startOk = sd && iso(sd.at).slice(0, 10) < iso(now).slice(0, 10);
  let did = false;
  if (startOk) {
    const ms = (await env.DB.prepare(`SELECT id, league, kickoff, season, detail_fails FROM matches WHERE (detail_state IS NULL OR detail_state='lineup') AND kickoff<? AND kickoff>=?
      AND completed=1 AND COALESCE(detail_try,0)<? ORDER BY kickoff DESC LIMIT 3`).bind(curStart, seasonStart(cs - OLD_SEASONS), now - 30 * MIN).all()).results || [];
    for (const m of ms) { did = true; if ((await fetchOld(env, m)) === 'ext' || m.season >= cs - 1) break; }
  }
  if (new Date(now).getUTCMinutes() === 17) {
    const lo = seasonStart(cs - OLD_SEASONS);
    const a = await env.DB.prepare("SELECT COUNT(*) n, SUM(CASE WHEN completed=1 AND (detail_state IS NULL OR detail_state='lineup') THEN 1 ELSE 0 END) left FROM matches WHERE kickoff>=? AND kickoff<?").bind(lo, curStart).first();
    const keys = [];
    for (let s = cs - OLD_SEASONS; s < cs; s++) for (const lg of OLD_LEAGUES) for (const ym of seasonMonths(s)) keys.push(lit('month:' + lg + ':' + ym));
    const j = await env.DB.prepare('SELECT COUNT(*) n FROM jobs WHERE k IN (' + keys.join(',') + ')').first();
    const x = await env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE ext IS NULL AND detail_state='final' AND kickoff>=?").bind(curStart).first();
    await kvSet(env, 'old:prog', { total: a.n || 0, left: a.left || 0, monthsLeft: j.n || 0, extLeft: x.n || 0, at: now });
  }
  return did;
}
// detailed stats for this season's finished matches (newest first)
async function tickExt(env, now) {
  const cs = curSeason(new Date(now));
  // the first deploy ran this next to other fetches and ran out of subrequests: every match gave up. Retry them once.
  if (!(await kvGet(env, 'extreset:2'))) {
    await env.DB.prepare("UPDATE matches SET ext=NULL, ext_fail=0, ext_try=NULL WHERE (ext=3 OR ext_fail>0) AND kickoff>=?").bind(seasonStart(cs - 1)).run();
    await kvSet(env, 'extreset:2', { at: now });
  }
  // this season first (newest first), then last season's matches whose detailed stats failed during the old backfill
  const m = await env.DB.prepare(`SELECT id, league, kickoff, season, detail, ext_fail FROM matches WHERE ext IS NULL AND detail_state='final' AND kickoff>=?
    AND COALESCE(ext_try,0)<? ORDER BY kickoff DESC LIMIT 1`).bind(seasonStart(cs - 1), now - 20 * MIN).first();
  if (!m) return false;
  let ext;
  try { ext = await extRows(env, m, m.detail ? JSON.parse(m.detail) : null); } catch (e) { ext = { state: null, err: String(e && e.message || e).slice(0, 200) }; }
  try { await kvSet(env, 'ext:last', { at: now, id: m.id, state: ext.state ?? null, ok: ext.ok ?? null, total: ext.total ?? null, blocked: !!coreBlocked, err: ext.err || null }); } catch (e) { }
  // a blocked core API is not this match's fault: try again later without counting it
  const fails = ext.state == null ? (m.ext_fail || 0) + (coreBlocked ? 0 : 1) : 0;
  const state = ext.state ?? (fails >= 5 ? 3 : null);
  const stmts = [env.DB.prepare('UPDATE matches SET ext=?, ext_try=?, ext_fail=?, xv=? WHERE id=?').bind(state, now, fails, state === 1 ? 1 : null, m.id)];
  if (ext.stmt) stmts.push(ext.stmt);
  await env.DB.batch(stmts);
  return true;
}
async function getSquad(env, league, team) {
  const k = 'squad:' + team;
  let squad = await kvGet(env, k, DAY);
  if (squad) return squad;
  try {
    const j = await espn(ESPN + league + '/teams/' + team + '/roster');
    squad = { players: (j.athletes || []).map(a => ({ id: String(a.id), name: a.displayName, no: a.jersey || '', age: a.age || null, nat: a.citizenship || '', pos: a.position?.abbreviation || '', posName: a.position?.displayName || '', inj: (a.injuries || []).length ? 1 : 0 })) };
    await kvSet(env, k, squad);
  } catch (e) { squad = await kvGet(env, k); }
  return squad;
}
function posGroup(pos) {
  const p = String(pos || '').toUpperCase();
  if (/^G/.test(p)) return 'GK';
  if (/^(CD|CB|LB|RB|LWB|RWB|SW|D)(\b|-|$)/.test(p)) return 'DEF';
  if (/M/.test(p)) return 'MID';
  return 'FWD';
}
const PEAK = { FWD: [24, 29], MID: [25, 30], DEF: [26, 31], GK: [27, 33] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const p90 = (x, mins) => mins > 0 ? x * 90 / mins : 0;
// metric catalogue: base = from pstats/pold (goals etc.), px = detailed feed; sum of several keys allowed
const MET = {
  g: { zh: '进球', en: 'Goals', base: ['g'] }, a: { zh: '助攻', en: 'Assists', base: ['a'] }, ga: { zh: '进球+助攻', en: 'Goals + assists', base: ['g', 'a'] },
  sh: { zh: '射门', en: 'Shots', base: ['sh'] }, sot: { zh: '射正', en: 'Shots on target', base: ['sot'] },
  xg: { zh: '预期进球 xG', en: 'Expected goals (xG)', px: ['xg'] }, xa: { zh: '预期助攻 xA', en: 'Expected assists (xA)', px: ['xa'] },
  kp: { zh: '创造射门机会', en: 'Chances created', px: ['kp'] }, pasa: { zh: '成功传球', en: 'Accurate passes', px: ['pasa'] },
  ft3: { zh: '进攻三区成功传球', en: 'Final-third passes', px: ['ft3'] }, prog: { zh: '带球推进', en: 'Progressive carries', px: ['prog'] },
  drb: { zh: '过人成功', en: 'Dribbles won', px: ['drb'] }, tch: { zh: '触球', en: 'Touches', px: ['tch'] },
  tkint: { zh: '抢断+拦截', en: 'Tackles + interceptions', px: ['tk', 'itc'] }, rec: { zh: '夺回球权', en: 'Ball recoveries', px: ['rec'] },
  clr: { zh: '解围', en: 'Clearances', px: ['clr'] }, blk: { zh: '封堵射门', en: 'Blocks', px: ['blk'] },
  dw: { zh: '对抗成功', en: 'Duels won', px: ['dw'] }, aw: { zh: '争顶成功', en: 'Aerials won', px: ['aw'] },
};
// per-position weights (per-90 value relative to the average regular player in the same position)
const WEIGHTS = {
  FWD: { g: .2, xg: .2, sot: .1, a: .1, xa: .1, kp: .1, drb: .1, tch: .1 },
  MID: { ga: .1, xa: .15, kp: .15, pasa: .15, ft3: .1, prog: .1, tkint: .15, rec: .1 },
  DEF: { tkint: .25, clr: .15, rec: .1, dw: .15, aw: .1, pasa: .15, blk: .1 },
};
const TABLE = {
  FWD: ['g', 'xg', 'sh', 'sot', 'xa', 'kp', 'drb', 'tch'],
  MID: ['ga', 'xa', 'kp', 'pasa', 'ft3', 'prog', 'tkint', 'rec'],
  DEF: ['tkint', 'clr', 'rec', 'dw', 'aw', 'blk', 'pasa'],
  GK: [],
};
function agg(rows) {
  const t = { n: 0, st: 0, mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, pts: 0, gf: 0, ga: 0, tn: 0, xm: {}, x: {} };
  for (const k of PXM) { t.x[k] = 0; t.xm[k] = 0; }
  for (const r of rows) {
    t.n++; t.st += r.starter ? 1 : 0; t.mins += r.mins || 0; t.g += r.goals || 0; t.a += r.assists || 0; t.sh += r.shots || 0; t.sot += r.sot || 0; t.sv += r.saves || 0; t.cc += r.conc || 0;
    if (r.home_score != null) { const home = r.team_id === r.home_id; const f = home ? r.home_score : r.away_score, g = home ? r.away_score : r.home_score; t.gf += f; t.ga += g; t.pts += f > g ? 3 : f === g ? 1 : 0; t.tn++; }
    if (r.px) for (const k of PXM) if (r.px[k] != null) { t.x[k] += r.px[k]; t.xm[k] += r.mins || 0; }
  }
  return t;
}
// per-90 value of a catalogue metric; null when there is no data behind it
function m90(t, key) {
  const d = MET[key];
  if (d.base) return t.mins >= 1 ? p90(d.base.reduce((s, k) => s + t[k], 0), t.mins) : null;
  const mins = Math.min(...d.px.map(k => t.xm[k]));
  return mins >= 1 ? p90(d.px.reduce((s, k) => s + t.x[k], 0), mins) : null;
}
function mMins(t, key) { const d = MET[key]; return d.base ? t.mins : Math.min(...d.px.map(k => t.xm[k])); }
const pacc = t => t.xm.pas > 0 && t.x.pas > 0 ? t.x.pasa / t.x.pas : null;
const svPct = t => (t.sv + t.cc) > 0 ? t.sv / (t.sv + t.cc) : null;
// ratio of recent vs usual, shrunk toward 1 with 2 matches' worth of the usual rate so tiny samples don't swing it
function shrunk(rv, rmins, uv) {
  if (rv == null || uv == null) return null;
  if (!(uv > 0)) return rv > 0 ? 1.5 : 1;
  const n = rmins / 90;
  return ((rv * n + uv * 2) / (n + 2)) / uv;
}
// average per-90 for regular players of each position group this season (cached 12h)
async function norms(env) {
  const cs = curSeason(), k = 'pxnorm:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const [b, x] = await Promise.all([
    env.DB.prepare('SELECT pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc FROM pstats WHERE kickoff>=? AND mins>0 AND pos IS NOT NULL GROUP BY pos').bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT pos, ' + PXM.map(k => 'SUM(CASE WHEN ' + k + ' IS NOT NULL THEN mins ELSE 0 END) m_' + k + ', SUM(' + k + ') ' + k).join(', ') + ' FROM px WHERE season=? AND mins>0 AND pos IS NOT NULL GROUP BY pos').bind(cs).all(),
  ]);
  const G = {};
  const g0 = () => { const t = { n: 0, st: 0, mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {} }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = G[posGroup(r.pos)] = G[posGroup(r.pos)] || g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; }
  for (const r of x.results || []) { const t = G[posGroup(r.pos)] = G[posGroup(r.pos)] || g0(); for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const out = {};
  for (const [grp, t] of Object.entries(G)) {
    const o = {};
    for (const key of Object.keys(MET)) { const v = mMins(t, key) >= 900 ? m90(t, key) : null; if (v != null) o[key] = v; }
    o.pacc = pacc(t); o.svp = svPct(t); o.gp90 = t.xm.gp > 0 ? p90(t.x.gp, t.xm.gp) : 0;
    out[grp] = o;
  }
  await kvSet(env, k, out);
  return out;
}
const L2 = x => Math.log2(clamp(x, 0.25, 4));
// ----- percentiles vs every regular player in the same position group this season (cached 12h) -----
const PCT_MIN = 450;
const RADAR = {
  FWD: ['g', 'xg', 'sh', 'sot', 'xa', 'kp', 'drb', 'tch'],
  MID: ['ga', 'xa', 'kp', 'pasa', 'ft3', 'prog', 'tkint', 'rec'],
  DEF: ['tkint', 'clr', 'rec', 'dw', 'aw', 'blk', 'pasa', 'pacc'],
  GK: ['svp', 'sv', 'gp', 'cc'],
};
const PCT_EXTRA = { pacc: { zh: '传球成功率', en: 'Pass accuracy', pct: 1 }, svp: { zh: '扑救率', en: 'Save %', pct: 1 }, sv: { zh: '扑救', en: 'Saves' }, gp: { zh: '扑出的预期进球', en: 'Goals prevented' }, cc: { zh: '失球（越少越好）', en: 'Goals conceded (fewer is better)', low: 1 } };
// value of a radar metric for an aggregate; null when the sample is too small to compare
function pctVal(t, key) {
  if (key === 'pacc') return t.xm.pas >= PCT_MIN ? pacc(t) : null;
  if (key === 'svp') return t.mins >= PCT_MIN && (t.sv + t.cc) >= 10 ? svPct(t) : null;
  if (key === 'sv') return t.mins >= PCT_MIN ? p90(t.sv, t.mins) : null;
  if (key === 'cc') return t.mins >= PCT_MIN ? p90(t.cc, t.mins) : null;
  if (key === 'gp') return t.xm.gp >= PCT_MIN ? p90(t.x.gp, t.xm.gp) : null;
  return mMins(t, key) >= PCT_MIN ? m90(t, key) : null;
}
async function pctDists(env) {
  const cs = curSeason(), k = 'pxdist:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const [b, x] = await Promise.all([
    env.DB.prepare('SELECT player_id, pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc FROM pstats WHERE kickoff>=? AND mins>0 GROUP BY player_id, pos').bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT player_id, ' + PXM.map(kk => 'SUM(CASE WHEN ' + kk + ' IS NOT NULL THEN mins ELSE 0 END) m_' + kk + ', SUM(' + kk + ') ' + kk).join(', ') + ' FROM px WHERE season=? AND mins>0 GROUP BY player_id').bind(cs).all(),
  ]);
  const P = {};
  const g0 = () => { const t = { mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {}, pm: {} }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = P[r.player_id] ??= g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; if (r.pos) t.pm[r.pos] = (t.pm[r.pos] || 0) + (r.mins || 0); }
  for (const r of x.results || []) { const t = P[r.player_id]; if (!t) continue; for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const out = {};
  for (const t of Object.values(P)) {
    const pos = Object.keys(t.pm).sort((p, q) => t.pm[q] - t.pm[p] || (p < q ? -1 : 1))[0]; if (!pos || t.mins < PCT_MIN) continue;
    const grp = posGroup(pos), o = out[grp] ??= { n: 0 }; o.n++;
    for (const key of RADAR[grp]) { const v = pctVal(t, key); if (v != null) (o[key] ??= []).push(+v.toFixed(4)); }
  }
  for (const o of Object.values(out)) for (const [key, a] of Object.entries(o)) if (Array.isArray(a)) a.sort((p, q) => p - q);
  await kvSet(env, k, out);
  return out;
}
// share of the pool below v (ties count half); flipped when fewer is better
function pctOf(arr, v, low) {
  let lo = 0, eq = 0; for (const x of arr) { if (x < v - 1e-9) lo++; else if (Math.abs(x - v) <= 1e-9) eq++; }
  const p = (lo + eq / 2) / arr.length; return low ? 1 - p : p;
}
async function apiRating(env, id) {
  const ck = 'rt2:' + id;
  const cached = await kvGet(env, ck, 30 * MIN);
  if (cached) return json(cached, 200, 300);
  const cs = curSeason(), curStart = seasonStart(cs);
  const [curR, oldR, oldP, pxR, prog, N] = await Promise.all([
    env.DB.prepare(`SELECT p.match_id, p.team_id, p.tname, p.league, p.kickoff, p.name, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.saves, p.conc,
      m.home_id, m.away_id, m.home_score, m.away_score FROM pstats p JOIN matches m ON m.id=p.match_id WHERE p.player_id=? AND p.kickoff>=? ORDER BY p.kickoff`).bind(id, curStart).all(),
    env.DB.prepare('SELECT match_id, season, league, team_id, pos, starter, mins, goals, assists, shots, sot, saves, conc FROM pold WHERE player_id=?').bind(id).all(),
    env.DB.prepare('SELECT p.match_id, m.season, p.league, p.team_id, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.saves, p.conc FROM pstats p JOIN matches m ON m.id=p.match_id WHERE p.player_id=? AND p.kickoff<?').bind(id, curStart).all(),
    env.DB.prepare('SELECT match_id, ' + PXM.join(', ') + ' FROM px WHERE player_id=?').bind(id).all(),
    kvGet(env, 'old:prog'),
    norms(env),
  ]);
  const D = await pctDists(env);
  const PX = {};
  for (const r of pxR.results || []) PX[r.match_id] = r;
  const cur = (curR.results || []).filter(r => r.mins > 0);
  if (!cur.length) return json({ error: 'no data' }, 404);
  for (const r of cur) r.px = PX[r.match_id] || null;
  const last = cur[cur.length - 1];
  const team = last.team_id;
  const posCount = {};
  for (const r of cur) if (r.pos) posCount[r.pos] = (posCount[r.pos] || 0) + (r.mins || 0);
  const pos = Object.keys(posCount).sort((a, b) => posCount[b] - posCount[a] || (a < b ? -1 : 1))[0] || last.pos || '';
  const grp = posGroup(pos);
  const norm = N[grp] || {};
  // past seasons: pold plus any old matches someone opened (stored in pstats)
  const seen = new Set();
  const past = [];
  for (const r of [...(oldR.results || []), ...(oldP.results || [])]) { if (seen.has(r.match_id) || !(r.mins > 0)) continue; seen.add(r.match_id); r.px = PX[r.match_id] || null; past.push(r); }

  const all = agg(cur);
  const detailedMins = all.xm.tk || 0;
  const detailed = detailedMins >= 270;
  const recentRows = cur.slice(-5), restRows = cur.slice(0, -5);
  const recent = agg(recentRows), rest = agg(restRows);
  // usual level = earlier this season (or the whole season when that is too short)
  const usual = rest.mins >= 450 ? rest : all;
  const teamBase = rest.tn >= 3 ? rest : all;
  const ppg = t => t.tn ? t.pts / t.tn : null;
  const gaPer = t => t.tn ? t.ga / t.tn : null;

  // ----- form: weighted change of each metric vs his usual level -----
  const changes = [];
  let mix = 0, wsum = 0;
  const W = WEIGHTS[grp] || {};
  for (const [key, w] of Object.entries(W)) {
    const rv = m90(recent, key), uv = m90(usual, key);
    if (rv == null || uv == null || mMins(recent, key) < 90) continue;
    const r = shrunk(rv, mMins(recent, key), uv);
    mix += w * L2(r); wsum += w;
    changes.push({ k: key, zh: MET[key].zh, en: MET[key].en, recent: rv, usual: uv, ratio: rv / Math.max(uv, 1e-6) });
  }
  // the team's results count a little for everyone, and more for defenders and keepers
  const rPpg = ppg(teamBase) ? ((recent.pts + ppg(teamBase) * 2) / (recent.tn + 2)) / Math.max(0.3, ppg(teamBase)) : 1;
  const rGa = gaPer(teamBase) != null ? (gaPer(teamBase) + 0.3) / (((recent.ga + gaPer(teamBase) * 2) / (recent.tn + 2)) + 0.3) : 1;
  if (grp === 'GK') {
    const us = svPct(usual), rs = svPct(recent);
    const rSv = us && rs != null ? ((recent.sv + us * 6) / (recent.sv + recent.cc + 6)) / us : 1;
    const gpR = recent.xm.gp > 0 ? p90(recent.x.gp, recent.xm.gp) : null, gpU = usual.xm.gp > 0 ? p90(usual.x.gp, usual.xm.gp) : null;
    mix = 0.45 * L2(rSv) + (gpR != null && gpU != null ? 0.35 * clamp(gpR - gpU, -1, 1) : 0) + 0.2 * L2(rGa); wsum = 1;
  } else if (grp === 'DEF') { mix += 0.25 * L2(rGa) + 0.1 * L2(rPpg); wsum += 0.35; }
  else { mix += 0.1 * L2(rPpg); wsum += 0.1; }
  const enough = cur.length >= 4 && wsum > 0;
  const formScore = enough ? Math.round(clamp(50 + 35 * mix / wsum, 5, 99)) : null;

  // ----- level: this season per 90 vs the average regular player in his position -----
  const strengths = [], weak = [];
  let q = 0, qw = 0;
  for (const [key, w] of Object.entries(W)) {
    const v = m90(all, key), nv = norm[key];
    if (v == null || !(nv > 0) || mMins(all, key) < 270) continue;
    const r = v / nv;
    q += w * L2(Math.min(r, 3)); qw += w;
    const item = { k: key, zh: MET[key].zh, en: MET[key].en, v, norm: nv, ratio: r };
    if (r >= 1.3) strengths.push(item); else if (r <= 0.7) weak.push(item);
  }
  const pa = pacc(all);
  if (pa != null && norm.pacc && grp !== 'FWD') { const d = pa - norm.pacc; q += 0.1 * clamp(d * 10, -1, 1); qw += 0.1; if (d >= 0.04) strengths.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', v: pa, norm: norm.pacc, pct: 1 }); if (d <= -0.06) weak.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', v: pa, norm: norm.pacc, pct: 1 }); }
  let levelScore = qw > 0 ? Math.round(clamp(50 + 45 * q / qw, 5, 99)) : null;
  if (grp === 'GK') {
    const sp = svPct(all), gp90 = all.xm.gp > 0 ? p90(all.x.gp, all.xm.gp) : null;
    levelScore = sp == null ? null : Math.round(clamp(50 + 150 * (sp - (norm.svp || 0.68)) + (gp90 != null ? 60 * (gp90 - (norm.gp90 || 0)) : 0), 5, 99));
  }
  strengths.sort((a, b) => (b.ratio || 1) - (a.ratio || 1)); weak.sort((a, b) => (a.ratio || 1) - (b.ratio || 1));

  // ----- team context this season -----
  const tm = (await env.DB.prepare('SELECT id, kickoff, home_id, away_id, home_score, away_score FROM matches WHERE (home_id=? OR away_id=?) AND completed=1 AND kickoff>=? ORDER BY kickoff').bind(team, team, curStart).all()).results || [];
  const res = m => { const home = m.home_id === team; const f = home ? m.home_score : m.away_score, g = home ? m.away_score : m.home_score; return { f, g, pts: f > g ? 3 : f === g ? 1 : 0 }; };
  const tAgg = list => { const t = { n: 0, pts: 0, gf: 0, ga: 0 }; for (const m of list) { if (m.home_score == null) continue; const r = res(m); t.n++; t.pts += r.pts; t.gf += r.f; t.ga += r.g; } return t; };
  const teamAll = tAgg(tm), teamRecent = tAgg(tm.slice(-5));
  const started = new Set(cur.filter(r => r.starter).map(r => r.match_id));
  const withT = tAgg(tm.filter(m => started.has(m.id))), withoutT = tAgg(tm.filter(m => !started.has(m.id)));

  // ----- fit: coach trust, his part in the team's play, team with vs without him -----
  const minsShare = teamAll.n ? clamp(all.mins / (teamAll.n * 90), 0, 1) : 0;
  const sTrust = clamp(minsShare / 0.85, 0, 1);
  let invShare = null, sRole;
  if (grp === 'FWD' || grp === 'MID') { invShare = all.gf > 0 ? Math.min(1, (all.g + all.a) / all.gf) : 0; sRole = clamp(invShare / (grp === 'FWD' ? 0.4 : 0.22) * 0.75, 0, 1); }
  else { const gpg = all.tn ? all.ga / all.tn : 1.4; sRole = clamp(1 - (gpg - 0.6) / 1.4, 0, 1); }
  let sWW = null;
  if (withoutT.n >= 3 && withT.n >= 3) sWW = clamp(0.5 + (withT.pts / withT.n - withoutT.pts / withoutT.n) / 1.5, 0, 1);
  const fitScore = Math.round(100 * (sWW == null ? (0.5 * sTrust + 0.5 * sRole) : (0.35 * sTrust + 0.35 * sRole + 0.3 * sWW)));

  // ----- career: per season, age, peak window -----
  const bySeason = {};
  for (const r of past) (bySeason[r.season] = bySeason[r.season] || []).push(r);
  bySeason[cs] = cur;
  const seasons = Object.keys(bySeason).map(Number).sort((a, b) => b - a).map(s => {
    const t = agg(bySeason[s]);
    return { s, n: t.n, st: t.st, mins: t.mins, g: t.g, a: t.a, sh: t.sh, sot: t.sot, sv: t.sv, cc: t.cc, tkint: m90(t, 'tkint'), pasa: m90(t, 'pasa'), xg: m90(t, 'xg'), _t: t };
  });
  const key = x => grp === 'GK' ? svPct(x._t) : grp === 'DEF' ? (x.tkint != null && x._t.xm.tk >= 900 ? x.tkint + (m90(x._t, 'clr') || 0) : null) : p90(x.g + x.a, x.mins);
  const prevGood = seasons.filter(x => x.s < cs && x.mins >= 900 && key(x) != null);
  const best = prevGood.length ? Math.max(...prevGood.map(key)) : null;
  const curKey = key(seasons.find(x => x.s === cs));
  const trend = best && curKey != null ? curKey / Math.max(best, 1e-6) : null;
  for (const x of seasons) delete x._t;
  const league = cur.slice().reverse().find(r => OLD_LEAGUES.includes(r.league))?.league || last.league;
  let age = null;
  try { const sq = await getSquad(env, league, team); age = sq?.players?.find(p => p.id === String(id))?.age || null; } catch (e) { }
  const win = PEAK[grp];
  const phase = age == null ? null : age < win[0] ? 'rising' : age <= win[1] ? 'peak' : 'late';
  const oldDone = prog && prog.monthsLeft === 0 && prog.left === 0;
  let career;
  if (trend == null) career = oldDone || prevGood.length ? 'nohist' : 'pending';
  else if (trend >= 0.9 && phase !== 'late') career = phase === 'rising' && trend >= 1.05 ? 'rising' : 'peak';
  else if (trend >= 0.9) career = 'holding';
  else if (phase === 'late') career = 'declining';
  else career = 'below';

  // ----- why: the main cause of a dip -----
  const teamDown = teamAll.n >= 6 && teamRecent.n >= 3 && (teamRecent.pts / teamRecent.n) < (teamAll.pts / teamAll.n) * 0.75;
  let cause = null;
  const finishing = { xgR: null, gMinusXg: null };
  if (recent.xm.xg >= 90 && usual.xm.xg >= 90) { finishing.xgR = m90(recent, 'xg') / Math.max(m90(usual, 'xg'), 1e-6); finishing.gMinusXg = recent.g - recent.x.xg; finishing.xg = recent.x.xg; }
  if (formScore != null && formScore < 45) {
    if (grp === 'FWD' || grp === 'MID') {
      if (finishing.xgR != null) cause = finishing.xgR >= 0.85 && finishing.gMinusXg <= -0.8 ? 'finishing' : finishing.xgR < 0.85 ? 'chances' : 'involvement';
      else { const rSh = shrunk(m90(recent, 'sh'), recent.mins, m90(usual, 'sh')) || 1; cause = rSh >= 0.85 ? 'finishing' : 'chances'; }
    } else cause = 'team';
  }
  let verdict;
  if (formScore == null) verdict = 'insufficient';
  else if (formScore >= 65) verdict = 'hot';
  else if (formScore >= 45) verdict = 'normal';
  else if (career === 'declining') verdict = 'decline';
  else verdict = 'dip';
  changes.sort((a, b) => Math.abs(Math.log(b.ratio || 1)) - Math.abs(Math.log(a.ratio || 1)));
  const tableKeys = TABLE[grp];
  const table = tableKeys.map(k => ({ k, zh: MET[k].zh, en: MET[k].en, recent: m90(recent, k), usual: m90(usual, k), norm: norm[k] ?? null })).filter(r => r.recent != null || r.usual != null);
  if (grp !== 'GK') table.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', pct: 1, recent: pacc(recent), usual: pacc(usual), norm: norm.pacc ?? null });
  if (grp === 'FWD' || grp === 'MID') table.push({ k: 'conv', zh: '射门转化率', en: 'Shot conversion', pct: 1, recent: recent.sh ? recent.g / recent.sh : null, usual: usual.sh ? usual.g / usual.sh : null, norm: null });
  if (grp === 'GK') {
    table.push({ k: 'svp', zh: '扑救率', en: 'Save %', pct: 1, recent: svPct(recent), usual: svPct(usual), norm: norm.svp ?? null });
    table.push({ k: 'cc', zh: '失球', en: 'Goals conceded', recent: p90(recent.cc, recent.mins), usual: p90(usual.cc, usual.mins), norm: null });
    table.push({ k: 'gp', zh: '扑出的预期进球', en: 'Goals prevented', recent: recent.xm.gp ? p90(recent.x.gp, recent.xm.gp) : null, usual: usual.xm.gp ? p90(usual.x.gp, usual.xm.gp) : null, norm: norm.gp90 ?? null });
  }
  table.push({ k: 'ppg', zh: '球队场均得分', en: 'Team points / game', raw: 1, recent: ppg(recent), usual: ppg(teamBase), norm: null });
  // percentile in his position group (whole season so far; needs 450+ minutes, and a pool of 10+ players per metric)
  let pctl = null;
  if (all.mins >= PCT_MIN && D[grp]) {
    const rows = [];
    for (const key of RADAR[grp]) {
      const v = pctVal(all, key), arr = D[grp][key];
      if (v == null || !arr || arr.length < 10) continue;
      const meta = MET[key] || PCT_EXTRA[key];
      rows.push({ k: key, zh: meta.zh, en: meta.en, pct: meta.pct ? 1 : 0, low: PCT_EXTRA[key]?.low ? 1 : 0, v, p: Math.round(100 * pctOf(arr, +v.toFixed(4), PCT_EXTRA[key]?.low)), n: arr.length });
    }
    if (rows.length >= 3) pctl = { pool: D[grp].n, rows };
  }
  const out = {
    id: String(id), name: last.name, team, tname: last.tname, pos, grp, age, window: win, phase, detailed, pctl,
    form: { score: formScore, n: recent.n, st: recent.st },
    level: { score: levelScore, strengths: strengths.slice(0, 3), weak: weak.slice(0, 3) },
    changes: changes.filter(c => c.ratio <= 0.8 || c.ratio >= 1.25).slice(0, 3), finishing, cause, teamDown, team_recent: teamRecent, team_all: teamAll,
    table,
    fit: { score: fitScore, minsShare, invShare, with: withT, without: withoutT },
    career: { state: career, trend, seasons },
    verdict, prog: prog || null,
  };
  await kvSet(env, ck, out);
  return json(out, 200, 300);
}

