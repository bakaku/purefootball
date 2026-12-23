async function handle(req, env, ctx) {
  const u = new URL(req.url);
  const p = u.pathname;
  if (p === '/cal.ics') { try { return await calIcs(req, env, u, ctx); } catch (e) { return new Response('calendar error: ' + (e && e.message || e), { status: 500 }); } }
  if (!p.startsWith('/api/')) return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });
  await init(env);
  try {
    if (p === '/api/leagues') return json({ season: curSeason(), leagues: LEAGUES.map(([k, zh, cup]) => ({ k, zh, cup })) }, 200, 3600);
    if (p === '/api/matches') return await apiMatches(env, u);
    if (p === '/api/teamrating') { const l = u.searchParams.get('league'); return leagueOk(l) && !l.startsWith('uefa.') ? json(await apiTeamRating(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/predictionaudit') { const l = u.searchParams.get('league'); return leagueOk(l) && !l.startsWith('uefa.') ? json(await apiPredictionAudit(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/teamtrend') { const l = u.searchParams.get('league'); return leagueOk(l) && !l.startsWith('uefa.') ? json(await apiTeamTrend(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/teamluck') { const l = u.searchParams.get('league'); return leagueOk(l) && !l.startsWith('uefa.') ? json(await apiTeamLuck(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/record') return json(await apiRecord(env), 200, 300);
    if (p === '/api/style') { const l = u.searchParams.get('league'); return leagueOk(l) && !l.startsWith('uefa.') ? json(await apiStyle(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/cupsim') { const l = u.searchParams.get('league'); return UEFA_KEYS.includes(l) ? json(await apiCupSim(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/standings') { const l = u.searchParams.get('league'); return leagueOk(l) ? json(await apiStandings(env, l), 200, 300) : json({ error: 'league' }, 400); }
    if (p === '/api/avail') return await apiAvail(env, u);
    if (p === '/api/verdicts') return await apiVerdicts(env, u);
    let m;
    if ((m = p.match(/^\/api\/keymen\/(\d+)$/))) return await apiKeymen(env, m[1], u);
    if ((m = p.match(/^\/api\/verdict\/(\d+)$/))) return await apiVerdict(env, m[1]);
    if ((m = p.match(/^\/api\/match\/(\d+)$/))) return await apiMatch(env, m[1]);
    if ((m = p.match(/^\/api\/role\/(\d+)$/))) return await apiRole(env, m[1]);
    if ((m = p.match(/^\/api\/news\/(\d+)$/))) return await apiNews(env, m[1]);
    if ((m = p.match(/^\/api\/tactics\/(\d+)$/))) return await apiTactics(env, m[1]);
    if ((m = p.match(/^\/api\/team\/(\d+)$/))) return await apiTeam(env, m[1], u);
    if ((m = p.match(/^\/api\/player\/(\d+)$/))) return await apiPlayer(env, m[1], u);
    if (p === '/api/players') return await apiPlayers(env, u);
    if (p === '/api/bracket') return await apiBracket(env, u);
    if (p === '/api/status') return await apiStatus(env);
    if (p === '/api/fill/todo' || p === '/api/fill') {
      if (!(await fillAuth(req, env))) return json({ error: 'forbidden' }, 403, 0);
      return p === '/api/fill' ? await apiFill(env, req) : await apiFillTodo(env, u);
    }
    if ((m = p.match(/^\/api\/rating\/(\d+)$/))) return await apiRating(env, m[1]);
    if ((m = p.match(/^\/api\/similar\/(\d+)$/))) return await apiSimilar(env, m[1], u);
    if ((m = p.match(/^\/api\/preview\/(\d+)$/))) return await apiPreview(env, m[1]);
    if (p === '/api/follow') return await apiFollow(env, u);
    if (p === '/api/sub') return await apiSub(env, req);
    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500, 0);
  }
}

export default {
  fetch: (req, env, ctx) => handle(req, env, ctx),
  scheduled: (ev, env, ctx) => ctx.waitUntil(tick(env)),
};

