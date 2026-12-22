// ---------- backup xG: our own estimate when ESPN has none ----------
// Shot by shot from the commentary (position, header, penalty, free kick; see shotXg), then added up per team and per player.
// matches.xgest: NULL = ESPN's xG or not looked at yet, 1 = our estimate, 2 = no usable shot data,
// 3 = ESPN's own player xG added up (within 0.02 of its team xG in 89% of 1,054 team-matches), so not marked as an estimate.
// px.xe: NULL = ESPN's row, 1 = ESPN's row with our xG, 2 = a row that only holds our xG (no touches, passes ...).
const XGE_WAIT = 8 * HOUR; // after kickoff: gives the hourly fill about six hours to bring ESPN's number first
const XGE_RETRY = 7 * DAY; // ESPN is asked again once a day this long, so a short outage heals itself
// ESPN counts more second balls as set plays than the commentary says, and its xA runs a little below the shots' xG
const XGE_SP = 1.76, XGE_XA = 0.92;
function estimateXg(detail) {
  const shots = detail?.shots;
  if (!Array.isArray(shots)) return null;
  const st = {}; for (const s of detail.stats || []) st[s.k] = [parseFloat(s.h), parseFloat(s.a)];
  const t = [0, 0], sp = [0, 0], n = [0, 0], p = {}, as = {};
  for (const s of shots) {
    if (s[4] & 16) continue; // own goals are nobody's shot
    const v = shotXg(s[2], s[3], s[4]);
    n[s[1]]++; t[s[1]] += v; if ((s[4] & 8) && !(s[4] & 4)) sp[s[1]] += v;
    if (s[5]) { const k = s[1] + '|' + s[5]; p[k] = (p[k] || 0) + v; }
    if (s[7]) { const k = s[1] + '|' + s[7]; as[k] = (as[k] || 0) + v; }
  }
  // the commentary must hold (nearly) every shot in the match stats, otherwise the sum is too low
  const tot = st.totalShots;
  if (tot && tot.every(Number.isFinite)) { if (n[0] + n[1] < 0.8 * (tot[0] + tot[1])) return null; }
  else if (!(n[0] + n[1])) return null;
  const r3 = v => +v.toFixed(3);
  return {
    t: t.map(r3), sp: sp.map((v, i) => r3(Math.min(v * XGE_SP, t[i]))),
    of: (side, name) => r3(p[side + '|' + name] || 0),
    // xA = the xG of the shots a player set up; null when the stored rows have no passer names
    xa: (side, name) => detail.sv >= 1 ? r3((as[side + '|' + name] || 0) * XGE_XA) : null,
  };
}
const sideOf = (detail, tid) => String(detail?.teams?.away?.id) === String(tid) ? 1 : 0;
// fill in player xG when ESPN's answer has none although shots were taken; returns true if it did
function estimatePx(detail, rows) {
  if (rows.some(([, , o]) => o.xg > 0)) return false;
  const e = estimateXg(detail);
  if (!e || !(e.t[0] + e.t[1] > 0)) return false;
  for (const [tid, p, o] of rows) {
    const s = sideOf(detail, tid);
    o.xg = p.s?.shots === 0 ? 0 : e.of(s, p.name); // the shot count tells two namesakes apart
    if (!(o.xa > 0)) o.xa = e.xa(s, p.name) ?? o.xa;
  }
  return true;
}
async function tickXgEst(env, now) {
  const cur = seasonStart(curSeason(new Date(now)));
  const daily = new Date(now).getUTCHours() === 5 && new Date(now).getUTCMinutes() === 11, first = !(await kvGet(env, 'xgsum:1'));
  // estimated, but ESPN's player xG is there (or came later): work the match out again from those
  if (daily || first) {
    await env.DB.prepare('UPDATE matches SET hxg=NULL, axg=NULL, hxsp=NULL, axsp=NULL, xgest=NULL WHERE xgest=1 AND kickoff>=? AND EXISTS (SELECT 1 FROM pstats p JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.match_id=matches.id AND x.xg>0 AND x.xe IS NULL)')
      .bind(first ? cur : iso(now - XGE_RETRY)).run();
    if (first) await kvSet(env, 'xgsum:1', { at: now });
  }
  if (daily) await env.DB.prepare('UPDATE matches SET xgst=NULL, xgfail=0 WHERE xgest IN (1,3) AND xgst IN (2,3) AND kickoff>=?').bind(iso(now - XGE_RETRY)).run();
  const q = (await env.DB.prepare(`SELECT id, league, season, kickoff, ext, detail FROM matches WHERE completed=1 AND hxg IS NULL AND xgest IS NULL AND detail_state='final'
    AND kickoff>=? AND (kickoff<? OR (xgst IN (2,3) AND kickoff<?)) ORDER BY kickoff DESC LIMIT 4`).bind(cur, iso(now - XGE_WAIT), iso(now - 3 * HOUR)).all()).results || [];
  const stmts = [];
  for (const m of q) {
    let d = m.detail ? JSON.parse(m.detail) : null;
    // stored before the parser kept passers and shot details: read the summary once more (1 request)
    if (d && !(d.sv >= 1)) { try { d = (await refreshDetail(env, m))?.detail || d; } catch (e) { /* use what we have */ } }
    const e = estimateXg(d), list = extList(d);
    // ESPN sometimes leaves out the team xG but has every shooter's: their sum is ESPN's team number
    const px = {};
    if (list.length) for (const r of (await env.DB.prepare('SELECT player_id, xg FROM px WHERE match_id=? AND xe IS NULL AND player_id IN (' + list.map(([, p]) => lit(p.id)).join(',') + ')').bind(m.id).all()).results || []) px[r.player_id] = r.xg;
    const has = Object.values(px).some(x => x > 0);
    if (has && list.every(([, p]) => !(p.s?.shots > 0) || px[p.id] != null)) {
      const t = [0, 0]; for (const [tid, p] of list) t[sideOf(d, tid)] += px[p.id] || 0;
      const sp = i => e ? Math.min(e.sp[i], +t[i].toFixed(3)) : null;
      stmts.push(env.DB.prepare('UPDATE matches SET hxg=?, axg=?, hxsp=?, axsp=?, xgest=3 WHERE id=? AND hxg IS NULL').bind(+t[0].toFixed(3), +t[1].toFixed(3), sp(0), sp(1), m.id));
      continue;
    }
    if (!e) { stmts.push(env.DB.prepare('UPDATE matches SET xgest=2 WHERE id=?').bind(m.id)); continue; }
    stmts.push(env.DB.prepare('UPDATE matches SET hxg=?, axg=?, hxsp=?, axsp=?, xgest=1 WHERE id=? AND hxg IS NULL').bind(e.t[0], e.t[1], e.sp[0], e.sp[1], m.id));
    // player rows: leave them alone when ESPN did give player xG; otherwise fill ours in (xe 1) or add xG-only rows (xe 2)
    if (has) continue;
    const rows = list.map(([tid, p]) => '(' + [p.id, m.id, m.season, tid, m.kickoff, p.pos === 'SUB' ? null : (p.pos || null), p.s?.mins || 0, p.s?.shots === 0 ? 0 : e.of(sideOf(d, tid), p.name), e.xa(sideOf(d, tid), p.name), 2].map(lit).join(',') + ')');
    if (rows.length) stmts.push(env.DB.prepare('INSERT INTO px(player_id, match_id, season, team_id, kickoff, pos, mins, xg, xa, xe) VALUES ' + rows.join(',')
      + ' ON CONFLICT(player_id, match_id) DO UPDATE SET xg=excluded.xg, xa=CASE WHEN px.xa>0 THEN px.xa ELSE COALESCE(excluded.xa, px.xa) END, xe=COALESCE(px.xe, 1)'));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return q.length;
}
