// ---------- v22: team tactics over the season (ESPN team stats per match) ----------
// One row per finished match this season, all competitions. ppda = ESPN's PPDA (opponent passes per defensive action
// in the opponent's part of the pitch; lower = harder press); poss from the match summary; box touches / entries,
// shots in the box and possession won in the final third from ESPN's team statistics.
const TAC_KEYS = ['ppda', 'poss', 'tib', 'pae', 'sib', 'pwa', 'xg', 'xga'];
function tacRow(m, tid) {
  const h = String(m.home_id) === String(tid), s = h ? 'h' : 'a', o = h ? 'a' : 'h';
  let sty = null; try { sty = m.sty ? JSON.parse(m.sty) : null; } catch (e) { sty = null; }
  const poss = sty && sty[s] && Number.isFinite(sty[s].poss) ? sty[s].poss : null;
  return {
    id: m.id, k: m.kickoff, lg: m.league, ha: h ? 'H' : 'A', opp: h ? m.away_name : m.home_name, oppId: h ? m.away_id : m.home_id,
    gf: h ? m.home_score : m.away_score, ga: h ? m.away_score : m.home_score,
    poss, ppda: m[s + 'ppda'], oppda: m[o + 'ppda'], tib: m[s + 'tib'], otib: m[o + 'tib'], pae: m[s + 'pae'], opae: m[o + 'pae'],
    sib: m[s + 'sib'], osib: m[o + 'sib'], pwa: m[s + 'pwa'], opwa: m[o + 'pwa'], xg: m[s + 'xg'], xga: m[o + 'xg'], xe: m.xgest === 1 ? 1 : 0,
  };
}
const TAC_COLS = 'id, league, kickoff, home_id, away_id, home_name, away_name, home_score, away_score, sty, hppda, appda, htib, atib, hpae, apae, hsib, asib, hpwa, apwa, hxg, axg, xgest';
async function apiTactics(env, tid) {
  const cs = curSeason(), ck = 'tac1:' + tid;
  const c = await kvGet(env, ck, HOUR);
  if (c) return json(c, 200, 300);
  const rows = (await env.DB.prepare('SELECT ' + TAC_COLS + ' FROM matches WHERE season=? AND completed=1 AND home_score IS NOT NULL AND (home_id=? OR away_id=?) ORDER BY kickoff').bind(cs, tid, tid).all()).results || [];
  if (!rows.length) return json({ error: 'not found' }, 404);
  const games = rows.map(m => tacRow(m, tid));
  // league averages (per team-match) for the domestic league this team plays in
  const dom = rows.map(m => m.league).find(l => LKEYS.has(l) && !l.startsWith('uefa.')) || null;
  let avg = null;
  if (dom) {
    const ak = 'taca1:' + dom;
    avg = await kvGet(env, ak, HOUR);
    if (!avg) {
      const a = await env.DB.prepare(`SELECT AVG(hppda + appda) / 2 ppda, COUNT(hppda) n, AVG(htib + atib) / 2.0 tib, AVG(hpae + apae) / 2.0 pae, AVG(hsib + asib) / 2.0 sib, AVG(hpwa + apwa) / 2.0 pwa, AVG(hxg + axg) / 2 xg
        FROM matches WHERE league=? AND season=? AND completed=1 AND tv=1`).bind(dom, cs).first();
      avg = { league: dom, n: a?.n || 0 };
      for (const k of ['ppda', 'tib', 'pae', 'sib', 'pwa', 'xg']) avg[k] = a && a[k] != null ? +(+a[k]).toFixed(3) : null;
      avg.xga = avg.xg; avg.poss = 50;
      await kvSet(env, ak, avg);
    }
  }
  const out = { team: tid, season: cs, league: dom, games, avg };
  await kvSet(env, ck, out);
  return json(out, 200, 300);
}

