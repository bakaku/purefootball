// ---------- scoreboard -> matches ----------
const MCOLS = ['id', 'league', 'season', 'stage', 'kickoff', 'state', 'status', 'completed', 'home_id', 'home_name', 'home_abbr', 'away_id', 'away_name', 'away_abbr', 'home_score', 'away_score', 'home_so', 'away_so', 'leg', 'note', 'venue'];
function eventRow(league, e) {
  const c = (e.competitions || [])[0] || {};
  const cs = c.competitors || [];
  const h = cs.find(x => x.homeAway === 'home') || cs[0], a = cs.find(x => x.homeAway === 'away') || cs[1];
  if (!h || !a) return null;
  const st = (e.status || c.status || {}).type || {};
  const pre = st.state === 'pre';
  return {
    id: String(e.id), league, season: e.season?.year ?? null, stage: e.season?.slug || '', kickoff: iso(e.date),
    state: st.state || '', status: st.shortDetail || st.detail || '', completed: st.completed ? 1 : 0,
    home_id: String(h.team?.id), home_name: h.team?.displayName || h.team?.name, home_abbr: h.team?.abbreviation || '',
    away_id: String(a.team?.id), away_name: a.team?.displayName || a.team?.name, away_abbr: a.team?.abbreviation || '',
    home_score: pre ? null : int(h.score), away_score: pre ? null : int(a.score),
    home_so: int(h.shootoutScore), away_so: int(a.shootoutScore),
    leg: c.leg?.value ?? null, note: (c.notes || []).map(n => n.headline).filter(Boolean).join(' · '),
    venue: c.venue?.fullName || '',
  };
}
function upsertMatchesSQL(rows) {
  if (!rows.length) return null;
  const vals = rows.map(r => '(' + MCOLS.map(c => lit(r[c])).join(',') + ')').join(',\n');
  const upd = MCOLS.filter(c => c !== 'id').map(c => c + '=excluded.' + c).join(', ');
  return 'INSERT INTO matches(' + MCOLS.join(',') + ') VALUES ' + vals + ' ON CONFLICT(id) DO UPDATE SET ' + upd;
}
async function importMonth(env, league, ym) {
  const j = await espn(ESPN + league + '/scoreboard?dates=' + ym + '&limit=500');
  let rows = (j.events || []).map(e => eventRow(league, e)).filter(Boolean);
  if (rows.length) {
    // only write rows that changed (D1 free plan counts rows written)
    const ex = await env.DB.prepare('SELECT ' + MCOLS.join(',') + ' FROM matches WHERE id IN (' + rows.map(r => lit(r.id)).join(',') + ')').all();
    const old = {}; for (const r of ex.results || []) old[r.id] = MCOLS.map(c => r[c] ?? null).join('|');
    rows = rows.filter(r => old[r.id] !== MCOLS.map(c => r[c] ?? null).join('|'));
  }
  const sql = upsertMatchesSQL(rows);
  if (sql) await env.DB.prepare(sql).run();
  return rows.length;
}

