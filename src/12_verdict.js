// ---------- plain-language match verdict: player of the match, best of the other side, worst on the pitch, performance tags, and was the result fair ----------
// Everything comes from the same match rating shown elsewhere; this only picks the players and the numbers that explain the pick.
const VD_VER = 'vd2:';
const VD_SEL = 'p.match_id, p.player_id, p.team_id, p.name, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.yc, p.rc, p.saves, p.conc, p.og';
// Blame points for one player: only things he did himself. Goals conceded and the result are team matters, so they don't count.
function dragScore(r, grp, parts, penMiss) {
  const n = v => +v || 0, w = [];
  const add = (k, pts, a, b) => { if (pts > 0) w.push([k, +pts.toFixed(2), a ?? null, b ?? null]); };
  add('red', 1.6 * n(r.rc));
  add('og', 1.5 * n(r.og), n(r.og));
  add('pen', 1.2 * penMiss, penMiss);
  if (r.hasx) {
    if (grp === 'GK') add('leak', n(r.gp) <= -0.6 ? 1.3 * -n(r.gp) : 0, +(-n(r.gp)).toFixed(1), n(r.conc));
    else {
      const miss = n(r.xg) - n(r.goals);
      // a missed penalty is already in his xG (0.76): don't blame him twice
      const big = Math.max(0, n(r.bcm) - penMiss);
      add('waste', Math.max(0, miss - 0.76 * penMiss - 0.45) * 1.5 + (n(r.goals) ? 0 : 0.4 * big), +n(r.xg).toFixed(2), n(r.goals));
    }
    add('tov', Math.max(0, n(r.tov) - 2) * 0.2, n(r.tov));
    const d = n(r.dw) + n(r.dl);
    if (d >= 6) add('duel', Math.max(0, n(r.dl) - n(r.dw) - 2) * 0.12, n(r.dw), d);
    // keepers launch long balls on purpose, so their pass accuracy says little
    if (grp !== 'GK' && n(r.pas) >= 15) add('pass', Math.max(0, (n(r.pas) - n(r.pasa)) - 0.28 * n(r.pas)) * 0.12, n(r.pasa), n(r.pas));
    // barely involved for a long time on the pitch
    if (grp !== 'GK' && n(r.mins) >= 60 && r.tch != null) add('quiet', Math.max(0, 28 - n(r.tch) * 90 / n(r.mins)) * 0.06 , n(r.tch), n(r.mins));
  }
  let s = w.reduce((a, x) => a + x[1], 0);
  // his own rating without the team terms: a good game overall outweighs one mistake
  const own = Object.entries(parts).reduce((a, [k, v]) => a + (k === 'result' || k === 'back' || k === 'base' ? 0 : v), 0);
  if (grp !== 'GK') s += 0.8 * (0.6 - own);
  return { s: +s.toFixed(2), w: w.sort((a, b) => b[1] - a[1]) };
}
// what lifted a player's rating, biggest first: [theme, points, the raw numbers behind it]
function praise(r, grp, parts, deciding) {
  const n = v => +v || 0, out = [];
  const add = (k, pts, ...a) => { if (pts > 0.05) out.push([k, +pts.toFixed(2), ...a]); };
  if (n(r.goals)) add('goals', parts.goals, n(r.goals), deciding ? 1 : 0);
  if (n(r.assists)) add('assists', parts.assists, n(r.assists));
  if (grp === 'GK') { if (n(r.saves)) add('saves', parts.keep, n(r.saves), r.hasx ? +n(r.gp).toFixed(1) : null); if (!n(r.conc) && parts.back > 0) add('clean', parts.back); }
  else {
    if (r.hasx && n(r.kp)) add('create', parts.create, n(r.kp), n(r.bcc));
    if (r.hasx && n(r.drb) >= 2) add('dribble', parts.dribble, n(r.drb), n(r.drt));
    if (n(r.tkw) + n(r.itc) + n(r.clr) + n(r.blk) >= 3) add('defend', parts.defend, n(r.tk), n(r.itc), n(r.clr), n(r.blk));
    if (parts.back > 0 && grp === 'DEF') add('clean', parts.back);
    if (r.hasx && n(r.dw) >= 5 && n(r.dw) > n(r.dl)) add('duels', parts.duels, n(r.dw), n(r.dw) + n(r.dl));
    if (n(r.sot)) add('shots', parts.shots, n(r.shots), n(r.sot));
  }
  if (r.hasx && n(r.pas) >= 30) add('pass', parts.pass, n(r.pasa), n(r.pas));
  // goals and assists come first: that is what a reader looks for
  const top = k => k === 'goals' ? 2 : k === 'assists' ? 1 : 0;
  return out.sort((a, b) => top(b[0]) - top(a[0]) || b[1] - a[1]).slice(0, 3);
}
// performance tags in the words fans use; each carries the number that earned it: [tag, good, weight, reason]
// thresholds are set so that a tag marks roughly the top few percent of performances
function tagsOf(r, grp, dec, penMiss) {
  const n = v => +v || 0, out = [], add = (k, good, w, why) => out.push([k, good, +w.toFixed(2), why]);
  const g = n(r.goals), a = n(r.assists), mins = n(r.mins), gk = grp === 'GK', mine = dec && dec.pid === r.player_id;
  if (g >= 3) add('hat', 1, 5, ['goals', 0, g, 0]); else if (g === 2) add('brace', 1, 3.5, ['goals', 0, g, 0]);
  if (mine) add(dec.late ? (dec.eq ? 'lateeq' : 'late') : 'winner', 1, dec.late ? 3.6 : dec.eq ? 0 : 2.4, ['when', 0, dec.min]);
  if (a >= 2) add('assist', 1, 3, ['assists', 0, a]);
  if (!r.starter && g + a > 0) add('supersub', 1, 2.6, ['sub', 0, mins, g, a]);
  if (n(r.rc)) add('red', 0, 4, ['red', 0]);
  if (n(r.og)) add('og', 0, 3.5, ['og', 0, n(r.og)]);
  if (penMiss) add('penmiss', 0, 3, ['pen', 0, penMiss]);
  if (!r.hasx) return out;
  if (gk) {
    if (n(r.gp) >= 0.8 && n(r.saves) >= 3) add('wall', 1, 2 + n(r.gp), ['saves', 0, n(r.saves), +n(r.gp).toFixed(1)]);
    if (n(r.gp) <= -0.8) add('shaky', 0, 1.5 - n(r.gp), ['leak', 0, +(-n(r.gp)).toFixed(1), n(r.conc)]);
    return out;
  }
  const df = n(r.tkw) + n(r.itc) + n(r.clr) + n(r.blk), win = n(r.tkw) + n(r.itc), du = n(r.dw) + n(r.dl);
  if (n(r.kp) >= 4 || n(r.bcc) >= 2) add('maker', 1, 1 + 0.3 * n(r.kp) + 0.5 * n(r.bcc), ['create', 0, n(r.kp), n(r.bcc)]);
  if (n(r.drb) >= 4 && n(r.drb) >= 0.5 * n(r.drt)) add('dribbler', 1, 0.4 * n(r.drb), ['dribble', 0, n(r.drb), n(r.drt)]);
  if (grp === 'DEF' && df >= 12) add('rock', 1, 0.14 * df, ['defend', 0, n(r.tk), n(r.itc), n(r.clr), n(r.blk)]);
  else if (win >= 6) add('winnerball', 1, 0.3 * win, ['defend', 0, n(r.tk), n(r.itc), 0, 0]);
  if (n(r.pas) >= 70 && n(r.pasa) >= 0.93 * n(r.pas)) add('passer', 1, 1.2, ['pass', 0, n(r.pasa), n(r.pas)]);
  if (n(r.dw) >= 9 && n(r.dw) >= 0.65 * du) add('duelist', 1, 0.17 * n(r.dw), ['duels', 0, n(r.dw), du]);
  const big = Math.max(0, n(r.bcm) - penMiss), miss = n(r.xg) - g - 0.76 * penMiss;
  if (miss >= 0.6 || (big >= 2 && g === 0)) add('wasteful', 0, 1 + 1.5 * Math.max(0, miss), ['waste', 0, +n(r.xg).toFixed(2), g, big]);
  if (mins >= 60 && r.tch != null && n(r.tch) * 90 / mins < 22 && !g && !a) add('ghost', 0, 1 + 0.08 * (22 - n(r.tch) * 90 / mins), ['quiet', 0, n(r.tch), mins]);
  if (n(r.tov) >= 6) add('careless', 0, 0.3 * n(r.tov), ['tov', 0, n(r.tov)]);
  if (n(r.pas) >= 20 && n(r.pasa) < 0.6 * n(r.pas)) add('misser', 0, 1 + 3 * (0.6 - n(r.pasa) / n(r.pas)), ['pass', 0, n(r.pasa), n(r.pas)]);
  if (du >= 10 && n(r.dw) <= 0.25 * du) add('bullied', 0, 1 + 0.1 * (n(r.dl) - n(r.dw)), ['duel', 0, n(r.dw), du]);
  return out;
}
// the goal that settled it: who, minute, and whether it came in the last minutes. After a draw: a last-minute equaliser
// (only when the goal events add up to the score)
function decider(m, detail) {
  const g = (detail?.events || []).filter(e => !e.so && /goal/i.test(e.t || '') || (!e.so && /penalty - scored/i.test(e.t || '')));
  const hs = m.home_score, as = m.away_score;
  if (g.length !== hs + as || !g.length) return null;
  const of = (e, eq) => { const t = evMin(e?.m), pid = e && !/own/i.test(e.t) ? String(e.pid?.[0] ?? '') : ''; return pid && t ? { pid, min: String(e.m).replace(/'/g, ''), late: t.b >= 88, eq } : null; };
  if (hs === as) {
    const at = e => { const t = evMin(e.m); return t ? t.b * 100 + t.x : -1; };
    const d = of(g.map((e, i) => [e, i]).sort((a, b) => at(a[0]) - at(b[0]) || a[1] - b[1]).pop()[0], 1);
    return d && d.late ? d : null;
  }
  const win = hs > as ? String(m.home_id) : String(m.away_id), need = Math.min(hs, as) + 1;
  const mine = g.filter(e => String(e.team) === win);
  if (mine.length !== Math.max(hs, as)) return null; // own goals credited to the other side: don't guess
  return of(mine[need - 1], 0);
}
function verdictOf(m, rows, up, detail) {
  const H = String(m.home_id), A = String(m.away_id);
  const so = m.home_so != null && m.away_so != null && m.home_so !== m.away_so;
  const win = m.home_score > m.away_score ? H : m.home_score < m.away_score ? A : so ? (m.home_so > m.away_so ? H : A) : null;
  const dec = decider(m, detail);
  const pm = {};
  for (const e of detail?.events || []) if (!e.so && /penalty/i.test(e.t || '') && /miss|saved/i.test(e.t || '') && e.pid?.[0]) pm[e.pid[0]] = (pm[e.pid[0]] || 0) + 1;
  const ps = [];
  for (const r0 of rows) {
    const r = { ...r0, home_id: m.home_id, home_score: m.home_score, away_score: m.away_score };
    const grp = posGroup(r.pos || up[r.player_id]), parts = ratingParts(r, grp);
    if (!parts && !r.rc && !r.og) continue;
    const mp = pm[r.player_id] || 0, v = parts ? matchRating(r, grp) : null;
    // a good game overall outweighs small flaws; sendings-off, own goals, missed penalties and wasted chances always show
    const tags = tagsOf(r, grp, dec, mp).filter(t => t[1] || !['careless', 'misser', 'bullied', 'ghost'].includes(t[0]) || v == null || v < 7);
    ps.push({ r, grp, parts, v, tags, d: parts ? dragScore(r, grp, parts, mp) : null });
  }
  const rated = ps.filter(p => p.parts);
  if (!rated.length) return null;
  const better = (a, b) => b.v - a.v || (b.r.goals + b.r.assists) - (a.r.goals + a.r.assists) || b.r.mins - a.r.mins || (a.r.player_id < b.r.player_id ? -1 : 1);
  const sorted = rated.slice().sort(better), team = p => String(p.r.team_id);
  const base = p => ({ pid: p.r.player_id, name: p.r.name, team: team(p), grp: p.grp, mins: p.r.mins, v: p.v, sub: p.r.starter ? 0 : 1, tags: p.tags.slice().sort((a, b) => b[2] - a[2]) });
  // player of the match: the highest rating on the pitch, whoever won. Then the best player of the other side.
  const best = sorted[0], other = sorted.find(p => team(p) !== team(best));
  const full = rated.some(p => p.r.hasx);
  // worst on the pitch: the lowest mark for things he did himself, 30+ minutes unless he was sent off or scored an own goal
  let worst = null;
  if (full || rows.some(r => r.rc || r.og)) {
    const c = rated.filter(p => p !== best && p !== other && (p.r.mins >= 30 || p.r.rc || p.r.og) && p.v < VD_WORST_MAX && p.d.w.reduce((a, w) => a + w[1], 0) >= 0.5 && p.d.s >= VD_DRAG_MIN)
      .sort((a, b) => b.d.s - a.d.s || a.v - b.v || (a.r.player_id < b.r.player_id ? -1 : 1));
    if (c.length) worst = { ...base(c[0]), s: c[0].d.s, why: c[0].d.w.slice(0, 3) };
    else if (full) { // nobody made a glaring mistake: name the lowest rating and say that is all it is
      const l = sorted.filter(p => p !== best && p !== other && p.r.mins >= 45).pop();
      if (l) worst = { ...base(l), s: l.d.s, soft: 1, why: l.d.w.slice(0, 2) };
    }
  }
  const card = p => p && { ...base(p), why: praise(p.r, p.grp, p.parts, dec && dec.pid === p.r.player_id && !dec.eq) };
  // everyone else who earned a tag, strongest first, at most six a side
  const head = new Set([best, other].filter(Boolean).map(p => p.r.player_id).concat(worst ? [worst.pid] : []));
  const more = [], cnt = {};
  for (const p of ps.filter(p => p.tags.length && !head.has(p.r.player_id)).sort((a, b) => Math.max(...b.tags.map(t => t[2])) - Math.max(...a.tags.map(t => t[2])) || (a.r.player_id < b.r.player_id ? -1 : 1)))
    if ((cnt[team(p)] = (cnt[team(p)] || 0) + 1) <= 6) more.push(base(p));
  // was the result fair? chance of each result from the quality of the shots
  const X = xgTimeline(m, detail);
  const fair = X && X.pts.length ? { xg: X.tot, wdl: X.wdl } : null;
  const reds = (detail?.events || []).filter(e => /red card/i.test(e.t || '') && e.team).map(e => [String(e.team), String(e.m || '')]);
  return { id: String(m.id), win, reds, so: so ? 1 : 0, full, best: card(best), other: other ? card(other) : null, worst, more, fair };
}
const VD_WORST_MAX = 6.5;
const VD_DRAG_MIN = 1.3;
const VD_MATCH = 'id, league, kickoff, stage, completed, home_id, home_name, away_id, away_name, home_score, away_score, home_so, away_so, hxg, axg, detail';
// verdicts for finished matches; at most `cap` are computed per request, the rest are reported as pending
async function verdictsFor(env, ids, cap = 8) {
  const out = {}; let pending = 0;
  if (!ids.length) return { out, pending };
  const now = Date.now();
  for (const r of (await env.DB.prepare('SELECT k, v, t FROM kv WHERE k IN (' + ids.map(i => lit(VD_VER + i)).join(',') + ')').all()).results || []) {
    const v = JSON.parse(r.v);
    // without detailed player data the verdict is provisional, so it is redone soon
    if (now - r.t < (v.full ? DAY : 10 * MIN)) out[v.id] = v;
  }
  const todo = ids.filter(i => !out[i]);
  pending = Math.max(0, todo.length - cap);
  const now1 = todo.slice(0, cap);
  if (!now1.length) return { out, pending };
  const inl = now1.map(lit).join(',');
  const [ms, ps] = await Promise.all([
    env.DB.prepare('SELECT ' + VD_MATCH + ' FROM matches WHERE completed=1 AND home_score IS NOT NULL AND id IN (' + inl + ')').all(),
    env.DB.prepare('SELECT ' + VD_SEL + ', ' + PX_SEL + ' FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.match_id IN (' + inl + ')').all(),
  ]);
  const rows = {}; for (const r of ps.results || []) (rows[r.match_id] ??= []).push(r);
  const up = await usualPos(env, [...new Set((ps.results || []).filter(r => !r.pos).map(r => r.player_id))]);
  const save = [];
  for (const m of ms.results || []) {
    const v = verdictOf(m, rows[m.id] || [], up, m.detail ? JSON.parse(m.detail) : null);
    if (!v) continue;
    out[v.id] = v; save.push('(' + [VD_VER + v.id, JSON.stringify(v), now].map(lit).join(',') + ')');
  }
  if (save.length) await env.DB.prepare('INSERT OR REPLACE INTO kv(k,v,t) VALUES ' + save.join(',')).run();
  return { out, pending };
}
async function apiVerdict(env, id) {
  const m = await env.DB.prepare('SELECT id, completed FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  if (!m.completed) return json({ id, ready: false, why: 'notdone' }, 200, 60);
  const v = (await verdictsFor(env, [String(id)])).out[id];
  return json(v ? { ready: true, ...v } : { id, ready: false, why: 'pending' }, 200, v?.full ? 300 : 30);
}
// finished matches in a time range, newest first, each with its verdict (null while it is still being worked out)
async function apiVerdicts(env, u) {
  const a = Date.parse(u.searchParams.get('from') || ''), b = Date.parse(u.searchParams.get('to') || '');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a || b - a > 8 * DAY) return json({ error: 'from/to required, at most 8 days apart' }, 400, 0);
  const league = u.searchParams.get('league'), lg = league && leagueOk(league) ? ' AND league=' + lit(league) : '';
  const ms = (await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE completed=1 AND home_score IS NOT NULL AND kickoff>=? AND kickoff<?' + lg + ' ORDER BY kickoff DESC, id LIMIT 90').bind(iso(a), iso(b)).all()).results || [];
  const { out, pending } = await verdictsFor(env, ms.map(m => String(m.id)));
  return json({ matches: ms.map(m => ({ m, v: out[m.id] || null })), pending }, 200, pending ? 0 : 60);
}
