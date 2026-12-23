// ---------- who a team's attack depends on, and what is left without them ----------
// Involvement = xG of his own shots + xA of his passes. Each player's per-90 rate is pulled towards the average for his position
// (AT_K matches' worth), because a few games say little.
// How much a changed line-up really moves a team's xG was measured on 808 team performances from this season's five leagues, using only
// earlier matches: a line-up 10% weaker on paper made about 4% less xG (slope 0.42, standard error 0.23). Team-mates make up much of the
// difference, so the page shows the 0.42 estimate together with the range 0 to 0.88.
const AT_K = 3, AT_BASE = { GK: 0.01, DEF: 0.09, MID: 0.25, FWD: 0.42 };
const AT_B = [0.42, 0, 0.88];
function attackShare(rows, up) {
  const P = {}, games = new Set(), xi = {};
  let tot = 0;
  for (const r of rows) {
    if (r.xg == null) continue;
    games.add(r.match_id);
    const p = P[r.player_id] ??= { id: String(r.player_id), name: r.name, grp: posGroup(up[r.player_id] || r.pos), m: 0, v: 0, g: 0, a: 0, xg: 0, xa: 0, st: 0, last: '' };
    const v = (+r.xg || 0) + (+r.xa || 0);
    p.m += +r.mins || 0; p.v += v; p.xg += +r.xg || 0; p.xa += +r.xa || 0; p.g += +r.goals || 0; p.a += +r.assists || 0; tot += v;
    if (r.starter) { p.st++; (xi[r.match_id] ??= []).push(p); }
    if (r.kickoff > p.last) { p.last = r.kickoff; p.name = r.name; }
  }
  const n = games.size, L = Object.values(P);
  if (n < 5 || !tot) return null;
  const base = g => AT_BASE[g] ?? AT_BASE.MID;
  for (const p of L) p.rate = (p.v + AT_K * base(p.grp)) / (p.m / 90 + AT_K);
  const sums = Object.values(xi).filter(x => x.length >= 10).map(x => x.reduce((s, p) => s + p.rate, 0));
  if (!sums.length) return null;
  const usual = sums.reduce((a, b) => a + b, 0) / sums.length;
  // starts in the last five matches: tells a current regular from someone who left the side
  const last5 = [...new Set(rows.slice().sort((a, b) => a.kickoff < b.kickoff ? 1 : -1).map(r => r.match_id))].slice(0, 5);
  const rec = {}; for (const id of last5) for (const p of xi[id] || []) rec[p.id] = (rec[p.id] || 0) + 1;
  const card = p => {
    // stand-in: team-mates in the same line who start less often, weighted by minutes; the league average for the line if there are none
    const alt = L.filter(q => q !== p && q.grp === p.grp && q.st < p.st && q.m > 0), am = alt.reduce((s, q) => s + q.m, 0);
    const rep = am >= 180 ? alt.reduce((s, q) => s + q.rate * q.m, 0) / am : base(p.grp);
    return { id: p.id, name: p.name, grp: p.grp, st: p.st, last: rec[p.id] || 0, g: p.g, a: p.a, xg: +p.xg.toFixed(1), xa: +p.xa.toFixed(1), sh: +(p.v / tot).toFixed(3),
      // his edge over an average player in his line, and the change on paper if the stand-in starts instead (he only counts for the share of games he starts)
      up: +(p.v - base(p.grp) * p.m / 90).toFixed(2), q: p.grp === 'GK' ? 0 : +(-(p.st / n) * Math.max(0, p.rate - rep) / usual).toFixed(3) };
  };
  const pl = L.filter(p => p.grp !== 'GK' && p.m >= 180).sort((a, b) => b.v - a.v || (a.id < b.id ? -1 : 1)).slice(0, 5).map(card);
  // players who matter for availability: anyone with 3+ starts
  const all = Object.fromEntries(L.filter(p => p.st >= 3).map(p => [p.id, card(p)]));
  const over = L.reduce((s, p) => s + p.v - base(p.grp) * p.m / 90, 0);
  return { n, over: +over.toFixed(2), usual: +usual.toFixed(3), pl, all, rates: Object.fromEntries(L.filter(p => p.m >= 90).map(p => [p.id, +p.rate.toFixed(3)])) };
}
// ---------- who is likely to miss the next match ----------
// ESPN has no injury list for football. For Premier League clubs one comes from 08c_injuries.js; everywhere else this uses
// what the match records do show, checked on this season's matches so far:
//   sent off in the last match of the same competition: 132 of 134 missed the next one;
//   yellow-card bans (Premier League, Bundesliga, Serie A): 21 of 21 missed the next one; LaLiga 18 of 23 (some cards are rescinded);
//   regulars who did not appear in the last two matches: 21% started the next one, after three or more 10%.
// Ligue 1 bans start about a match later, so there the fifth yellow is only a warning.
const YC_RULE = {
  'eng.1': (y, g) => (y === 5 && g <= 19) || (y === 10 && g <= 32) || y === 15,
  'esp.1': y => y % 5 === 0, 'ger.1': y => y % 5 === 0, 'fra.1': y => y % 5 === 0,
  'ita.1': y => y === 5 || y === 10, // later thresholds differ between sources, so they are left out
};
const ycRule = lg => YC_RULE[lg] || (String(lg).startsWith('uefa.') ? y => y >= 4 && y % 2 === 0 : null);
// rows: this season's player rows of one team (all competitions), league: the competition of the next match
// inj: published injuries of this club by player id, or null when there is no list for it
function availability(rows, league, all, inj) {
  const games = {}, by = {};
  for (const r of rows) { games[r.match_id] ??= { id: r.match_id, k: r.kickoff, lg: r.league }; ((by[r.player_id] ??= { name: r.name, g: {} }).g)[r.match_id] = r; }
  const gs = Object.values(games).sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : a.id < b.id ? -1 : 1), lgs = gs.filter(g => g.lg === league), rule = ycRule(league), out = [];
  for (const id in by) {
    const P = by[id]; let y = 0, trig = 0;
    lgs.forEach((g, i) => { const r = P.g[g.id]; trig = 0; if (r && r.yc && !r.rc) { y++; if (rule && rule(y, i + 1)) trig = y; } });
    const last = lgs.length ? P.g[lgs[lgs.length - 1].id] : null, c = all && all[id];
    const x = { id, name: P.name };
    const e = inj && inj[id];
    if (last && last.rc) x.why = 'red';
    else if (trig) { x.why = 'yellow'; x.n = trig; if (league === 'fra.1') x.soft = 1; }
    else if (e && e.st === 's') { x.why = 'ban'; x.back = e.back; }
    else if (e && e.st !== 's') { x.why = 'inj'; x.what = e.what; x.ch = e.ch; x.back = e.back; if (e.ap) x.ap = e.ap; if (e.so) x.so = 1; if (e.ms) x.ms = 1; if (e.st === 'd' && !e.ms && (e.ch == null || e.ch >= 50)) x.soft = 1; }
    else {
      let miss = 0; while (miss < gs.length && !P.g[gs[gs.length - 1 - miss].id]) miss++;
      const before = gs.slice(0, gs.length - miss), st = before.filter(g => P.g[g.id]?.starter).length;
      if (miss >= 2 && before.length >= 4 && st / before.length >= 0.6) { x.why = 'absent'; x.n = miss; if (inj) x.fit = 1; }
      else if (rule && rule(y + 1, lgs.length + 1) && st / Math.max(1, before.length) >= 0.3) { x.why = 'risk'; x.n = y; }
    }
    if (!x.why) continue;
    if (c) { x.q = c.q; x.grp = c.grp; x.sh = c.sh; x.st = c.st; x.g = c.g; x.a = c.a; }
    // short-term squad players would only add noise
    if (x.why !== 'risk' && !c) continue;
    out.push(x);
  }
  const ord = { red: 0, ban: 0, yellow: 1, inj: 2, absent: 3, risk: 4 };
  return out.sort((a, b) => ord[a.why] - ord[b.why] || (b.sh || 0) - (a.sh || 0) || (a.id < b.id ? -1 : 1)).slice(0, 14);
}
// someone expected back by the day of the match is a doubt, not an absentee
const forDay = (av, kickoff) => av.map(x => x.back && x.back <= String(kickoff).slice(0, 10) ? { ...x, soft: 1, due: 1 } : x);
// who does most of the pressing, creating and so on: the top two per theme with their share of the team's total
const WHO = { create: ['kp'], box: ['tib'], press: ['pwa'], win: ['tkw', 'itc'] };
function teamWho(rows) {
  const out = {};
  for (const k in WHO) {
    const by = {}; let tot = 0;
    for (const r of rows) { const v = WHO[k].reduce((s, c) => s + (+r[c] || 0), 0); if (!v) continue; tot += v; (by[r.player_id] ??= [r.player_id, r.name, 0])[2] += v; }
    if (tot >= 20) out[k] = Object.values(by).sort((a, b) => b[2] - a[2] || (a[0] < b[0] ? -1 : 1)).slice(0, 2).map(x => [x[0], x[1], +(x[2] / tot).toFixed(3)]);
  }
  return out;
}
const isOut = x => x.why !== 'risk' && !x.soft;
// bans and absences only say something about a side's next match; further ahead nothing is assumed
async function nextFor(env, ms) {
  if (!ms.length) return {};
  const t = [...new Set(ms.flatMap(m => [m.home_id, m.away_id]))].map(lit).join(','), out = {};
  const up = (await env.DB.prepare('SELECT id, league, home_id, away_id, kickoff FROM matches WHERE completed=0 AND kickoff>=? AND kickoff<=? AND (home_id IN (' + t + ') OR away_id IN (' + t + ')) ORDER BY kickoff, id')
    .bind(iso(Date.now() - 6 * HOUR), ms.reduce((x, m) => m.kickoff > x ? m.kickoff : x, '')).all()).results || [];
  for (const m of up) for (const id of [m.home_id, m.away_id]) out[id + ':' + m.league] ??= m.id;
  return out;
}
async function attackOf(env, team, league) {
  const k = 'atk4:' + team + ':' + league, c0 = await kvGet(env, k, 3 * HOUR);
  if (c0) return c0.none ? null : c0;
  const rows = (await env.DB.prepare('SELECT p.match_id, p.player_id, p.name, p.tname, p.pos, p.starter, p.mins, p.goals, p.assists, p.yc, p.rc, p.league, p.kickoff, x.xg, x.xa, x.kp, x.tib, x.pwa, x.tkw, x.itc FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.team_id=? AND p.kickoff>=? AND p.mins>0')
    .bind(String(team), iso(Date.UTC(curSeason(), 6, 1))).all()).results || [];
  // usual position by minutes this season (a substitute's row has none)
  const c = {}, up = {};
  for (const r of rows) if (r.pos) { const q = c[r.player_id] ??= {}; q[r.pos] = (q[r.pos] || 0) + (+r.mins || 0); }
  for (const id in c) up[id] = Object.keys(c[id]).sort((a, b) => c[id][b] - c[id][a] || (a < b ? -1 : 1))[0];
  const out = attackShare(rows, up);
  if (out) {
    const last = rows.reduce((a, r) => r.kickoff > a.kickoff ? r : a), names = [...new Map(rows.map(r => [r.player_id, r.name]))].map(([id, name]) => ({ id, name }));
    const inj = injuriesFor(await injuryLists(env), last.tname || '', names, league);
    if (inj) out.inj = inj.src;
    out.av = availability(rows, league, out.all, inj && inj.by); out.who = teamWho(rows); delete out.all;
  }
  await kvSet(env, k, out || { none: 1 });
  return out;
}
// change on paper from the players expected to miss the match; the page applies it to the published chances
const availQ = T => T ? +Math.max(-0.4, (T.av || []).filter(isOut).reduce((s, x) => s + (x.q || 0), 0)).toFixed(3) : 0;
// for lists of upcoming matches: /api/avail?ids=1,2,3 -> { adj: { id: [home, away, names out home, names out away] }, pending }
async function apiKeymen(env, id, u) {
  const lg = u.searchParams.get('league') || '';
  if (!leagueOk(lg)) return json({ error: 'league' }, 400, 0);
  const T = await attackOf(env, id, lg);
  const n = T && T.av.some(x => x.back) && await env.DB.prepare('SELECT kickoff FROM matches WHERE league=? AND completed=0 AND kickoff>=? AND (home_id=? OR away_id=?) ORDER BY kickoff LIMIT 1').bind(lg, iso(Date.now() - 6 * HOUR), id, id).first();
  if (n) T.av = forDay(T.av, n.kickoff);
  return json(T ? { n: T.n, inj: T.inj, over: T.over, pl: T.pl, av: T.av, who: T.who } : { pl: [], av: [] }, 200, 600);
}
async function apiAvail(env, u) {
  const ids = [...new Set((u.searchParams.get('ids') || '').split(',').filter(x => /^\d+$/.test(x)))].slice(0, 20);
  if (!ids.length) return json({ error: 'ids' }, 400, 0);
  const ms = (await env.DB.prepare('SELECT id, league, home_id, away_id, kickoff FROM matches WHERE completed=0 AND id IN (' + ids.map(lit).join(',') + ')').all()).results || [];
  const need = [...new Set(ms.flatMap(m => [m.home_id + ':' + m.league, m.away_id + ':' + m.league]))];
  const got = {}, now = Date.now();
  if (need.length) for (const r of (await env.DB.prepare('SELECT k, v, t FROM kv WHERE k IN (' + need.map(x => lit('atk4:' + x)).join(',') + ')').all()).results || []) if (now - r.t < 3 * HOUR) got[r.k.slice(5)] = JSON.parse(r.v);
  const todo = need.filter(x => !got[x]), run = todo.slice(0, 6);
  await Promise.all(run.map(async x => { const i = x.indexOf(':'); got[x] = await attackOf(env, x.slice(0, i), x.slice(i + 1)) || { none: 1 }; }));
  const nx = await nextFor(env, ms);
  const adj = {}, nm = T => (T.av || []).filter(isOut).slice(0, 3).map(x => [x.name, x.why]);
  for (const m of ms) { const h = got[m.home_id + ':' + m.league], a = got[m.away_id + ':' + m.league]; if (!h || !a) continue; for (const T of [h, a]) if (!T.none) T.av = forDay(T.av, m.kickoff);
    const H = !h.none && nx[m.home_id + ':' + m.league] === m.id, A = !a.none && nx[m.away_id + ':' + m.league] === m.id; adj[m.id] = [H ? availQ(h) : 0, A ? availQ(a) : 0, H ? nm(h) : [], A ? nm(a) : []]; }
  return json({ adj, b: AT_B[0], pending: todo.length - run.length }, 200, todo.length > run.length ? 0 : 300);
}
