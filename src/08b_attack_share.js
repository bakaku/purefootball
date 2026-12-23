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
  const pl = L.filter(p => p.grp !== 'GK' && p.m >= 180).sort((a, b) => b.v - a.v || (a.id < b.id ? -1 : 1)).slice(0, 5).map(p => {
    // stand-in: team-mates in the same line who start less often, weighted by minutes; the league average for the line if there are none
    const alt = L.filter(q => q !== p && q.grp === p.grp && q.st < p.st && q.m > 0), am = alt.reduce((s, q) => s + q.m, 0);
    const rep = am >= 180 ? alt.reduce((s, q) => s + q.rate * q.m, 0) / am : base(p.grp);
    return { id: p.id, name: p.name, st: p.st, last: rec[p.id] || 0, g: p.g, a: p.a, xg: +p.xg.toFixed(1), xa: +p.xa.toFixed(1), sh: +(p.v / tot).toFixed(3),
      // his edge over an average player in his line, and the change on paper if the stand-in starts instead (he only counts for the share of games he starts)
      up: +(p.v - base(p.grp) * p.m / 90).toFixed(2), q: +(-(p.st / n) * Math.max(0, p.rate - rep) / usual).toFixed(3) };
  });
  const over = L.reduce((s, p) => s + p.v - base(p.grp) * p.m / 90, 0);
  return { n, over: +over.toFixed(2), usual: +usual.toFixed(3), pl, rates: Object.fromEntries(L.filter(p => p.m >= 90).map(p => [p.id, +p.rate.toFixed(3)])) };
}
async function attackOf(env, team) {
  const k = 'atk1:' + team, c0 = await kvGet(env, k, 3 * HOUR);
  if (c0) return c0.none ? null : c0;
  const rows = (await env.DB.prepare('SELECT p.match_id, p.player_id, p.name, p.pos, p.starter, p.mins, p.goals, p.assists, p.kickoff, x.xg, x.xa FROM pstats p JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.team_id=? AND p.kickoff>=?')
    .bind(String(team), iso(Date.UTC(curSeason(), 6, 1))).all()).results || [];
  // usual position by minutes this season (a substitute's row has none)
  const c = {}, up = {};
  for (const r of rows) if (r.pos) { const k = c[r.player_id] ??= {}; k[r.pos] = (k[r.pos] || 0) + (+r.mins || 0); }
  for (const id in c) up[id] = Object.keys(c[id]).sort((a, b) => c[id][b] - c[id][a] || (a < b ? -1 : 1))[0];
  const out = attackShare(rows, up);
  await kvSet(env, k, out || { none: 1 });
  return out;
}
