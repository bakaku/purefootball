// ---------- v21: was a player's role in this match different from usual, and did he get the ball where it counts? ----------
// Compares this match with the player's other matches this season (all competitions, >= 30 min, with box-touch data).
// Counts are per 90 minutes; shares (of the team's box touches / xG) only use matches where he played >= 60 min.
const ROLE_MIN = 20, ROLE_BASE_MIN = 30, ROLE_SHARE_MIN = 60, ROLE_N = 5;
// sd floors keep a player with very steady numbers from getting huge z-scores out of tiny differences
const ROLE_FLOOR = { tch: 3, out: 3, tib: 1, sh: 0.6, xg: 0.12, tibS: 0.04, xgS: 0.08, ttib: 4, tpae: 4, txg: 0.3 };
function roleStat(vals, v, key) {
  const a = vals.filter(x => x != null && Number.isFinite(x));
  if (v == null || !Number.isFinite(v) || a.length < ROLE_N) return a.length ? { n: a.length, m: +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(3) } : null;
  const n = a.length, mean = a.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
  const sdf = Math.max(sd, ROLE_FLOOR[key] || 0);
  const below = a.filter(x => x < v).length, same = a.filter(x => x === v).length;
  return { n, m: +mean.toFixed(3), sd: +sd.toFixed(3), z: +((v - mean) / sdf).toFixed(2), zr: (v - mean) / sdf, pct: Math.round(100 * (below + same / 2) / n), lo: +Math.min(...a).toFixed(3), hi: +Math.max(...a).toFixed(3) };
}
function roleVerdict(c, b, t) {
  const z = k => b[k]?.zr, has = k => z(k) != null;
  if (!has('out') || !has('tib')) return ['few'];
  const v = [];
  const deep = z('out') >= 1;
  const lowBox = z('tib') <= -1 || (has('tibS') && z('tibS') <= -1);
  if (deep && lowBox) v.push('pulled');
  else if (deep) v.push('deepok');
  const tz = t?.ttib?.zr;
  if (tz != null && tz <= -1 && z('tib') <= -0.5) v.push('teamstarved');
  else if (!deep && lowBox && !(tz != null && tz <= -0.5)) v.push('notfound');
  if (has('xg') && z('xg') >= 1 && c.xg >= 0.4) v.push('chances');
  if (c.xg != null && c.xg >= 0.5 && c.g <= c.xg - 0.7) v.push('wasteful');
  if (c.xg != null && c.g - c.xg >= 0.8) v.push('clinical');
  if (has('tch') && z('tch') <= -1 && (!has('xg') || z('xg') <= -0.5) && !v.includes('teamstarved')) v.push('quiet');
  if (!v.length) v.push('normal');
  return v;
}
async function apiRole(env, id) {
  const m = await env.DB.prepare('SELECT id, league, season, kickoff, completed, home_id, away_id, home_score, away_score, hxg, axg, htib, atib, hpae, apae, htch, atch, hxsp, axsp, hxot, axot, xgest, detail, dv FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  if (!m.completed) return json({ id, ready: false, why: 'notdone' }, 200, 60);
  const ck = 'role1:' + id;
  const c0 = await kvGet(env, ck, 10 * MIN);
  if (c0) return json(c0, 200, 60);
  const cur = (await env.DB.prepare('SELECT p.player_id, p.team_id, p.name, p.pos, p.mins, p.goals, p.shots, x.tch, x.tib, x.xg, x.bcm, x.pae FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.match_id=?').bind(id).all()).results || [];
  const need = cur.filter(r => !r.pos).map(r => r.player_id), up = await usualPos(env, need);
  const players = cur.filter(r => (r.mins || 0) >= ROLE_MIN && posGroup(r.pos || up[r.player_id]) !== 'GK');
  if (!players.length || !players.some(r => r.tib != null)) {
    const out = { id, ready: false, why: 'pending' };
    return json(out, 200, 60);
  }
  const ids = players.map(r => r.player_id);
  const base = (await env.DB.prepare(`SELECT x.player_id, x.match_id, x.team_id, x.mins, x.tch, x.tib, x.xg, p.goals, p.shots, mm.home_id, mm.htib, mm.atib, mm.hxg, mm.axg
    FROM px x JOIN pstats p ON p.player_id=x.player_id AND p.match_id=x.match_id JOIN matches mm ON mm.id=x.match_id
    WHERE x.player_id IN (${ids.map(lit).join(',')}) AND x.season=? AND x.match_id<>? AND x.tib IS NOT NULL AND x.mins>=?`).bind(m.season, id, ROLE_BASE_MIN).all()).results || [];
  const tms = (await env.DB.prepare('SELECT id, home_id, away_id, htib, atib, hpae, apae, hxg, axg FROM matches WHERE season=? AND completed=1 AND id<>? AND htib IS NOT NULL AND (home_id IN (?, ?) OR away_id IN (?, ?))')
    .bind(m.season, id, m.home_id, m.away_id, m.home_id, m.away_id).all()).results || [];
  // the team's own numbers in a match row
  const side = (r, tid) => String(r.home_id) === String(tid) ? 'h' : 'a';
  const tnum = (r, tid) => { const s = side(r, tid); return { ttib: r[s + 'tib'], tpae: r[s + 'pae'], txg: r[s + 'xg'] }; };
  const team = {};
  for (const tid of [m.home_id, m.away_id]) {
    const c = tnum(m, tid);
    const rows = tms.filter(r => String(r.home_id) === String(tid) || String(r.away_id) === String(tid)).map(r => tnum(r, tid));
    team[tid] = { cur: c, n: rows.length };
    for (const k of ['ttib', 'tpae', 'txg']) team[tid][k] = roleStat(rows.map(r => r[k]), c[k], k);
  }
  // per-shot xG from the shot map (scaled to ESPN's team total, as on the xG tab)
  let detail = m.detail ? JSON.parse(m.detail) : null;
  // stored before v21: no periods / fouls yet, read the summary once (1 request)
  if (detail && !Array.isArray(detail.acts)) {
    try { const p = await refreshDetail(env, m); if (p) { detail = p.detail; m.detail = JSON.stringify(detail); } } catch (e) { /* split stays unavailable */ }
  }
  const X = xgTimeline(m, detail);
  const nameOf = {}, pinfo = {};
  for (const t of Object.values(detail?.teams || {})) for (const p of t.players || []) { nameOf[p.id] = p.name; pinfo[p.id] = p; }
  const halfOk = Array.isArray(detail?.acts) && Array.isArray(detail?.shots) && detail.shots.every(x => x.length >= 7);
  // minutes on the pitch in each half (stoppage time not counted, like the match minutes)
  const halfMins = p => { if (!p) return null; const a = p.st ? 0 : p.in; if (a == null) return null; const b = p.out ?? 90; return [Math.max(0, Math.min(b, 45) - Math.min(a, 45)), Math.max(0, Math.min(b, 90) - Math.max(a, 45))]; };
  const halves = nm => {
    const h = [0, 1].map(() => ({ sh: 0, sot: 0, g: 0, xg: 0, fc: 0, fw: 0, off: 0 }));
    detail.shots.forEach((sh, i) => { if (sh[5] !== nm || (sh[4] & 16) || sh[6] < 1 || sh[6] > 2) return; const o = h[sh[6] - 1]; o.sh++; if (sh[4] & 1) { o.g++; o.sot++; } else if (sh[4] & 32) o.sot++; o.xg += X ? X.pts[i][2] : 0; });
    for (const a of detail.acts) { if (a[3] !== nm || a[1] < 1 || a[1] > 2) continue; h[a[1] - 1][['', 'fc', 'fw', 'off'][a[2]]]++; }
    h.forEach(o => { o.xg = +o.xg.toFixed(2); });
    return h;
  };
  const per90 = (v, mins) => v == null || !mins ? null : v * 90 / mins;
  const out = [];
  for (const r of players) {
    const tid = r.team_id, s = side(m, tid), tt = { ttib: m[s + 'tib'], txg: m[s + 'xg'] };
    const g = r.goals || 0, mins = r.mins;
    const c = {
      mins, g, sh: r.shots || 0, tch: r.tch, tib: r.tib, out: r.tch != null && r.tib != null ? r.tch - r.tib : null, xg: r.xg, bcm: r.bcm, pae: r.pae,
      tibS: r.tib != null && tt.ttib > 0 && mins >= ROLE_SHARE_MIN ? r.tib / tt.ttib : null,
      xgS: r.xg != null && tt.txg > 0.05 && mins >= ROLE_SHARE_MIN ? r.xg / tt.txg : null,
    };
    const mine = base.filter(b => b.player_id === r.player_id);
    const b9 = k => mine.map(b => per90(k === 'out' ? (b.tch != null ? b.tch - b.tib : null) : k === 'sh' ? b.shots : b[k], b.mins));
    const share = (num, den) => mine.filter(b => b.mins >= ROLE_SHARE_MIN).map(b => { const ss = side(b, b.team_id), d = b[ss + den]; return b[num] != null && d > (den === 'xg' ? 0.05 : 0) ? b[num] / d : null; });
    const bs = {
      tch: roleStat(b9('tch'), per90(c.tch, mins), 'tch'), out: roleStat(b9('out'), per90(c.out, mins), 'out'), tib: roleStat(b9('tib'), per90(c.tib, mins), 'tib'),
      sh: roleStat(b9('sh'), per90(c.sh, mins), 'sh'), xg: roleStat(b9('xg'), per90(c.xg, mins), 'xg'),
      tibS: roleStat(share('tib', 'tib'), c.tibS, 'tibS'), xgS: roleStat(share('xg', 'xg'), c.xgS, 'xgS'),
    };
    for (const k of ['tibS', 'xgS']) if (c[k] != null) c[k] = +c[k].toFixed(3);
    const nm = nameOf[r.player_id] || r.name;
    const shots = X ? X.pts.filter(p => p[4] && p[4] === nm && !(p[3] & 16)).map(p => [p[0], p[2], p[3]]).sort((a, b) => b[1] - a[1]) : [];
    const hm = halfMins(pinfo[r.player_id]);
    out.push({ half: halfOk ? halves(nm) : null, hmins: hm, pid: r.player_id, name: r.name, team: tid, pos: r.pos || up[r.player_id] || null, grp: posGroup(r.pos || up[r.player_id]), n: mine.length, c, b: bs, shots, v: roleVerdict(c, bs, team[tid]) });
  }
  out.sort((a, b) => (a.team === m.home_id ? 0 : 1) - (b.team === m.home_id ? 0 : 1) || b.c.mins - a.c.mins);
  // raw z-scores were only for the verdicts
  for (const p of out) for (const k in p.b) if (p.b[k]) delete p.b[k].zr;
  for (const tid in team) for (const k of ['ttib', 'tpae', 'txg']) if (team[tid][k]) delete team[tid][k].zr;
  const res = { id, ready: true, season: m.season, team, players: out, shotsOk: !!X, halfOk, xgE: m.xgest === 1 ? 1 : 0 };
  await kvSet(env, ck, res);
  return json(res, 200, 60);
}

// ---------- v21: pre / post-match reports (ESPN team news feeds; headlines + summary + link only) ----------
function newsPick(m, arts) {
  const k = Date.parse(m.kickoff), out = [];
  for (const a of arts || []) {
    const t = Date.parse(a.published);
    if (!(t >= k - 3 * DAY && t <= k + 4 * DAY)) continue; // older "both teams" pieces were mostly unrelated (cup draws, rankings)
    const cats = a.categories || [];
    const teams = new Set(cats.filter(c => c.type === 'team').map(c => String(c.teamId ?? c.team?.id)));
    const ev = cats.some(c => c.type === 'event' && String(c.eventId ?? c.event?.id) === String(m.id));
    if (!ev && !(teams.has(String(m.home_id)) && teams.has(String(m.away_id)))) continue;
    const u = a.links?.web?.href;
    out.push({
      id: String(a.id ?? a.headline), ty: String(a.type || ''), h: String(a.headline || '').slice(0, 220), d: String(a.description || '').slice(0, 400), at: a.published,
      u: typeof u === 'string' && /^https:\/\//.test(u) ? u : null, ev: ev ? 1 : 0,
      ath: cats.filter(c => c.type === 'athlete').map(c => c.description || c.athlete?.description).filter(Boolean).slice(0, 8),
    });
  }
  return out;
}
async function newsFetch(env, m, prev) {
  const feeds = await Promise.all([m.home_id, m.away_id].map(t => espn(ESPN + m.league + '/news?team=' + t + '&limit=50').catch(() => null)));
  if (feeds.every(f => !f)) throw new Error('news feed');
  const k = Date.parse(m.kickoff), keep = x => { const t = Date.parse(x.at); return t >= k - 3 * DAY && t <= k + 4 * DAY; };
  const by = new Map((prev || []).filter(keep).map(x => [x.id, x]));
  for (const f of feeds) for (const x of newsPick(m, f?.articles)) by.set(x.id, x);
  return [...by.values()].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(-30);
}
async function apiNews(env, id) {
  const m = await env.DB.prepare('SELECT id, league, kickoff, completed, home_id, away_id FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const now = Date.now(), k = Date.parse(m.kickoff), key = 'nws1:' + id;
  const c = await kvGet(env, key);
  if (c && (c.final || now - c.at < HOUR)) return json(c, 200, 300);
  // ESPN's team feeds only reach back about a week: nothing to find for older matches we never archived
  if (!c && now > k + 7 * DAY) return json({ at: now, final: true, items: [], late: 1 }, 200, 3600);
  if (now < k - 6 * DAY) return json({ at: now, items: [], early: 1 }, 200, 600);
  let items;
  try { items = await newsFetch(env, m, c?.items); }
  catch (e) { return json(c || { at: now, items: [], err: 1 }, 200, 60); }
  const fin = !!m.completed && now > k + 36 * HOUR;
  const v = { at: now, final: fin, items };
  await kvSet(env, key, v);
  if (fin) await env.DB.prepare('UPDATE matches SET nws=1 WHERE id=?').bind(id).run();
  return json(v, 200, 300);
}
async function tickNews(env, now) {
  const r = await env.DB.prepare('SELECT id, league, kickoff, completed, home_id, away_id FROM matches WHERE completed=1 AND nws IS NULL AND kickoff>=? AND kickoff<=? ORDER BY kickoff DESC LIMIT 3')
    .bind(iso(now - 6 * DAY), iso(now - 36 * HOUR)).all();
  for (const m of r.results || []) {
    const key = 'nws1:' + m.id, c = await kvGet(env, key);
    let items;
    try { items = await newsFetch(env, m, c?.items); } catch (e) { continue; }
    await kvSet(env, key, { at: now, final: true, items });
    await env.DB.prepare('UPDATE matches SET nws=1 WHERE id=?').bind(m.id).run();
  }
}

