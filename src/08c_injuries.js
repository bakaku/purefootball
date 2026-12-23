// ---------- injury lists ----------
// Two fantasy games publish who is injured, doubtful or suspended: the official Fantasy Premier League game, and Biwenger for
// LaLiga and the Champions League. Biwenger also has pages for Serie A, Ligue 1 and the Bundesliga, but without any player status.
// None of them is a documented API, so everything here is optional: when a club has no list the pages say that injuries are unknown.
const FPL_URL = 'https://fantasy.premierleague.com/api/bootstrap-static/';
const INJ_FRESH = 36 * HOUR;
// names that differ from ESPN's
const CLUB_AS = { 'Man City': 'Manchester City', 'Man Utd': 'Manchester United', "Nott'm Forest": 'Nottingham Forest', Spurs: 'Tottenham Hotspur', Wolves: 'Wolverhampton Wanderers',
  Atlético: 'Atlético Madrid', 'Atlético de Madrid': 'Atlético Madrid', Athletic: 'Athletic Club', Betis: 'Real Betis', Racing: 'Racing Santander', Celta: 'Celta Vigo', Rayo: 'Rayo Vallecano', Inter: 'Internazionale', PSG: 'Paris Saint-Germain', 'Sporting Portugal': 'Sporting CP', 'Slavia Prag': 'Slavia Prague', 'AEK Athen': 'AEK Athens' };
const nameKey = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[øðłıßæœþ]/g, c => ({ 'ø': 'o', 'ð': 'd', 'ł': 'l', 'ı': 'i', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'þ': 'th' })[c]).replace(/[^a-z]+/g, ' ').trim();
const clubMatch = (name, espn) => { const f = nameKey(CLUB_AS[name] || name), e = nameKey(espn); return e === f || !CLUB_AS[name] && (e.startsWith(f + ' ') || e.endsWith(' ' + f)); };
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
// Biwenger describes injuries in free text, machine-translated from Spanish; keep only the body part. First match wins.
const BW_PART = [[/cruciate/i, 'cruciate'], [/knee|meniscus|patellar/i, 'knee'], [/hamstring|biceps femoris/i, 'hamstring'], [/calf|soleus|gastrocnemius/i, 'calf'], [/adductor|groin|pub[ie]/i, 'groin'],
  [/achilles/i, 'achilles'], [/ankle/i, 'ankle'], [/thigh|quadriceps/i, 'thigh'], [/tibia|fibula|shin/i, 'shin'], [/collarbone|clavic|shoulder/i, 'shoulder'], [/foot|heel|metatars/i, 'foot'], [/toe/i, 'toe'],
  [/nose|nasal|zygomatic|face|facial|jaw/i, 'face'], [/head|concussion/i, 'head'], [/hip|pelvi/i, 'hip'], [/back|lumbar/i, 'back'], [/rib/i, 'rib'], [/elbow/i, 'elbow'], [/wrist/i, 'wrist'], [/hand|finger/i, 'hand'], [/arm/i, 'arm'],
  [/abdom/i, 'abdominal'], [/leg/i, 'leg'], [/musc|fibril/i, 'muscle'], [/illness|virus|flu|fever|gastro|appendic/i, 'illness'], [/fitness|fatigue/i, 'fitness'],
  // "Stroke" is their translation of the Spanish "golpe": a knock
  [/stroke|blow|knock|bruise|contusion/i, 'knock']];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// "Estimated return: Mid-January." or "Estimated return: Jan 5, 2027" (always the 5th, 15th or 25th) -> a day to calculate with,