// ---------- summary -> detail + player rows ----------
const minute = s => { const n = parseInt(String(s || ''), 10); return Number.isFinite(n) ? n : null; };
const STATMAP = { totalGoals: 'goals', goalAssists: 'assists', totalShots: 'shots', shotsOnTarget: 'sot', yellowCards: 'yc', redCards: 'rc', foulsCommitted: 'fc', foulsSuffered: 'fs', saves: 'saves', goalsConceded: 'conc', ownGoals: 'og', offsides: 'offs' };
function parseSummary(s) {
  const comp = s.header?.competitions?.[0] || {};
  const st = comp.status?.type || {};
  const full = /AET|PEN|EXTRA/i.test(st.name || '') ? 120 : 90;
  const reds = {};
  for (const k of s.keyEvents || []) if (/red card/i.test(k.type?.text || '')) for (const p of k.participants || []) reds[p.athlete?.id] = minute(k.clock?.displayValue);
  const teams = {};
  for (const r of s.rosters || []) {
    const players = (r.roster || []).map(p => {
      const S = {}; for (const x of p.stats || []) if (STATMAP[x.name]) S[STATMAP[x.name]] = Number(x.value) || 0;
      const subs = (p.plays || []).filter(x => x.substitution).map(x => minute(x.clock?.displayValue));
      const inM = p.subbedIn ? (subs[0] ?? null) : (p.starter ? 0 : null);
      let outM = p.subbedOut ? (p.subbedIn ? subs[1] : subs[0]) ?? null : null;
      const rid = p.athlete?.id;
      if (reds[rid] != null && outM == null) outM = reds[rid];
      const played = p.starter || p.subbedIn;
      S.mins = played && inM != null ? Math.max(1, Math.min(full, outM ?? full) - inM) : 0;
      return {
        id: String(rid), name: p.athlete?.displayName, short: p.athlete?.shortName, no: p.jersey, pos: p.position?.abbreviation || '',
        st: p.starter ? 1 : 0, si: p.subbedIn ? 1 : 0, so: p.subbedOut ? 1 : 0, in: p.subbedIn ? inM : null, out: outM, place: int(p.formationPlace), s: S,
      };
    });
    teams[r.homeAway] = { id: String(r.team?.id), name: r.team?.displayName, formation: r.formation || '', players };
  }
  const events = (s.keyEvents || []).filter(k => /goal|card|substitution|penalty/i.test(k.type?.text || '') && !/kickoff/i.test(k.type?.text || '')).map(k => ({
    t: k.type?.text, ty: k.type?.type, m: k.clock?.displayValue || '', team: k.team?.id ? String(k.team.id) : null,
    p: (k.participants || []).map(x => x.athlete?.displayName), pid: (k.participants || []).map(x => x.athlete?.id), so: k.shootout ? 1 : 0,
  }));
  const bt = s.boxscore?.teams || [];
  const bh = bt.find(x => x.homeAway === 'home') || bt[0], ba = bt.find(x => x.homeAway === 'away') || bt[1];
  const stats = [];
  if (bh && ba) {
    const am = {}; for (const x of ba.statistics || []) am[x.name] = x.displayValue;
    for (const x of bh.statistics || []) stats.push({ k: x.name, l: x.label, h: x.displayValue, a: am[x.name] });
  }
  const cs = comp.competitors || [];
  const ch = cs.find(x => x.homeAway === 'home'), ca = cs.find(x => x.homeAway === 'away');
  const hasLineup = Object.values(teams).some(t => t.players.some(p => p.st));
  const shots = parseShots(s, teams), acts = parseActs(s);
  return {
    final: !!st.completed, hasLineup, odds: parseOdds(s), sty: styleOf(stats, shots),
    head: { state: st.state, status: st.shortDetail || st.detail || '', hs: ch ? int(ch.score) : null, as: ca ? int(ca.score) : null, hso: ch ? int(ch.shootoutScore) : null, aso: ca ? int(ca.shootoutScore) : null },
    detail: { teams, events, stats, venue: s.gameInfo?.venue?.fullName || '', att: s.gameInfo?.attendance || null, shots, acts, sv: SHOT_V },
  };
}
async function fetchDetail(env, m) {
  const now = Date.now();
  let s;
  try { s = await espn(ESPN + m.league + '/summary?event=' + m.id); }
  catch (e) {
    // count failures only for finished matches; after MAX_DETAIL_FAILS stop the background retries
    const fails = (m.detail_fails || 0) + (m.completed ? 1 : 0);
    const give = m.completed && fails >= MAX_DETAIL_FAILS;
    await env.DB.prepare('UPDATE matches SET detail_try=?, detail_fails=?' + (give ? ", detail_state='gave_up'" : '') + ' WHERE id=?').bind(now, fails, m.id).run();
    throw e;
  }
  const p = parseSummary(s);
  // finished but ESPN has no lineup data: store what we have and stop retrying
  let dstate = p.final ? 'final' : (p.hasLineup ? 'lineup' : null);
  // scoreboard says finished but the summary does not (yet): count it as a failed try
  let fails = 0;
  if (m.completed && !p.final) {
    fails = (m.detail_fails || 0) + 1;
    if (fails >= MAX_DETAIL_FAILS) dstate = 'gave_up';
  }
  const stmts = [];
  stmts.push(env.DB.prepare('UPDATE matches SET detail=?, detail_state=?, detail_try=?, detail_fails=? WHERE id=?').bind(JSON.stringify(p.detail), dstate, now, fails, m.id));
  if (p.final) { const o = p.odds || [null, null, null]; stmts.push(env.DB.prepare('UPDATE matches SET dv=2, oh=?, od=?, oa=?, sty=? WHERE id=?').bind(o[0], o[1], o[2], JSON.stringify(p.sty), m.id)); }
  if (p.head.state === 'post' && p.final) {
    stmts.push(env.DB.prepare('UPDATE matches SET state=?, status=?, completed=1, home_score=?, away_score=?, home_so=?, away_so=? WHERE id=?')
      .bind('post', p.head.status, p.head.hs, p.head.as, p.head.hso, p.head.aso, m.id));
  }
  if (p.final) {
    const rows = [];
    for (const t of Object.values(p.detail.teams)) for (const pl of t.players) {
      if (!pl.st && !pl.si) continue;
      const S = pl.s;
      rows.push('(' + [m.id, pl.id, t.id, t.name, m.league, m.kickoff, pl.name, pl.pos === 'SUB' ? null : pl.pos, pl.st, S.mins, S.goals || 0, S.assists || 0, S.shots || 0, S.sot || 0, S.yc || 0, S.rc || 0, S.fc || 0, S.fs || 0, S.saves || 0, S.conc || 0, S.og || 0, S.offs || 0].map(lit).join(',') + ')');
    }
    if (rows.length) stmts.push(env.DB.prepare('INSERT OR REPLACE INTO pstats(match_id,player_id,team_id,tname,league,kickoff,name,pos,starter,mins,goals,assists,shots,sot,yc,rc,fc,fs,saves,conc,og,offs) VALUES ' + rows.join(',')));
  }
  await env.DB.batch(stmts);
  return p;
}

