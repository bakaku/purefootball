// ---------- API ----------
const json = (d, s = 200, maxAge = 30) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=' + maxAge } });
const leagueOk = l => LKEYS.has(l);

async function apiStandings(env, league) {
  const k = 'std:' + league;
  let v = await kvGet(env, k, 30 * MIN);
  if (v) return v;
  try {
    const j = await espn(ESPN2 + league + '/standings');
    const groups = (j.children || []).map(ch => ({
      name: ch.name,
      rows: (ch.standings?.entries || []).map(e => {
        const S = {}; for (const x of e.stats || []) S[x.name] = x.value ?? x.displayValue;
        return { rank: S.rank, id: String(e.team?.id), name: e.team?.displayName, abbr: e.team?.abbreviation, gp: S.gamesPlayed, w: S.wins, d: S.ties, l: S.losses, gf: S.pointsFor, ga: S.pointsAgainst, gd: S.pointDifferential, pts: S.points, note: e.note?.description || '', color: e.note?.color || '' };
      }).sort((a, b) => (a.rank || 99) - (b.rank || 99)),
    }));
    v = { league, season: j.season?.year ?? null, groups };
    await kvSet(env, k, v);
    return v;
  } catch (e) {
    const old = await kvGet(env, k);
    if (old) return old;
    throw e;
  }
}
const MATCH_LIST = 'id, league, season, stage, kickoff, state, status, completed, home_id, home_name, home_abbr, away_id, away_name, away_abbr, home_score, away_score, home_so, away_so, leg, note';
async function apiMatches(env, u) {
  const from = u.searchParams.get('from'), to = u.searchParams.get('to'), league = u.searchParams.get('league');
  if (!from || !to) return json({ error: 'from/to required' }, 400);
  let sql = 'SELECT ' + MATCH_LIST + ' FROM matches WHERE kickoff>=? AND kickoff<?';
  const b = [iso(from), iso(to)];
  if (league && leagueOk(league)) { sql += ' AND league=?'; b.push(league); }
  sql += ' ORDER BY kickoff LIMIT 600';
  const r = await env.DB.prepare(sql).bind(...b).all();
  return json({ matches: r.results });
}
async function apiMatch(env, id) {
  let m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const near = Date.now() > Date.parse(m.kickoff) - 90 * MIN;
  const needs = (m.completed && m.detail_state !== 'final') || (!m.completed && near && m.detail_state !== 'lineup') || (m.state === 'in');
  if (needs && Date.now() - (m.detail_try || 0) > 2 * MIN) {
    try { await fetchDetail(env, m); m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first(); } catch (e) { /* show what we have */ }
  }
  // finished before v20: read the summary again once for shots / odds (1 request)
  if (m.completed && m.detail_state === 'final' && !(m.dv >= 1) && Date.now() - (m.detail_try || 0) > 2 * MIN) {
    try { await env.DB.prepare('UPDATE matches SET detail_try=? WHERE id=?').bind(Date.now(), id).run(); await refreshDetail(env, m); m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first(); }
    catch (e) { /* show what we have */ }
  }
  m.detail = m.detail ? JSON.parse(m.detail) : null;
  try { m.ratings = await matchRatings(env, m); } catch (e) { m.ratings = null; }
  m.xgt = m.completed ? xgTimeline(m, m.detail) : null;
  if (m.detail) { delete m.detail.shots; delete m.detail.acts; }
  delete m.sty;
  return json(m, 200, 20);
}
async function apiTeam(env, id, u) {
  const season = int(u.searchParams.get('season')) || curSeason();
  const ms = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND season=? ORDER BY kickoff').bind(id, id, season).all();
  const list = ms.results || [];
  let league = u.searchParams.get('league');
  if (!leagueOk(league || '')) league = (list.find(x => !LEAGUES.find(l => l[0] === x.league)?.[2]) || list[0] || {}).league;
  const any = list[0];
  const name = any ? (any.home_id === id ? any.home_name : any.away_name) : '';
  const squad = league ? await getSquad(env, league, id) : null;
  return json({ id, name, league, season, matches: list, squad });
}
// every sort is an aggregate over the whole range (a bare column here would read one arbitrary match)
// p = pstats, x = px (detailed stats; only for matches the fill has reached). XM = minutes in matches that have detailed stats
const XM = 'SUM(CASE WHEN x.player_id IS NOT NULL THEN p.mins ELSE 0 END)', GX = 'SUM(CASE WHEN x.player_id IS NOT NULL THEN p.goals ELSE 0 END)';
const SORTS = { g90: 'SUM(p.goals)*90.0/SUM(p.mins)', a90: 'SUM(p.assists)*90.0/SUM(p.mins)', ga90: 'SUM(p.goals+p.assists)*90.0/SUM(p.mins)', goals: 'SUM(p.goals)', assists: 'SUM(p.assists)', ga: 'SUM(p.goals)+SUM(p.assists)', shots: 'SUM(p.shots)', sot: 'SUM(p.sot)', mins: 'SUM(p.mins)', apps: 'COUNT(*)', yc: 'SUM(p.yc)', rc: 'SUM(p.rc)', saves: 'SUM(p.saves)', fs: 'SUM(p.fs)', fc: 'SUM(p.fc)',
  xg: 'SUM(x.xg)', xa: 'SUM(x.xa)', xg90: 'SUM(x.xg)*90.0/' + XM, xa90: 'SUM(x.xa)*90.0/' + XM, gmxg: GX + '-SUM(x.xg)', xgmg: 'SUM(x.xg)-' + GX };
