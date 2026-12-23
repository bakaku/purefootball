// The fill key is the Worker secret FILL_KEY (any long random string). Without it /api/fill is closed.
const sha256hex = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
async function fillAuth(req, env) {
  const k = req.headers.get('x-fill-key') || '';
  if (!k || !env.FILL_KEY || String(env.FILL_KEY).length < 16) return false;
  return (await sha256hex(k)) === (await sha256hex(String(env.FILL_KEY)));
}
async function fillReset(env, now) {
  if (await kvGet(env, 'fillreset:1')) return;
  const cs = curSeason(new Date(now));
  await env.DB.batch([
    env.DB.prepare("UPDATE matches SET ext=NULL, ext_fail=0, ext_try=NULL WHERE (ext=3 OR ext_fail>0) AND kickoff>=?").bind(seasonStart(cs - 1)),
    env.DB.prepare('UPDATE matches SET xgst=NULL, xgfail=0 WHERE xgst=3'),
  ]);
  await kvSet(env, 'fillreset:1', { at: now });
}
async function apiFillTodo(env, u) {
  const now = Date.now(), cs = curSeason(new Date(now));
  await fillReset(env, now);
  const n = clamp(+u.searchParams.get('n') || 6, 1, 20);
  const pm = (await env.DB.prepare("SELECT id, league, detail FROM matches WHERE ext IS NULL AND detail_state='final' AND kickoff>=? AND COALESCE(ext_try,0)<? ORDER BY kickoff DESC LIMIT ?").bind(seasonStart(cs - 1), now - 20 * MIN, n).all()).results || [];
  if (pm.length < n) pm.push(...((await env.DB.prepare("SELECT id, league, detail FROM matches WHERE ext=1 AND xv IS NULL AND kickoff>=? AND COALESCE(ext_try,0)<? ORDER BY kickoff DESC LIMIT ?").bind(seasonStart(cs - 1), now - 20 * MIN, n - pm.length).all()).results || []));
  const xm = (await env.DB.prepare('SELECT id, league, home_id, away_id FROM matches WHERE xgst IS NULL AND completed=1 ORDER BY kickoff DESC LIMIT ?').bind(n * 2).all()).results || [];
  if (xm.length < n * 2) xm.push(...((await env.DB.prepare('SELECT id, league, home_id, away_id FROM matches WHERE xgst=1 AND tv IS NULL AND kickoff>=? ORDER BY kickoff DESC LIMIT ?').bind(seasonStart(cs - 1), n * 2 - xm.length).all()).results || []));
  return json({
    core: CORE, pxKeys: Object.keys(PXMAP), xgKeys: XG_KEYS,
    px: pm.map(m => ({ id: m.id, league: m.league, list: extList(m.detail ? JSON.parse(m.detail) : null).map(([tid, p]) => [tid, p.id]) })),
    xg: xm.map(m => ({ id: m.id, league: m.league, h: m.home_id, a: m.away_id })),
  }, 200, 0);
}
async function apiFill(env, req) {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405, 0);
  const now = Date.now();
  const body = await req.json();
  const stmts = [], out = { px: [], xg: [] };
  for (const it of (body.px || []).slice(0, 20)) {
    const m = await env.DB.prepare("SELECT id, league, kickoff, season, detail, ext, ext_fail, xv FROM matches WHERE id=? AND detail_state='final'").bind(String(it.id)).first();
    const refill = m && m.ext === 1 && m.xv == null;
    if (!m || (m.ext != null && !refill)) { out.px.push([it.id, 'skip']); continue; }
    const list = extList(m.detail ? JSON.parse(m.detail) : null);
    const st = it.stats || {};
    const res = list.map(([tid, p]) => {
      const raw = st[tid + '|' + p.id];
      if (!raw || typeof raw !== 'object') return null;
      const o = {};
      for (const [k, v] of Object.entries(raw)) if (PXMAP[k] && v != null && Number.isFinite(+v)) o[PXMAP[k]] = Number(v);
      return [tid, p, o];
    });
    const ext = list.length ? extBuild(env, m, list, res, JSON.parse(m.detail)) : { state: 2 };
    if (refill) {
      // stored before v21: keep the old rows unless the new answer is complete; never retry forever
      stmts.push(env.DB.prepare('UPDATE matches SET xv=?, ext_try=? WHERE id=?').bind(ext.state === 1 ? 1 : ext.state === 2 ? 2 : 0, now, m.id));
      if (ext.state === 1 && ext.stmt) stmts.push(ext.stmt);
      out.px.push([m.id, ext.state === 1 ? 1 : 'refill-' + (ext.state ?? 'fail'), ext.ok ?? 0, ext.total ?? 0]);
      continue;
    }
    const fails = ext.state == null ? (m.ext_fail || 0) + 1 : 0;
    stmts.push(env.DB.prepare('UPDATE matches SET ext=?, ext_try=?, ext_fail=?, xv=? WHERE id=?').bind(ext.state ?? (fails >= 5 ? 3 : null), now, fails, ext.state === 1 ? 1 : null, m.id));
    if (ext.stmt) stmts.push(ext.stmt);
    out.px.push([m.id, ext.state ?? null, ext.ok ?? 0, ext.total ?? 0]);
  }
  for (const it of (body.xg || []).slice(0, 40)) {
    const m = await env.DB.prepare('SELECT id, xgst, xgfail, tv FROM matches WHERE id=? AND completed=1').bind(String(it.id)).first();
    const tref = m && m.xgst === 1 && m.tv == null;
    if (!m || (m.xgst != null && !tref)) { out.xg.push([it.id, 'skip']); continue; }
    if (tref && !(it.h && it.a)) { stmts.push(env.DB.prepare('UPDATE matches SET tv=0 WHERE id=?').bind(m.id)); out.xg.push([m.id, 'fail']); continue; }
    if (it.h && it.a) { stmts.push(xgStmt(env, m.id, it.h, it.a)); out.xg.push([m.id, 'ok']); }
    else { const f = (m.xgfail || 0) + 1; stmts.push(env.DB.prepare('UPDATE matches SET xgfail=?, xgst=? WHERE id=?').bind(f, f >= 5 ? 3 : null, m.id)); out.xg.push([m.id, 'fail']); }
  }
  // new detailed stats: let the percentile pools and position norms rebuild, at most once an hour while a fill runs
  if (out.px.some(x => x[1] === 1)) { const cs = curSeason(new Date(now)); stmts.push(env.DB.prepare('DELETE FROM kv WHERE k IN (?, ?) AND t<?').bind('pxdist:' + cs, 'pxnorm:' + cs, now - HOUR)); }
  if (stmts.length) await env.DB.batch(stmts);
  await kvSet(env, 'fill:last', { at: now, px: out.px.length, xg: out.xg.length });
  return json(out, 200, 0);
}
async function apiStatus(env) {
  const a = await env.DB.prepare("SELECT COUNT(*) n, SUM(completed) done, SUM(CASE WHEN detail_state='final' THEN 1 ELSE 0 END) det, SUM(CASE WHEN detail_state='gave_up' THEN 1 ELSE 0 END) gu FROM matches WHERE season=?").bind(curSeason()).first();
  const j = await env.DB.prepare('SELECT COUNT(*) n, SUM(CASE WHEN due<=? THEN 1 ELSE 0 END) pending FROM jobs').bind(Date.now()).first();
  const cs = curSeason();
  const x = (await env.DB.prepare("SELECT season, COALESCE(ext,-1) ext, COUNT(*) n FROM matches WHERE completed=1 AND detail_state='final' AND season>=? GROUP BY season, COALESCE(ext,-1)").bind(cs - 1).all()).results || [];
  const ext = {};
  for (const r of x) { const o = ext[r.season] ??= { todo: 0, stored: 0, none: 0, gaveUp: 0 }; o[{ '-1': 'todo', 1: 'stored', 2: 'none', 3: 'gaveUp' }[r.ext] || 'todo'] += r.n; }
  const rf = await env.DB.prepare("SELECT SUM(CASE WHEN ext=1 AND xv IS NULL THEN 1 ELSE 0 END) px, SUM(CASE WHEN xgst=1 AND tv IS NULL THEN 1 ELSE 0 END) tm FROM matches WHERE kickoff>=?").bind(seasonStart(cs - 1)).first();
  return json({ ghDispatch: await kvGet(env, 'gh:last'), injuries: Object.fromEntries(await Promise.all(INJ_SRC.map(async S => [S.k, { last: await kvGet(env, S.kv + ':try'), players: (await kvGet(env, S.kv, INJ_FRESH))?.list.length ?? null }]))), roleRefill: { playersTodo: rf?.px || 0, teamsTodo: rf?.tm || 0 }, detailed: ext, extLast: await kvGet(env, 'ext:last'), coreHdr: await kvGet(env, 'core:hdr'), fillLast: await kvGet(env, 'fill:last'), tickErr: await kvGet(env, 'tick:err'), season: curSeason(), matches: a.n, completed: a.done || 0, withDetails: a.det || 0, detailsGaveUp: a.gu || 0, monthJobs: j.n, monthJobsPending: j.pending || 0, oldSeasons: await kvGet(env, 'old:prog') }, 200, 10);
}