// and ap 1, 2 or 3 because only early, mid or late in the month is meant. An estimate that has passed says nothing any more.
function bwInfo(info, now) {
  const [txt, est] = String(info || '').split(/Estimated return:/i), out = { what: (BW_PART.find(p => p[0].test(txt)) || [0, ''])[1], back: null };
  if (/rest of the season/i.test(txt)) out.so = 1;
  const d = new Date(now), a = est && est.match(/(early|mid|late)[- ]+([a-z]{3})/i), b = est && est.match(/([a-z]{3})[a-z]* (\d{1,2}), (\d{4})/i);
  let y, mo, day;
  if (a) { mo = MONTHS.indexOf(a[2].toLowerCase()); day = { early: 5, mid: 15, late: 25 }[a[1].toLowerCase()]; y = d.getUTCFullYear() + (mo < d.getUTCMonth() - 2 ? 1 : 0); }
  else if (b) { mo = MONTHS.indexOf(b[1].toLowerCase()); day = +b[2]; y = +b[3]; }
  if (mo >= 0) { const t = Date.UTC(y, mo, day); if (t >= now) { out.back = iso(t).slice(0, 10); out.ap = day <= 10 ? 1 : day <= 20 ? 2 : 3; } }
  return out;
}
function bwCompact(j, now) {
  const T = j.data.teams, P = Object.values(j.data.players).filter(p => T[p.teamID]);
  // a competition nobody keeps up to date has every player as "unknown": that is no list at all
  if (P.length < 300 || P.filter(p => p.status === 'unknown').length > P.length * 0.2) return null;
  // ms: doubtful and already missed the last round. This season such players played the next round 28% of the time in LaLiga
  // (23 of 81) and 27% in the Champions League (17 of 64), so they count as out; a new doubt does not.
  const ST = { injured: 'i', doubt: 'd', sanctioned: 's' };
  return { clubs: Object.values(T).map(t => t.name), list: P.filter(p => ST[p.status]).map(p => {
    const n = bwInfo(p.statusInfo, now), slug = String(p.slug || '').replace(/[-\d]+/g, ' ').trim();
    return { club: T[p.teamID].name, first: '', last: slug, web: p.name, st: ST[p.status], ch: p.status === 'doubt' ? null : 0, ...n, ...(p.status === 'doubt' && typeof (p.fitness || [])[0] === 'string' ? { ms: 1 } : {}) };
  }) };
}
// lg: the competition whose bans the list knows about; injuries count everywhere. Order matters: a club's own league first.
const BW_URL = c => 'https://cf.biwenger.com/api/v2/competitions/' + c + '/data?lang=en&score=1';
const INJ_SRC = [
  { k: 'fpl', kv: 'inj1', lg: 'eng.1', url: FPL_URL, clubs: 20, read: j => fplCompact(j) },
  { k: 'll', kv: 'inj1:ll', lg: 'esp.1', url: BW_URL('la-liga'), clubs: 20, read: bwCompact },
  { k: 'ucl', kv: 'inj1:ucl', lg: 'uefa.champions', url: BW_URL('champions-league'), clubs: 36, read: bwCompact },
];
async function tickInjuries(env, now, S = INJ_SRC[0]) {
  if (await kvGet(env, S.kv, 3 * HOUR) || await kvGet(env, S.kv + ':try', 50 * MIN)) return;
  let r = null, note = '';
  try {
    r = await fetch(S.url, { headers: { accept: 'application/json' } });
    note = 'HTTP ' + r.status;
    if (r.ok) {
      const c = S.read(await r.json(), now.getTime ? now.getTime() : +now);
      if (c && c.clubs.length === S.clubs) {
        await kvSet(env, S.kv, c);
        // teams worked out with the previous list would keep it for up to three hours
        await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'atk4:%'").run();
      } else note = 'unexpected data';
    }
  } catch (e) { note = String(e && e.message || e).slice(0, 120); }
  await kvSet(env, S.kv + ':try', note);
}
async function injuryLists(env) {
  const v = await Promise.all(INJ_SRC.map(S => kvGet(env, S.kv, INJ_FRESH)));
  return INJ_SRC.map((S, i) => ({ k: S.k, lg: S.lg, d: v[i] })).filter(x => x.d);
}
// the entries of one list for one club, by our own player ids; null when the club is not in the list
function matchList(d, club, players) {
  if (!d.clubs.some(c => clubMatch(c, club))) return null;
  const P = players.map(p => { const k = nameKey(p.name); return { id: p.id, k, t: k.split(' ') }; }), out = {};
  for (const e of d.list) {
    if (!clubMatch(e.club, club)) continue;
    const full = nameKey(e.first + ' ' + e.last), web = nameKey(e.web), ft = full.split(' '), wt = web.split(' ');
    const tests = [
      p => p.k === full || p.k === web,
      p => p.t.length > 1 && p.t.every(x => ft.includes(x)),
      p => ft.length > 1 && ft.every(x => p.t.includes(x)),
      p => { const l = p.t[p.t.length - 1]; return p.t.length > 1 && l.length > 2 && (l === ft[ft.length - 1] || l === wt[wt.length - 1]) && p.t[0][0] === ft[0][0]; },
      // known by one name: but "Bradley" (Conor Bradley) is not Bradley Barcola, a surname never stands for a first name
      p => web.length > 2 && wt.every(x => p.t.includes(x)) && !(wt.length === 1 && p.t.length > 1 && p.t[0] === web && ft.length > 1 && ft[ft.length - 1] === web),
    ];
    // a rule only counts when it points at exactly one player
    for (const f of tests) { const hit = P.filter(f); if (hit.length === 1) { out[hit[0].id] = e; break; } if (hit.length) break; }
  }
  return out;
}
// Who is out for one club in one competition: injuries from the club's own league list if there is one, else from the Champions
// League list; bans only from the list of the competition being played. Returns { src, by } or null when no list has the club.
function injuriesFor(lists, club, players, league) {
  let src = null; const by = {};
  for (const L of lists) {
    const m = matchList(L.d, club, players);
    if (!m) continue;
    const main = !src; if (main) src = L.k;
    for (const id in m) {
      if (m[id].st === 's') { if (L.lg === league) by[id] = m[id]; }
      else if (main && !by[id]) by[id] = m[id];
    }
  }
  return src && { src, by };
}