async function apiPlayers(env, u) {
  let from = u.searchParams.get('from') || iso(Date.UTC(curSeason(), 6, 1)), to = u.searchParams.get('to') || iso(Date.now() + DAY);
  if (isNaN(Date.parse(from))) from = iso(Date.UTC(curSeason(), 6, 1));
  if (isNaN(Date.parse(to))) to = iso(Date.now() + DAY);
  if (Date.parse(from) > Date.parse(to)) [from, to] = [to, from];
  const league = u.searchParams.get('league') || 'all', team = u.searchParams.get('team');
  const sk = SORTS[u.searchParams.get('sort')] ? u.searchParams.get('sort') : 'goals', sort = SORTS[sk];
  // per-90 rankings need a minutes floor, otherwise a 10-minute cameo with one goal tops the table
  const per90 = /90$/.test(sk);
  const minMins = per90 ? Math.min(3000, Math.max(90, int(u.searchParams.get('min')) || 450)) : 0;
  let where = 'p.kickoff>=? AND p.kickoff<? AND (p.mins>0 OR p.starter=1)';
  const b = [iso(from), iso(to)];
  if (league === 'leagues') where += " AND p.league IN ('eng.1','esp.1','ger.1','ita.1','fra.1')";
  else if (league === 'uefa') where += " AND p.league LIKE 'uefa.%'";
  else if (leagueOk(league)) { where += ' AND p.league=?'; b.push(league); }
  if (team) { where += ' AND p.team_id=?'; b.push(team); }
  // a stat ranking only lists players who have that stat (no wall of zeros under "red cards");
  // team and position come from the player's latest match in range, so a transfer shows the current club
  // xG per 90 counts only minutes in matches with detailed stats
  const minCol = /^x[ga]90$/.test(sk) ? XM : 'SUM(p.mins)';
  const having = [sk === 'mins' || sk === 'apps' ? '' : sort + '>0', per90 ? minCol + '>=' + minMins : ''].filter(Boolean);
  const sql = `SELECT p.player_id id, MAX(p.name) name, MAX(CASE WHEN p.pos<>'' THEN p.kickoff||'|'||p.pos END) lp, MAX(p.kickoff||'|'||p.team_id||'|'||COALESCE(p.tname,'')) lt, COUNT(*) apps, SUM(p.starter) starts, SUM(p.mins) mins,
    SUM(p.goals) goals, SUM(p.assists) assists, SUM(p.shots) shots, SUM(p.sot) sot, SUM(p.yc) yc, SUM(p.rc) rc, SUM(p.fc) fc, SUM(p.fs) fs, SUM(p.saves) saves, SUM(p.conc) conc, SUM(p.og) og,
    ROUND(SUM(x.xg), 2) xg, ROUND(SUM(x.xa), 2) xa, ${XM} xgm, ${GX} gx, SUM(CASE WHEN x.player_id IS NOT NULL THEN p.assists ELSE 0 END) ax, SUM(CASE WHEN x.xe>0 THEN 1 ELSE 0 END) xen
    FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE ${where} GROUP BY p.player_id${having.length ? ' HAVING ' + having.join(' AND ') : ''}
    ORDER BY ROUND(${sort}, 6) DESC, SUM(p.mins) ${per90 ? 'DESC' : 'ASC'}, MAX(p.name) LIMIT 100`;
  // the aggregate reads every pstats row in the date range: cache it for PLAYERS_TTL so repeat views read 1 row
  const ck = 'pl4:' + [from, u.searchParams.get('to') || 'now', league, sk, team || '', minMins].join('|');
  let players = await kvGet(env, ck, PLAYERS_TTL);
  if (!players) {
    players = (await env.DB.prepare(sql).bind(...b).all()).results.map(r => {
      const t = String(r.lt || '').split('|'), q = r.lp ? String(r.lp).split('|') : [];
      const { lp, lt, ...o } = r;
      return { ...o, pos: q[1] || null, team_id: t[1] || null, tname: t.slice(2).join('|') || null };
    });
    await kvSet(env, ck, players);
  }
  return json({ from, to, league, sort: sk, min: minMins, players }, 200, 60);
}
async function apiPlayer(env, id, u) {
  const from = u.searchParams.get('from') || iso(Date.UTC(curSeason(), 6, 1)), to = u.searchParams.get('to') || iso(Date.now() + DAY);
  const r = await env.DB.prepare(`SELECT p.*, m.home_id, m.home_name, m.away_id, m.away_name, m.home_score, m.away_score, m.stage, ${PX_SEL} FROM pstats p JOIN matches m ON m.id=p.match_id
    LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.player_id=? AND p.kickoff>=? AND p.kickoff<? ORDER BY p.kickoff DESC`).bind(id, iso(from), iso(to)).all();
  const rows = r.results || [];
  // a substitute's row has no position: rate him in the position he plays most
  const pm = {}; for (const x of rows) if (x.pos) pm[x.pos] = (pm[x.pos] || 0) + (x.mins || 0);
  let usual = Object.keys(pm).sort((a, b) => pm[b] - pm[a] || (a < b ? -1 : 1))[0];
  if (!usual && rows.length) usual = (await usualPos(env, [id]))[id];
  const matches = rows.map(x => {
    const rt = matchRating(x, posGroup(x.pos || usual));
    const o = { ...x, r: rt };
    for (const k of PXM) if (k !== 'xg' && k !== 'xa') delete o[k];
    return o;
  });
  return json({ id, from, to, pos: usual || '', matches }, 200, 60);
}
const KO = ['knockout-round-playoffs', 'round-of-32', 'round-of-16', 'quarterfinals', 'semifinals', 'final'];
async function apiBracket(env, u) {
  const league = u.searchParams.get('league');
  if (!leagueOk(league)) return json({ error: 'league' }, 400);
  const season = int(u.searchParams.get('season')) || curSeason();
  const q = () => env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE league=? AND season=? AND stage IN (' + KO.map(lit).join(',') + ') ORDER BY kickoff').bind(league, season).all();
  let r = await q();
  if (!(r.results || []).length && season < curSeason()) {
    const k = 'ko-import:' + league + ':' + season;
    if (!(await kvGet(env, k))) {
      for (const ym of [(season + 1) + '02', (season + 1) + '03', (season + 1) + '04', (season + 1) + '05']) { try { await importMonth(env, league, ym); } catch (e) { } }
      await kvSet(env, k, 1);
      r = await q();
    }
  }
  return json({ league, season, stages: KO, matches: r.results }, 200, 120);
}
// ---------- preview & followed teams (use m_home / m_away indexes; ~100 rows per call) ----------
async function lastMatches(env, team, before, n) {
  const r = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND completed=1 AND kickoff<? ORDER BY kickoff DESC LIMIT ?').bind(team, team, before, n).all();
  return r.results || [];
}
async function apiPreview(env, id) {
  const m = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const [home, away, h2h] = await Promise.all([
    lastMatches(env, m.home_id, m.kickoff, 5),
    lastMatches(env, m.away_id, m.kickoff, 5),
    env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE ((home_id=? AND away_id=?) OR (home_id=? AND away_id=?)) AND completed=1 AND kickoff<? ORDER BY kickoff DESC LIMIT 6')
      .bind(m.home_id, m.away_id, m.away_id, m.home_id, m.kickoff).all().then(r => r.results || []),
  ]);
  let table = null;
  try {
    const st = await apiStandings(env, m.league);
    for (const g of st.groups || []) {
      const h = g.rows.find(r => r.id === m.home_id), a = g.rows.find(r => r.id === m.away_id);
      if (h || a) { table = { group: g.name, size: g.rows.length, home: h || null, away: a || null }; break; }
    }
  } catch (e) { /* standings optional */ }
  // win/draw/loss chances from the league strength model (domestic leagues only: cup sides come from different leagues)
  let prob = null, lam = null, att = null;
  if (!m.completed && !String(m.league).startsWith('uefa.') && leagueOk(m.league)) {
    try { const R = await apiTeamRating(env, m.league), f = (R.fix || []).find(x => x[0] === String(m.id)); if (f) prob = { w: f[3], d: f[4], l: +Math.max(0, 1 - f[3] - f[4]).toFixed(3) };
      const h = R.teams.find(t => t.id === m.home_id), a = R.teams.find(t => t.id === m.away_id);
      if (f && h && a) { att = [h.att, a.att]; lam = [R.home * h.att / a.def, R.away * a.att / h.def]; } } catch (e) { /* optional */ }
  }
  // cups: the UEFA strength model behind the cup simulation (no home edge in the final)
  if (!m.completed && UEFA_KEYS.includes(m.league)) {
    try {
      const C = await apiCupSim(env, m.league), h = C.str[m.home_id], a = C.str[m.away_id];
      if (h && a) { const fin = m.stage === 'final', av = (C.H + C.A) / 2, ph = tmPois((fin ? av : C.H) * h[0] * a[1]), pa = tmPois((fin ? av : C.A) * a[0] * h[1]); let w = 0, d = 0, l = 0;
        ph.forEach((x, i) => pa.forEach((y, j) => { if (i > j) w += x * y; else if (i === j) d += x * y; else l += x * y; })); const s = w + d + l; prob = { w: +(w / s).toFixed(3), d: +(d / s).toFixed(3), l: +(l / s).toFixed(3), cup: 1 };
        att = [Math.round(100 * h[0]), Math.round(100 * a[0])]; lam = [(fin ? av : C.H) * h[0] * a[1], (fin ? av : C.A) * a[0] * h[1]]; }
    } catch (e) { /* optional */ }
  }
  // who each attack depends on (for the "what if he does not start" part of the page)
  let atk = null;
  if (lam) try {
    const [h, a, nx] = await Promise.all([attackOf(env, m.home_id, m.league), attackOf(env, m.away_id, m.league), nextFor(env, [m])]);
    for (const [T, id] of [[h, m.home_id], [a, m.away_id]]) if (T && nx[id + ':' + m.league] !== m.id) { T.av = []; T.far = 1; } else if (T) T.av = forDay(T.av, m.kickoff);
    for (const T of [h, a]) if (T) delete T.who;
    if (h || a) atk = { h, a, att, lam: lam.map(x => +x.toFixed(3)), b: AT_B, base: AT_BASE };
  } catch (e) { /* optional */ }
  return json({ match: m, home, away, h2h, table, prob, atk }, 200, 300);
}
async function apiFollow(env, u) {
  const ids = (u.searchParams.get('teams') || '').split(',').filter(x => /^\d+$/.test(x)).slice(0, 12);
  const now = iso(Date.now());
  const out = await Promise.all(ids.map(async t => {
    const [last] = await lastMatches(env, t, now, 1);
    const next = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND completed=0 AND kickoff>=? ORDER BY kickoff LIMIT 1').bind(t, t, iso(Date.now() - 3 * HOUR)).first();
    return { id: t, last: last || null, next: next || null };
  }));
  return json({ teams: out }, 200, 120);
}
