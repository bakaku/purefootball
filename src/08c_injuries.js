// ---------- Premier League injury list ----------
// The official Fantasy Premier League game publishes who is injured, doubtful or suspended. It covers the Premier League only
// and is not a documented API, so everything here is optional: when it is missing the pages say that injuries are unknown.
const FPL_URL = 'https://fantasy.premierleague.com/api/bootstrap-static/';
const INJ_FRESH = 36 * HOUR;
const FPL_CLUB = { 'Man City': 'Manchester City', 'Man Utd': 'Manchester United', "Nott'm Forest": 'Nottingham Forest', Spurs: 'Tottenham Hotspur', Wolves: 'Wolverhampton Wanderers' };
const clubMatch = (fpl, espn) => { const f = FPL_CLUB[fpl] || fpl; return espn === f || espn.startsWith(f + ' ') || espn.endsWith(' ' + f); };
const nameKey = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[øðłıßæœþ]/g, c => ({ 'ø': 'o', 'ð': 'd', 'ł': 'l', 'ı': 'i', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'þ': 'th' })[c]).replace(/[^a-z]+/g, ' ').trim();
// "Thigh injury - Expected back 27 Dec" -> what it is, and the ISO day he is expected back
function fplNews(news, added) {
  const what = String(news || '').split(' - ')[0].replace(/ injury$/i, '').trim().toLowerCase();
  const m = String(news || '').match(/(?:Expected back|Suspended until) (\d{1,2}) ([A-Z][a-z]{2})/);
  if (!m) return { what, back: null };
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[2]);
  const from = Date.parse(added) || Date.now();
  let y = new Date(from).getUTCFullYear();
  // the year is not given: take the first such day that is not well before the news itself
  if (mo >= 0 && Date.UTC(y, mo, +m[1]) < from - 30 * DAY) y++;
  return { what, back: mo < 0 ? null : iso(Date.UTC(y, mo, +m[1])).slice(0, 10) };
}
function fplCompact(j) {
  const T = Object.fromEntries(j.teams.map(t => [t.id, t.name]));
  const list = j.elements.filter(e => 'ids'.includes(e.status) && T[e.team]).map(e => {
    const n = fplNews(e.news, e.news_added);
    return { club: T[e.team], first: e.first_name, last: e.second_name, web: e.web_name, st: e.status, ch: e.chance_of_playing_next_round ?? (e.status === 'd' ? 50 : 0), what: n.what, back: n.back };
  });
  return { clubs: Object.values(T), list };
}
async function tickInjuries(env, now) {
  if (await kvGet(env, 'inj1', 3 * HOUR) || await kvGet(env, 'inj1:try', 50 * MIN)) return;
  let r = null, note = '';
  try {
    r = await fetch(FPL_URL, { headers: { accept: 'application/json' } });
    note = 'HTTP ' + r.status;
    if (r.ok) {
      const c = fplCompact(await r.json());
      if (c.clubs.length === 20) await kvSet(env, 'inj1', c); else note = 'unexpected data';
    }
  } catch (e) { note = String(e && e.message || e).slice(0, 120); }
  await kvSet(env, 'inj1:try', note);
}
// entries for one club, with our own player ids. players: [{ id, name }]
function injuriesFor(inj, club, players) {
  if (!inj || !inj.clubs.some(c => clubMatch(c, club))) return null;
  const P = players.map(p => ({ id: p.id, k: nameKey(p.name) })), out = {};
  for (const e of inj.list) {
    if (!clubMatch(e.club, club)) continue;
    const full = nameKey(e.first + ' ' + e.last), web = nameKey(e.web), ft = full.split(' ');
    const tests = [
      p => p.k === full || p.k === web,
      p => { const t = p.k.split(' '); return t.length > 1 && t.every(x => ft.includes(x)); },
      p => { const t = p.k.split(' '), l = t[t.length - 1]; return t.length > 1 && l.length > 2 && (l === ft[ft.length - 1] || l === web.split(' ').pop()) && t[0][0] === ft[0][0]; },
    ];
    // a rule only counts when it points at exactly one player
    for (const f of tests) { const hit = P.filter(f); if (hit.length === 1) { out[hit[0].id] = e; break; } if (hit.length) break; }
  }
  return out;
}
