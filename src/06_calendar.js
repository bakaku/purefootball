// ---------- calendar subscription (.ics) ----------
const SUB_ID = /^[a-z0-9]{16,32}$/;
async function apiSub(env, req) {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405, 0);
  let b; try { b = await req.json(); } catch (e) { return json({ error: 'bad json' }, 400, 0); }
  if (!b || !SUB_ID.test(String(b.id || ''))) return json({ error: 'id' }, 400, 0);
  const teams = [...new Set((Array.isArray(b.teams) ? b.teams : []).map(String).filter(x => /^\d+$/.test(x)))].slice(0, 12);
  await kvSet(env, 'sub:' + b.id, teams);
  return json({ ok: true, teams }, 200, 0);
}
// team-name translations live in the page script; pull them out once so the feed can be in Chinese
let TEAMZH_SRV = null;
function teamZh() {
  if (TEAMZH_SRV) return TEAMZH_SRV;
  try { const m = APP_HTML.match(/const TEAMZH=(\{.*?\});/); TEAMZH_SRV = m ? JSON.parse(m[1]) : {}; } catch (e) { TEAMZH_SRV = {}; }
  return TEAMZH_SRV;
}
const icsEsc = s => String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsTime = t => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function icsFold(line) { // RFC 5545: lines over 75 octets continue on the next line with a leading space
  const enc = new TextEncoder(); if (enc.encode(line).length <= 75) return line;
  const out = []; let cur = '', n = 0;
  for (const ch of line) { const b = enc.encode(ch).length; if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; } cur += ch; n += b; }
  out.push(cur); return out.join('\r\n ');
}
async function calIcs(req, env, u, ctx) {
  const lang = ['en', 'es'].includes(u.searchParams.get('lang')) ? u.searchParams.get('lang') : 'zh', zh = lang === 'zh';
  const W = (z, e, s) => lang === 'zh' ? z : lang === 'es' ? s : e;
  // ?sub=<id>: a fixed link whose team list the page keeps up to date (POST /api/sub); ?teams=1,2 still works
  let teams = u.searchParams.get('teams') || '';
  const sub = u.searchParams.get('sub');
  if (sub && SUB_ID.test(sub)) { await init(env); teams = ((await kvGet(env, 'sub:' + sub)) || []).join(','); }
  const ids = [...new Set(teams.split(',').filter(x => /^\d+$/.test(x)))].slice(0, 12).sort();
  // calendar apps re-poll often: edge cache (custom domains only; a no-op on workers.dev), then a 1-hour copy in kv
  const key = new Request(u.origin + '/cal.ics?teams=' + ids.join(',') + '&lang=' + lang);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit;
  await init(env);
  const kvk = 'cal:' + ids.join(',') + ':' + lang + ':' + u.host;
  const send = body => new Response(body, { headers: {
    'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'inline; filename="purefootball.ics"',
    'cache-control': 'public, max-age=3600' } });
  const saved = await kvGet(env, kvk, HOUR);
  if (saved) return send(saved);
  let rows = [];
  if (ids.length) {
    const q = '?,'.repeat(ids.length).slice(0, -1), from = iso(Date.now() - 30 * DAY), to = iso(Date.now() + 180 * DAY);
    const sel = 'SELECT ' + MATCH_LIST + ', venue FROM matches WHERE ';
    const r = await env.DB.prepare(sel + 'home_id IN (' + q + ') AND kickoff>=? AND kickoff<? UNION ' + sel + 'away_id IN (' + q + ') AND kickoff>=? AND kickoff<? ORDER BY kickoff LIMIT 400')
      .bind(...ids, from, to, ...ids, from, to).all();
    rows = r.results || [];
  }
  const tz = teamZh(), TN = n => (zh && tz[n]) || n;
  const EN = { 'eng.1': 'Premier League', 'esp.1': 'LaLiga', 'ger.1': 'Bundesliga', 'ita.1': 'Serie A', 'fra.1': 'Ligue 1', 'uefa.champions': 'Champions League', 'uefa.europa': 'Europa League', 'uefa.europa.conf': 'Conference League' };
  const LN = Object.fromEntries(LEAGUES.map(([k, z]) => [k, zh ? z : EN[k] || k]));
  const stamp = icsTime(Date.now());
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//purefootball//cal//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + icsEsc(W('纯净球讯 · 我的球队', 'Pure Football · My teams', 'Pure Football · Mis equipos')), 'X-WR-TIMEZONE:UTC',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const m of rows) {
    const h = TN(m.home_name), a = TN(m.away_name);
    const done = m.completed && m.home_score != null;
    const pens = done && m.home_so != null ? ' (' + W('点球 ', 'pens ', 'pen. ') + m.home_so + '-' + m.away_so + ')' : '';
    const title = (done ? h + ' ' + m.home_score + '-' + m.away_score + ' ' + a + pens : h + ' vs ' + a) + ' · ' + (LN[m.league] || m.league);
    const st = new Date(m.kickoff).getTime();
    const cancelled = /postpon|cancel|延期|取消/i.test(m.status || '');
    L.push('BEGIN:VEVENT', 'UID:' + m.id + '@purefootball', 'DTSTAMP:' + stamp, 'DTSTART:' + icsTime(st), 'DTEND:' + icsTime(st + 2 * HOUR),
      'SUMMARY:' + icsEsc((cancelled ? W('[延期] ', '[Postponed] ', '[Aplazado] ') : '') + title),
      'DESCRIPTION:' + icsEsc(W('比赛详情：', 'Match page: ', 'Partido: ') + u.origin + '/#/m/' + m.id),
      'URL:' + u.origin + '/#/m/' + m.id);
    if (m.venue) L.push('LOCATION:' + icsEsc(m.venue));
    if (cancelled) L.push('STATUS:CANCELLED');
    if (!done && st > Date.now()) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + icsEsc(h + ' vs ' + a), 'TRIGGER:-PT30M', 'END:VALARM');
    L.push('END:VEVENT');
  }
  L.push('END:VCALENDAR');
  const body = L.map(icsFold).join('\r\n') + '\r\n';
  await kvSet(env, kvk, body);
  const res = send(body);
  if (ctx) ctx.waitUntil(cache.put(key, res.clone()).catch(() => { }));
  return res;
}
