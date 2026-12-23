// 纯净球讯 Pure Football · Cloudflare Worker. Data: ESPN public site API (unofficial). Storage: D1 (binding "DB"). MIT License.
// Built from src/ by build.mjs — edit the files in src/, not dist/worker.js.
// Cron: every minute. Routes: "/" app, "/api/*" JSON.
const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/soccer/';
const ESPN2 = 'https://site.api.espn.com/apis/v2/sports/soccer/';
const LEAGUES = [
  ['eng.1', '英超', 0], ['esp.1', '西甲', 0], ['ger.1', '德甲', 0], ['ita.1', '意甲', 0], ['fra.1', '法甲', 0],
  ['uefa.champions', '欧冠', 1], ['uefa.europa', '欧联', 1], ['uefa.europa.conf', '欧协联', 1],
];
const LKEYS = new Set(LEAGUES.map(l => l[0]));
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const MONTH_JOBS_PER_TICK = 3, DETAILS_PER_TICK = 2;
// finished matches whose details keep failing: wait 10m, 20m, 40m ... (max 1 day), give up after MAX_DETAIL_FAILS
const MAX_DETAIL_FAILS = 8;
const PLAYERS_TTL = 10 * MIN;
const retryWait = fails => Math.min(DAY, 10 * MIN * 2 ** Math.max(0, (fails || 0) - 1));

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS matches(id TEXT PRIMARY KEY, league TEXT, season INT, stage TEXT, kickoff TEXT, state TEXT, status TEXT, completed INT, home_id TEXT, home_name TEXT, home_abbr TEXT, away_id TEXT, away_name TEXT, away_abbr TEXT, home_score INT, away_score INT, home_so INT, away_so INT, leg INT, note TEXT, venue TEXT, detail_state TEXT, detail_try INT DEFAULT 0, detail TEXT, detail_fails INT DEFAULT 0)',
  'CREATE INDEX IF NOT EXISTS m_lk ON matches(league, kickoff)',
  'CREATE INDEX IF NOT EXISTS m_k ON matches(kickoff)',
  'CREATE TABLE IF NOT EXISTS pstats(match_id TEXT, player_id TEXT, team_id TEXT, tname TEXT, league TEXT, kickoff TEXT, name TEXT, pos TEXT, starter INT, mins INT, goals INT, assists INT, shots INT, sot INT, yc INT, rc INT, fc INT, fs INT, saves INT, conc INT, og INT, offs INT, PRIMARY KEY(match_id, player_id))',
  'CREATE INDEX IF NOT EXISTS p_pk ON pstats(player_id, kickoff)',
  'CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT, t INT)',
  'CREATE TABLE IF NOT EXISTS px(player_id TEXT, match_id TEXT, season INT, team_id TEXT, kickoff TEXT, pos TEXT, mins INT, xg REAL, xa REAL, kp INT, bcc INT, pas INT, pasa INT, ft3 INT, tk INT, tkw INT, itc INT, rec INT, clr INT, blk INT, dw INT, dl INT, aw INT, al INT, tch INT, drb INT, drt INT, tov INT, prog INT, gp REAL, PRIMARY KEY(player_id, match_id)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS pold(player_id TEXT, match_id TEXT, season INT, league TEXT, team_id TEXT, kickoff TEXT, pos TEXT, starter INT, mins INT, goals INT, assists INT, shots INT, sot INT, saves INT, conc INT, PRIMARY KEY(player_id, match_id)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS jobs(k TEXT PRIMARY KEY, due INT)',
  'CREATE INDEX IF NOT EXISTS j_due ON jobs(due)',
  'CREATE INDEX IF NOT EXISTS m_home ON matches(home_id, kickoff)',
  'CREATE INDEX IF NOT EXISTS m_away ON matches(away_id, kickoff)',
  'CREATE INDEX IF NOT EXISTS p_team ON pstats(team_id, kickoff)',
  "CREATE INDEX IF NOT EXISTS m_pend ON matches(kickoff) WHERE detail_state IS NULL OR detail_state='lineup'",
  // the strength model's win/draw chances as they stood before kickoff (refreshed hourly until the match starts)
  'CREATE TABLE IF NOT EXISTS pred(match_id TEXT PRIMARY KEY, league TEXT, pw REAL, pd REAL, t INT)',
];
let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.exec(SCHEMA.join(';\n') + ';');
  // older databases: add the failure counter once (errors with "duplicate column" after that)
  try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN detail_fails INT DEFAULT 0').run(); } catch (e) { }
  // detailed player stats: ext NULL = to fetch, 1 = stored, 2 = none available, 3 = gave up
  for (const c of ['ext INT', 'ext_try INT', 'ext_fail INT']) { try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN ' + c).run(); } catch (e) { } }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS m_ext ON matches(kickoff) WHERE ext IS NULL AND detail_state='final'").run();
  // team xG from ESPN team statistics: xgst NULL = to fetch, 1 = stored, 2 = none available, 3 = gave up
  for (const c of ['hxg REAL', 'axg REAL', 'hxsp REAL', 'axsp REAL', 'hxot REAL', 'axot REAL', 'xgst INT', 'xgfail INT']) { try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN ' + c).run(); } catch (e) { } }
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS m_xg ON matches(kickoff) WHERE xgst IS NULL AND completed=1').run();
  // v20: dv = summary re-read for shots/odds/style (NULL to do, 2 done, 1 not final, 0 failed); oh/od/oa = closing odds; sty = team style numbers
  for (const c of ['dv INT', 'oh REAL', 'od REAL', 'oa REAL', 'sty TEXT']) { try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN ' + c).run(); } catch (e) { } }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS m_dv ON matches(kickoff) WHERE dv IS NULL AND detail_state='final'").run();
  // v21 role check: box touches / entries per player and per team; xv / tv = refilled with the new keys (NULL to do, 1 done, 2 none, 0 failed); nws = news archived
  for (const c of ['tib INT', 'pae INT', 'f3e INT', 'bcm INT', 'pwa INT', 'pwm INT', 'pwd INT']) { try { await env.DB.prepare('ALTER TABLE px ADD COLUMN ' + c).run(); } catch (e) { } }
  for (const c of ['hppda REAL', 'appda REAL', 'hpwa INT', 'apwa INT', 'hsib INT', 'asib INT', 'htib INT', 'atib INT', 'hpae INT', 'apae INT', 'htch INT', 'atch INT', 'xv INT', 'tv INT', 'nws INT']) { try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN ' + c).run(); } catch (e) { } }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS m_xv ON matches(kickoff) WHERE ext=1 AND xv IS NULL").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS m_tv ON matches(kickoff) WHERE xgst=1 AND tv IS NULL").run();
  // backup xG: xgest / xe mark numbers we estimated ourselves (see 11_xg_estimate.js)
  try { await env.DB.prepare('ALTER TABLE matches ADD COLUMN xgest INT').run(); } catch (e) { }
  try { await env.DB.prepare('ALTER TABLE px ADD COLUMN xe INT').run(); } catch (e) { }
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS m_xge ON matches(kickoff) WHERE hxg IS NULL AND xgest IS NULL AND completed=1 AND detail_state='final'").run();
  ready = true;
}

// ---------- helpers ----------
const iso = d => new Date(d).toISOString();
const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };
function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return "'" + String(v).replace(/'/g, "''") + "'";
}
function curSeason(d = new Date()) { return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; }
function seasonMonths(s) {
  const r = [];
  for (let i = 0; i < 12; i++) { const m = (6 + i) % 12, y = s + Math.floor((6 + i) / 12); r.push(y + String(m + 1).padStart(2, '0')); }
  return r; // Jul..Jun
}
const ymNow = (t = Date.now()) => { const d = new Date(t); return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1; };
const ymIndex = ym => Math.floor(ym / 100) * 12 + (ym % 100) - 1;
async function espn(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (pure-football personal app)', Accept: 'application/json' }, cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error('ESPN ' + r.status + ' ' + url);
  return r.json();
}
// ESPN's core API answered 403 to the worker while browsers got 200: try a few header variants once per tick,
// keep the one that works (kv core:hdr), and stop early if none does so a blocked tick doesn't waste its subrequests
const BUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WEBH = { 'User-Agent': BUA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9', Referer: 'https://www.espn.com/', Origin: 'https://www.espn.com' };
const CORE_VARS = [
  u => [u, { headers: { 'User-Agent': BUA, Accept: 'application/json' } }],
  u => [u, { headers: WEBH }],
  u => [u, {}],
  u => [u.replace('https://', 'http://'), { headers: WEBH }],
  u => [u + (u.includes('?') ? '&' : '?') + 'lang=en&region=us', { headers: WEBH }],
];
const CORE_MAX = 44;
let coreVar = null, coreBlocked = false, coreScan = null, coreN = 0;
function coreReset() { coreVar = null; coreBlocked = false; coreScan = null; coreN = 0; }
async function coreFetch(v, url) {
  if (coreN >= CORE_MAX) throw new Error('core request budget used up');
  coreN++;
  const [u, o] = CORE_VARS[v](url);
  return fetch(u, o);
}
async function scanCore(env, url, bad) {
  const res = {};
  res[bad] = 403;
  for (let i = 0; i < CORE_VARS.length; i++) {
    if (i === bad) continue;
    try { const r = await coreFetch(i, url); res[i] = r.status; if (r.ok) { coreVar = i; await kvSet(env, 'core:hdr', { v: i, at: Date.now(), res }); return; } }
    catch (e) { res[i] = String(e && e.message || e).slice(0, 60); }
  }
  coreBlocked = true;
  await kvSet(env, 'core:hdr', { v: null, blocked: true, at: Date.now(), res });
}
async function espnCore(env, url) {
  if (coreVar == null) { const k = await kvGet(env, 'core:hdr'); coreVar = (k && k.v != null && CORE_VARS[k.v]) ? k.v : 0; }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (coreBlocked) throw new Error('ESPN core 403 with every header variant');
    const v = coreVar;
    const r = await coreFetch(v, url);
    if (r.ok) return r.json();
    if (r.status !== 403) throw new Error('ESPN ' + r.status + ' ' + url);
    if (v !== coreVar) continue; // another call already switched variant
    coreScan ??= scanCore(env, url, v);
    await coreScan;
  }
  throw new Error('ESPN core 403 ' + url);
}
async function kvGet(env, k, ttl) {
  const r = await env.DB.prepare('SELECT v, t FROM kv WHERE k=?').bind(k).first();
  if (!r) return null;
  if (ttl && Date.now() - r.t > ttl) return null;
  return JSON.parse(r.v);
}
async function kvSet(env, k, v) {
  await env.DB.prepare('INSERT INTO kv(k,v,t) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, t=excluded.t').bind(k, JSON.stringify(v), Date.now()).run();
}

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

// ---------- cron ----------
async function seed(env, season) {
  const key = 'seed:' + season;
  if (await kvGet(env, key)) return;
  const nowIdx = ymIndex(ymNow());
  const vals = [];
  for (const [lg] of LEAGUES) for (const ym of seasonMonths(season)) {
    const d = Math.abs(ymIndex(+ym) - nowIdx); // recent months first
    vals.push('(' + lit('month:' + lg + ':' + ym) + ',' + d + ')');
  }
  await env.DB.prepare('INSERT OR IGNORE INTO jobs(k,due) VALUES ' + vals.join(',')).run();
  await kvSet(env, key, { at: Date.now() });
}
async function runMonthJob(env, k) {
  const [, lg, ym] = k.split(':');
  const now = Date.now();
  let next;
  const diff = ymIndex(+ym) - ymIndex(ymNow(now));
  const y = Math.floor(+ym / 100), mo = +ym % 100;
  const jobSeason = mo >= 7 ? y : y - 1;
  try {
    await importMonth(env, lg, ym);
    // a past season's month more than 2 months back has had its last refresh: drop the job
    if (jobSeason < curSeason(new Date(now)) && diff < -2) {
      await env.DB.prepare('DELETE FROM jobs WHERE k=?').bind(k).run();
      return;
    }
    next = diff === 0 ? 15 * MIN : (Math.abs(diff) === 1 ? HOUR : (diff < 0 ? 3 * DAY : 12 * HOUR));
  } catch (e) { next = 20 * MIN; }
  await env.DB.prepare('UPDATE jobs SET due=? WHERE k=?').bind(now + next, k).run();
}
// Optional: trigger the fill workflow (fill/ folder) on GitHub every hour.
// Needs Worker secret GH_DISPATCH_TOKEN and variable GH_FILL_REPO ("owner/repo"); skipped when either is missing.
async function ghDispatch(env, now) {
  const token = env.GH_DISPATCH_TOKEN, repo = env.GH_FILL_REPO;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo || '')) return;
  const key = 'gh:last';
  try {
    const last = await kvGet(env, key);
    if (last?.ok && now - last.at < 50 * MIN) return;
    const sameHour = last && Math.floor(last.at / HOUR) === Math.floor(now / HOUR);
    const attempts = (sameHour ? last.attempts || 1 : 0) + 1;
    if (attempts > 3 || (last && Math.floor(now / MIN) <= Math.floor(last.at / MIN))) return;
    const state = { at: now, attempts, status: null, ok: false };
    // Claim this minute atomically in D1 before contacting GitHub.
    const claim = await env.DB.prepare('INSERT INTO kv(k,v,t) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,t=excluded.t WHERE kv.v=?')
      .bind(key, JSON.stringify(state), now, JSON.stringify(last)).run();
    if (!claim.meta.changes) return;
    try {
      const res = await fetch('https://api.github.com/repos/' + repo + '/actions/workflows/fill.yml/dispatches', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'purefootball-worker', 'content-type': 'application/json' },
        body: JSON.stringify({ ref: 'main' })
      });
      state.status = res.status;
      state.ok = res.status === 204;
      if (!state.ok) state.err = (await res.text()).split(token).join('[redacted]').slice(0, 200);
    } catch (e) {
      state.err = ('GitHub dispatch request failed: ' + String(e && e.message || e)).split(token).join('[redacted]').slice(0, 200);
    }
    await kvSet(env, key, state);
  } catch {
    // If D1 is unavailable, leave the last stored attempt intact and continue the tick.
  }
}
async function tick(env) {
  await init(env);
  coreReset();
  const now = Date.now();
  // even minutes: detailed-stats backfill only (~30 ESPN requests), so it has the 50-subrequest budget to itself
  const minute = new Date(now).getUTCMinutes();
  if (minute >= 23 && minute <= 25) await ghDispatch(env, now);
  const extMinute = minute % 2 === 0;
  if (extMinute) {
    try { if (!(await tickExt(env, now))) await tickOld(env, now); }
    catch (e) { try { await kvSet(env, 'tick:err', { at: now, msg: String(e && e.message || e).slice(0, 300) }); } catch (e2) { } }
  }
  if (!extMinute) {
  await seed(env, curSeason());
  await seedOld(env);
  const due = await env.DB.prepare('SELECT k FROM jobs WHERE due<=? ORDER BY due LIMIT ?').bind(now, MONTH_JOBS_PER_TICK).all();
  for (const r of due.results || []) await runMonthJob(env, r.k);
  // details: newly finished first, then upcoming lineups, then backlog
  // partial index m_pend keeps this cheap: only matches still lacking final details are scanned
  const soon = iso(now + 70 * MIN), recent = iso(now - 3 * HOUR);
  const q = await env.DB.prepare(
    // only rows we could actually pick, so postponed/stale matches don't fill the 60-row window
    `SELECT id, league, kickoff, completed, state, detail_try, detail_fails FROM matches WHERE (detail_state IS NULL OR detail_state='lineup') AND kickoff<=?
      AND kickoff>=? AND (completed=1 OR (state='pre' AND kickoff>=?)) ORDER BY kickoff DESC LIMIT 60`).bind(soon, seasonStart(curSeason(new Date(now))), recent).all();
  const picks = [];
  let backlog = 0;
  for (const m of q.results || []) {
    if (picks.length >= DETAILS_PER_TICK) break;
    const t = m.detail_try || 0;
    if (m.completed) {
      if (now - t < retryWait(m.detail_fails)) continue;
      const old = Date.parse(m.kickoff) < now - 3 * DAY;
      if (old && backlog >= 2) continue; // backfill up to 2 per tick (stays inside the free write limit)
      if (old) backlog++;
      picks.push(m);
    } else if (m.state === 'pre' && m.kickoff >= recent && now - t > 15 * MIN) picks.push(m);
  }
  for (const m of picks) { try { await fetchDetail(env, m); } catch (e) { /* retried later */ } }
  // re-read finished matches once for shots / closing odds / style (newest first, 2 per odd minute)
  try { await tickRefresh(env, now); } catch (e) { /* next tick */ }
  }
  // record pre-match chances for the next two days of league fixtures, one league per slot so each tick stays light
  const slot = [13, 25, 37, 49, 59].indexOf(new Date(now).getUTCMinutes());
  if (slot >= 0) { try { await savePreds(env, LEAGUES.filter(l => !l[2])[slot][0], now); } catch (e) { /* next hour */ } }
  // team xG for finished matches: odd minutes only (even minutes belong to the player-stats backfill), 2 matches = 4 requests
  if (new Date(now).getUTCMinutes() % 2 === 1) { try { await tickTeamXg(env); } catch (e) { /* next tick */ } }
  // no ESPN xG hours after the match: use our own estimate until ESPN has one
  if (minute % 2 === 1) { try { await tickXgEst(env, now); } catch (e) { /* next tick */ } }
  // archive news for matches that finished 1.5-6 days ago (ESPN team feeds only reach back about a week)
  // injury lists, one per tick and on even minutes only: the odd ones are busy enough to be cut off before they get here
  { const S = INJ_SRC[[6, 4, 8].indexOf(minute % 10)]; if (S) try { await tickInjuries(env, now, S); } catch (e) { /* next try */ } }
  if (new Date(now).getUTCMinutes() === 41) { try { await tickNews(env, now); } catch (e) { /* next hour */ } }
  // once an hour drop player-table caches nobody has refreshed for a day
  if (new Date(now).getUTCMinutes() === 7) await env.DB.prepare("DELETE FROM kv WHERE (k LIKE 'pl:%' OR k LIKE 'pl2:%' OR k LIKE 'pl3:%' OR k LIKE 'pl4:%' OR k LIKE 'cal:%' OR k LIKE 'rt:%' OR k LIKE 'rt2:%' OR k LIKE 'tr:%' OR k LIKE 'tr2:%' OR k LIKE 'tr3:%' OR k LIKE 'tr4:%' OR k LIKE 'tl1:%' OR k LIKE 'tl2:%' OR k LIKE 'tl3:%' OR k LIKE 'tr5:%' OR k LIKE 'txg:%' OR k LIKE 'rec1:%' OR k LIKE 'sty1:%' OR k LIKE 'cs1:%' OR k LIKE 'cs2:%' OR k LIKE 'vd1:%' OR k LIKE 'vd2:%' OR k LIKE 'atk1:%' OR k LIKE 'atk2:%' OR k LIKE 'atk3:%' OR k LIKE 'atk4:%' OR k LIKE 'role1:%' OR k LIKE 'tac1:%' OR k LIKE 'taca1:%') AND t<?").bind(now - DAY).run();
}

// ---------- API ----------
const json = (d, s = 200, maxAge = 30) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=' + maxAge } });
const leagueOk = l => LKEYS.has(l);

async function apiStandings(env, league) {
  const k = 'std:' + league;
  let v = await kvGet(env, k, 30 * MIN);
  if (v) return v;
  try {
    const j = await espn(ESPN2 + league + '/standings');
    const groups = (j.children || []).map(ch => ({
      name: ch.name,
      rows: (ch.standings?.entries || []).map(e => {
        const S = {}; for (const x of e.stats || []) S[x.name] = x.value ?? x.displayValue;
        return { rank: S.rank, id: String(e.team?.id), name: e.team?.displayName, abbr: e.team?.abbreviation, gp: S.gamesPlayed, w: S.wins, d: S.ties, l: S.losses, gf: S.pointsFor, ga: S.pointsAgainst, gd: S.pointDifferential, pts: S.points, note: e.note?.description || '', color: e.note?.color || '' };
      }).sort((a, b) => (a.rank || 99) - (b.rank || 99)),
    }));
    v = { league, season: j.season?.year ?? null, groups };
    await kvSet(env, k, v);
    return v;
  } catch (e) {
    const old = await kvGet(env, k);
    if (old) return old;
    throw e;
  }
}
const MATCH_LIST = 'id, league, season, stage, kickoff, state, status, completed, home_id, home_name, home_abbr, away_id, away_name, away_abbr, home_score, away_score, home_so, away_so, leg, note';
async function apiMatches(env, u) {
  const from = u.searchParams.get('from'), to = u.searchParams.get('to'), league = u.searchParams.get('league');
  if (!from || !to) return json({ error: 'from/to required' }, 400);
  let sql = 'SELECT ' + MATCH_LIST + ' FROM matches WHERE kickoff>=? AND kickoff<?';
  const b = [iso(from), iso(to)];
  if (league && leagueOk(league)) { sql += ' AND league=?'; b.push(league); }
  sql += ' ORDER BY kickoff LIMIT 600';
  const r = await env.DB.prepare(sql).bind(...b).all();
  return json({ matches: r.results });
}
async function apiMatch(env, id) {
  let m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const near = Date.now() > Date.parse(m.kickoff) - 90 * MIN;
  const needs = (m.completed && m.detail_state !== 'final') || (!m.completed && near && m.detail_state !== 'lineup') || (m.state === 'in');
  if (needs && Date.now() - (m.detail_try || 0) > 2 * MIN) {
    try { await fetchDetail(env, m); m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first(); } catch (e) { /* show what we have */ }
  }
  // finished before v20: read the summary again once for shots / odds (1 request)
  if (m.completed && m.detail_state === 'final' && !(m.dv >= 1) && Date.now() - (m.detail_try || 0) > 2 * MIN) {
    try { await env.DB.prepare('UPDATE matches SET detail_try=? WHERE id=?').bind(Date.now(), id).run(); await refreshDetail(env, m); m = await env.DB.prepare('SELECT * FROM matches WHERE id=?').bind(id).first(); }
    catch (e) { /* show what we have */ }
  }
  m.detail = m.detail ? JSON.parse(m.detail) : null;
  try { m.ratings = await matchRatings(env, m); } catch (e) { m.ratings = null; }
  m.xgt = m.completed ? xgTimeline(m, m.detail) : null;
  if (m.detail) { delete m.detail.shots; delete m.detail.acts; }
  delete m.sty;
  return json(m, 200, 20);
}
async function apiTeam(env, id, u) {
  const season = int(u.searchParams.get('season')) || curSeason();
  const ms = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND season=? ORDER BY kickoff').bind(id, id, season).all();
  const list = ms.results || [];
  let league = u.searchParams.get('league');
  if (!leagueOk(league || '')) league = (list.find(x => !LEAGUES.find(l => l[0] === x.league)?.[2]) || list[0] || {}).league;
  const any = list[0];
  const name = any ? (any.home_id === id ? any.home_name : any.away_name) : '';
  const squad = league ? await getSquad(env, league, id) : null;
  return json({ id, name, league, season, matches: list, squad });
}
// every sort is an aggregate over the whole range (a bare column here would read one arbitrary match)
// p = pstats, x = px (detailed stats; only for matches the fill has reached). XM = minutes in matches that have detailed stats
const XM = 'SUM(CASE WHEN x.player_id IS NOT NULL THEN p.mins ELSE 0 END)', GX = 'SUM(CASE WHEN x.player_id IS NOT NULL THEN p.goals ELSE 0 END)';
const SORTS = { g90: 'SUM(p.goals)*90.0/SUM(p.mins)', a90: 'SUM(p.assists)*90.0/SUM(p.mins)', ga90: 'SUM(p.goals+p.assists)*90.0/SUM(p.mins)', goals: 'SUM(p.goals)', assists: 'SUM(p.assists)', ga: 'SUM(p.goals)+SUM(p.assists)', shots: 'SUM(p.shots)', sot: 'SUM(p.sot)', mins: 'SUM(p.mins)', apps: 'COUNT(*)', yc: 'SUM(p.yc)', rc: 'SUM(p.rc)', saves: 'SUM(p.saves)', fs: 'SUM(p.fs)', fc: 'SUM(p.fc)',
  xg: 'SUM(x.xg)', xa: 'SUM(x.xa)', xg90: 'SUM(x.xg)*90.0/' + XM, xa90: 'SUM(x.xa)*90.0/' + XM, gmxg: GX + '-SUM(x.xg)', xgmg: 'SUM(x.xg)-' + GX };
async function apiPlayers(env, u) {
  let from = u.searchParams.get('from') || iso(Date.UTC(curSeason(), 6, 1)), to = u.searchParams.get('to') || iso(Date.now() + DAY);
  if (isNaN(Date.parse(from))) from = iso(Date.UTC(curSeason(), 6, 1));
  if (isNaN(Date.parse(to))) to = iso(Date.now() + DAY);
  if (Date.parse(from) > Date.parse(to)) [from, to] = [to, from];
  const league = u.searchParams.get('league') || 'all', team = u.searchParams.get('team');
  const sk = SORTS[u.searchParams.get('sort')] ? u.searchParams.get('sort') : 'goals', sort = SORTS[sk];
  // per-90 rankings need a minutes floor, otherwise a 10-minute cameo with one goal tops the table
  const per90 = /90$/.test(sk);
  const minMins = per90 ? Math.min(3000, Math.max(90, int(u.searchParams.get('min')) || 450)) : 0;
  let where = 'p.kickoff>=? AND p.kickoff<? AND (p.mins>0 OR p.starter=1)';
  const b = [iso(from), iso(to)];
  if (league === 'leagues') where += " AND p.league IN ('eng.1','esp.1','ger.1','ita.1','fra.1')";
  else if (league === 'uefa') where += " AND p.league LIKE 'uefa.%'";
  else if (leagueOk(league)) { where += ' AND p.league=?'; b.push(league); }
  if (team) { where += ' AND p.team_id=?'; b.push(team); }
  // a stat ranking only lists players who have that stat (no wall of zeros under "red cards");
  // team and position come from the player's latest match in range, so a transfer shows the current club
  // xG per 90 counts only minutes in matches with detailed stats
  const minCol = /^x[ga]90$/.test(sk) ? XM : 'SUM(p.mins)';
  const having = [sk === 'mins' || sk === 'apps' ? '' : sort + '>0', per90 ? minCol + '>=' + minMins : ''].filter(Boolean);
  const sql = `SELECT p.player_id id, MAX(p.name) name, MAX(CASE WHEN p.pos<>'' THEN p.kickoff||'|'||p.pos END) lp, MAX(p.kickoff||'|'||p.team_id||'|'||COALESCE(p.tname,'')) lt, COUNT(*) apps, SUM(p.starter) starts, SUM(p.mins) mins,
    SUM(p.goals) goals, SUM(p.assists) assists, SUM(p.shots) shots, SUM(p.sot) sot, SUM(p.yc) yc, SUM(p.rc) rc, SUM(p.fc) fc, SUM(p.fs) fs, SUM(p.saves) saves, SUM(p.conc) conc, SUM(p.og) og,
    ROUND(SUM(x.xg), 2) xg, ROUND(SUM(x.xa), 2) xa, ${XM} xgm, ${GX} gx, SUM(CASE WHEN x.player_id IS NOT NULL THEN p.assists ELSE 0 END) ax, SUM(CASE WHEN x.xe>0 THEN 1 ELSE 0 END) xen
    FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE ${where} GROUP BY p.player_id${having.length ? ' HAVING ' + having.join(' AND ') : ''}
    ORDER BY ROUND(${sort}, 6) DESC, SUM(p.mins) ${per90 ? 'DESC' : 'ASC'}, MAX(p.name) LIMIT 100`;
  // the aggregate reads every pstats row in the date range: cache it for PLAYERS_TTL so repeat views read 1 row
  const ck = 'pl4:' + [from, u.searchParams.get('to') || 'now', league, sk, team || '', minMins].join('|');
  let players = await kvGet(env, ck, PLAYERS_TTL);
  if (!players) {
    players = (await env.DB.prepare(sql).bind(...b).all()).results.map(r => {
      const t = String(r.lt || '').split('|'), q = r.lp ? String(r.lp).split('|') : [];
      const { lp, lt, ...o } = r;
      return { ...o, pos: q[1] || null, team_id: t[1] || null, tname: t.slice(2).join('|') || null };
    });
    await kvSet(env, ck, players);
  }
  return json({ from, to, league, sort: sk, min: minMins, players }, 200, 60);
}
async function apiPlayer(env, id, u) {
  const from = u.searchParams.get('from') || iso(Date.UTC(curSeason(), 6, 1)), to = u.searchParams.get('to') || iso(Date.now() + DAY);
  const r = await env.DB.prepare(`SELECT p.*, m.home_id, m.home_name, m.away_id, m.away_name, m.home_score, m.away_score, m.stage, ${PX_SEL} FROM pstats p JOIN matches m ON m.id=p.match_id
    LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.player_id=? AND p.kickoff>=? AND p.kickoff<? ORDER BY p.kickoff DESC`).bind(id, iso(from), iso(to)).all();
  const rows = r.results || [];
  // a substitute's row has no position: rate him in the position he plays most
  const pm = {}; for (const x of rows) if (x.pos) pm[x.pos] = (pm[x.pos] || 0) + (x.mins || 0);
  let usual = Object.keys(pm).sort((a, b) => pm[b] - pm[a] || (a < b ? -1 : 1))[0];
  if (!usual && rows.length) usual = (await usualPos(env, [id]))[id];
  const matches = rows.map(x => {
    const rt = matchRating(x, posGroup(x.pos || usual));
    const o = { ...x, r: rt };
    for (const k of PXM) if (k !== 'xg' && k !== 'xa') delete o[k];
    return o;
  });
  return json({ id, from, to, pos: usual || '', matches }, 200, 60);
}
const KO = ['knockout-round-playoffs', 'round-of-32', 'round-of-16', 'quarterfinals', 'semifinals', 'final'];
async function apiBracket(env, u) {
  const league = u.searchParams.get('league');
  if (!leagueOk(league)) return json({ error: 'league' }, 400);
  const season = int(u.searchParams.get('season')) || curSeason();
  const q = () => env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE league=? AND season=? AND stage IN (' + KO.map(lit).join(',') + ') ORDER BY kickoff').bind(league, season).all();
  let r = await q();
  if (!(r.results || []).length && season < curSeason()) {
    const k = 'ko-import:' + league + ':' + season;
    if (!(await kvGet(env, k))) {
      for (const ym of [(season + 1) + '02', (season + 1) + '03', (season + 1) + '04', (season + 1) + '05']) { try { await importMonth(env, league, ym); } catch (e) { } }
      await kvSet(env, k, 1);
      r = await q();
    }
  }
  return json({ league, season, stages: KO, matches: r.results }, 200, 120);
}
// ---------- preview & followed teams (use m_home / m_away indexes; ~100 rows per call) ----------
async function lastMatches(env, team, before, n) {
  const r = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND completed=1 AND kickoff<? ORDER BY kickoff DESC LIMIT ?').bind(team, team, before, n).all();
  return r.results || [];
}
async function apiPreview(env, id) {
  const m = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE id=?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const [home, away, h2h] = await Promise.all([
    lastMatches(env, m.home_id, m.kickoff, 5),
    lastMatches(env, m.away_id, m.kickoff, 5),
    env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE ((home_id=? AND away_id=?) OR (home_id=? AND away_id=?)) AND completed=1 AND kickoff<? ORDER BY kickoff DESC LIMIT 6')
      .bind(m.home_id, m.away_id, m.away_id, m.home_id, m.kickoff).all().then(r => r.results || []),
  ]);
  let table = null;
  try {
    const st = await apiStandings(env, m.league);
    for (const g of st.groups || []) {
      const h = g.rows.find(r => r.id === m.home_id), a = g.rows.find(r => r.id === m.away_id);
      if (h || a) { table = { group: g.name, size: g.rows.length, home: h || null, away: a || null }; break; }
    }
  } catch (e) { /* standings optional */ }
  // win/draw/loss chances from the league strength model (domestic leagues only: cup sides come from different leagues)
  let prob = null, lam = null, att = null;
  if (!m.completed && !String(m.league).startsWith('uefa.') && leagueOk(m.league)) {
    try { const R = await apiTeamRating(env, m.league), f = (R.fix || []).find(x => x[0] === String(m.id)); if (f) prob = { w: f[3], d: f[4], l: +Math.max(0, 1 - f[3] - f[4]).toFixed(3) };
      const h = R.teams.find(t => t.id === m.home_id), a = R.teams.find(t => t.id === m.away_id);
      if (f && h && a) { att = [h.att, a.att]; lam = [R.home * h.att / a.def, R.away * a.att / h.def]; } } catch (e) { /* optional */ }
  }
  // cups: the UEFA strength model behind the cup simulation (no home edge in the final)
  if (!m.completed && UEFA_KEYS.includes(m.league)) {
    try {
      const C = await apiCupSim(env, m.league), h = C.str[m.home_id], a = C.str[m.away_id];
      if (h && a) { const fin = m.stage === 'final', av = (C.H + C.A) / 2, ph = tmPois((fin ? av : C.H) * h[0] * a[1]), pa = tmPois((fin ? av : C.A) * a[0] * h[1]); let w = 0, d = 0, l = 0;
        ph.forEach((x, i) => pa.forEach((y, j) => { if (i > j) w += x * y; else if (i === j) d += x * y; else l += x * y; })); const s = w + d + l; prob = { w: +(w / s).toFixed(3), d: +(d / s).toFixed(3), l: +(l / s).toFixed(3), cup: 1 };
        att = [Math.round(100 * h[0]), Math.round(100 * a[0])]; lam = [(fin ? av : C.H) * h[0] * a[1], (fin ? av : C.A) * a[0] * h[1]]; }
    } catch (e) { /* optional */ }
  }
  // who each attack depends on (for the "what if he does not start" part of the page)
  let atk = null;
  if (lam) try {
    const [h, a, nx] = await Promise.all([attackOf(env, m.home_id, m.league), attackOf(env, m.away_id, m.league), nextFor(env, [m])]);
    for (const [T, id] of [[h, m.home_id], [a, m.away_id]]) if (T && nx[id + ':' + m.league] !== m.id) { T.av = []; T.far = 1; } else if (T) T.av = forDay(T.av, m.kickoff);
    for (const T of [h, a]) if (T) delete T.who;
    if (h || a) atk = { h, a, att, lam: lam.map(x => +x.toFixed(3)), b: AT_B, base: AT_BASE };
  } catch (e) { /* optional */ }
  return json({ match: m, home, away, h2h, table, prob, atk }, 200, 300);
}
async function apiFollow(env, u) {
  const ids = (u.searchParams.get('teams') || '').split(',').filter(x => /^\d+$/.test(x)).slice(0, 12);
  const now = iso(Date.now());
  const out = await Promise.all(ids.map(async t => {
    const [last] = await lastMatches(env, t, now, 1);
    const next = await env.DB.prepare('SELECT ' + MATCH_LIST + ' FROM matches WHERE (home_id=? OR away_id=?) AND completed=0 AND kickoff>=? ORDER BY kickoff LIMIT 1').bind(t, t, iso(Date.now() - 3 * HOUR)).first();
    return { id: t, last: last || null, next: next || null };
  }));
  return json({ teams: out }, 200, 120);
}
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
// ---------- past seasons + detailed player stats + player rating ----------
// Past seasons are kept lean: one row per player per match in pold (WITHOUT ROWID, no extra index), top-5 leagues only.
// Detailed per-player stats (tackles, passes, xG ...) come from ESPN's core API, one request per player per match,
// stored in px (WITHOUT ROWID). Only seasons from last season on have them; older seasons return zeros.
const OLD_SEASONS = 2;
const OLD_LEAGUES = ['eng.1', 'esp.1', 'ger.1', 'ita.1', 'fra.1'];
const CORE = 'https://sports.core.api.espn.com/v2/sports/soccer/leagues/';
const seasonStart = s => iso(Date.UTC(s, 6, 1));
const PXMAP = { expectedGoals: 'xg', expectedAssists: 'xa', shotAssists: 'kp', bigChanceCreated: 'bcc', totalPasses: 'pas', accuratePasses: 'pasa', successfulFinalThirdPasses: 'ft3', totalTackles: 'tk', effectiveTackles: 'tkw', interceptions: 'itc', ballRecovery: 'rec', totalClearance: 'clr', outfielderBlock: 'blk', duelsWon: 'dw', duelsLost: 'dl', aerialsWon: 'aw', aerialsLost: 'al', touches: 'tch', wonContest: 'drb', totalContest: 'drt', turnover: 'tov', progressiveCarries: 'prog', goalsPrevented: 'gp', touchesInOppBox: 'tib', penAreaEntries: 'pae', finalThirdEntries: 'f3e', bigChanceMissed: 'bcm', possWonAtt3rd: 'pwa', possWonMid3rd: 'pwm', possWonDef3rd: 'pwd' };
const PXM = Object.values(PXMAP);
const PXCOLS = ['player_id', 'match_id', 'season', 'team_id', 'kickoff', 'pos', 'mins', ...PXM];
async function seedOld(env) {
  const cs = curSeason();
  for (let s = cs - OLD_SEASONS; s < cs; s++) {
    const key = 'seedold:' + s;
    if (await kvGet(env, key)) continue;
    const vals = [];
    for (const lg of OLD_LEAGUES) for (const ym of seasonMonths(s)) vals.push('(' + lit('month:' + lg + ':' + ym) + ',' + (1000 + vals.length) + ')');
    await env.DB.prepare('INSERT OR IGNORE INTO jobs(k,due) VALUES ' + vals.join(',')).run();
    await kvSet(env, key, { at: Date.now() });
  }
}
// fetch every player's detailed stats for one match; returns { stmt, state } (state 1 = stored, 2 = no data, null = retry)
async function extRows(env, m, detail) {
  const list = extList(detail);
  if (!list.length) return { state: 2 };
  let err = null;
  const one = async ([tid, p]) => {
    try {
      const j = await espnCore(env, CORE + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/' + tid + '/roster/' + p.id + '/statistics/0');
      const o = {};
      for (const c of j.splits?.categories || []) for (const x of c.stats || []) if (PXMAP[x.name] && x.value != null) o[PXMAP[x.name]] = Number(x.value);
      return [tid, p, o];
    } catch (e) { err ??= String(e && e.message || e).slice(0, 200); return null; }
  };
  // one request first: if the core API refuses us, the header check runs once instead of 30 times in parallel
  const res = [await one(list[0])];
  if (coreBlocked) return { state: null, blocked: true, ok: 0, total: list.length, err };
  res.push(...await Promise.all(list.slice(1).map(one)));
  // second chance for the ones that failed, while the tick's core budget lasts
  const failed = res.map((r, k) => r ? -1 : k).filter(k => k >= 0);
  for (const k of failed) { if (coreBlocked || coreN >= CORE_MAX) break; res[k] = await one(list[k]); }
  return { ...extBuild(env, m, list, res, detail), err, blocked: coreBlocked };
}
function extList(detail) {
  const list = [];
  for (const t of Object.values(detail?.teams || {})) for (const p of t.players || []) if (p.st || p.si) list.push([t.id, p]);
  return list;
}
// res[i] = [tid, p, o] or null for list[i]; o holds our px keys
function extBuild(env, m, list, res, detail) {
  const ok = res.filter(Boolean);
  if (ok.length < list.length * 0.6) return { state: null, ok: ok.length, total: list.length };
  // seasons without the detailed feed answer with all zeros
  if (!ok.some(([, , o]) => (o.pas || 0) > 0 || (o.tch || 0) > 0 || (o.tk || 0) > 0)) return { state: 2, ok: ok.length, total: list.length };
  const xe = estimatePx(detail, ok) ? 1 : null;
  const rows = ok.map(([tid, p, o]) => '(' + [p.id, m.id, m.season, tid, m.kickoff, p.pos === 'SUB' ? null : (p.pos || null), p.s?.mins || 0, ...PXM.map(k => o[k] ?? null), xe].map(lit).join(',') + ')');
  return { state: 1, ok: ok.length, total: list.length, stmt: env.DB.prepare('INSERT OR REPLACE INTO px(' + PXCOLS.join(',') + ',xe) VALUES ' + rows.join(',')) };
}
async function fetchOld(env, m) {
  const now = Date.now();
  let s;
  try { s = await espn(ESPN + m.league + '/summary?event=' + m.id); }
  catch (e) {
    const fails = (m.detail_fails || 0) + 1;
    await env.DB.prepare('UPDATE matches SET detail_try=?, detail_fails=?' + (fails >= 4 ? ", detail_state='gave_up'" : '') + ' WHERE id=?').bind(now, fails, m.id).run();
    return 'summary';
  }
  const p = parseSummary(s);
  // detailed stats only exist from last season on
  let ext = { state: 2 };
  if (p.final && m.season >= curSeason(new Date(now)) - 1) ext = await extRows(env, m, p.detail);
  const stmts = [env.DB.prepare('UPDATE matches SET detail=?, detail_state=?, detail_try=?, detail_fails=0, ext=?, ext_try=? WHERE id=?').bind(JSON.stringify(p.detail), p.final ? 'final' : 'gave_up', now, ext.state, now, m.id)];
  const rows = [];
  for (const t of Object.values(p.detail.teams)) for (const pl of t.players) {
    if (!pl.st && !pl.si) continue;
    const S = pl.s;
    rows.push('(' + [pl.id, m.id, m.season, m.league, t.id, m.kickoff, pl.pos === 'SUB' ? null : pl.pos, pl.st, S.mins, S.goals || 0, S.assists || 0, S.shots || 0, S.sot || 0, S.saves || 0, S.conc || 0].map(lit).join(',') + ')');
  }
  if (p.final && rows.length) stmts.push(env.DB.prepare('INSERT OR REPLACE INTO pold(player_id,match_id,season,league,team_id,kickoff,pos,starter,mins,goals,assists,shots,sot,saves,conc) VALUES ' + rows.join(',')));
  if (ext.stmt) stmts.push(ext.stmt);
  await env.DB.batch(stmts);
  return ext.state === 1 ? 'ext' : 'summary';
}
// one old match per tick when it needs detailed stats (~30 requests), up to 3 when it only needs the summary
async function tickOld(env, now) {
  const cs = curSeason(new Date(now)), curStart = seasonStart(cs);
  // the month imports land on the day of the first seed: start the per-match backfill the next UTC day to spread the writes
  const sd = await kvGet(env, 'seedold:' + (cs - 1));
  const startOk = sd && iso(sd.at).slice(0, 10) < iso(now).slice(0, 10);
  let did = false;
  if (startOk) {
    const ms = (await env.DB.prepare(`SELECT id, league, kickoff, season, detail_fails FROM matches WHERE (detail_state IS NULL OR detail_state='lineup') AND kickoff<? AND kickoff>=?
      AND completed=1 AND COALESCE(detail_try,0)<? ORDER BY kickoff DESC LIMIT 3`).bind(curStart, seasonStart(cs - OLD_SEASONS), now - 30 * MIN).all()).results || [];
    for (const m of ms) { did = true; if ((await fetchOld(env, m)) === 'ext' || m.season >= cs - 1) break; }
  }
  if (new Date(now).getUTCMinutes() === 17) {
    const lo = seasonStart(cs - OLD_SEASONS);
    const a = await env.DB.prepare("SELECT COUNT(*) n, SUM(CASE WHEN completed=1 AND (detail_state IS NULL OR detail_state='lineup') THEN 1 ELSE 0 END) left FROM matches WHERE kickoff>=? AND kickoff<?").bind(lo, curStart).first();
    const keys = [];
    for (let s = cs - OLD_SEASONS; s < cs; s++) for (const lg of OLD_LEAGUES) for (const ym of seasonMonths(s)) keys.push(lit('month:' + lg + ':' + ym));
    const j = await env.DB.prepare('SELECT COUNT(*) n FROM jobs WHERE k IN (' + keys.join(',') + ')').first();
    const x = await env.DB.prepare("SELECT COUNT(*) n FROM matches WHERE ext IS NULL AND detail_state='final' AND kickoff>=?").bind(curStart).first();
    await kvSet(env, 'old:prog', { total: a.n || 0, left: a.left || 0, monthsLeft: j.n || 0, extLeft: x.n || 0, at: now });
  }
  return did;
}
// detailed stats for this season's finished matches (newest first)
async function tickExt(env, now) {
  const cs = curSeason(new Date(now));
  // the first deploy ran this next to other fetches and ran out of subrequests: every match gave up. Retry them once.
  if (!(await kvGet(env, 'extreset:2'))) {
    await env.DB.prepare("UPDATE matches SET ext=NULL, ext_fail=0, ext_try=NULL WHERE (ext=3 OR ext_fail>0) AND kickoff>=?").bind(seasonStart(cs - 1)).run();
    await kvSet(env, 'extreset:2', { at: now });
  }
  // this season first (newest first), then last season's matches whose detailed stats failed during the old backfill
  const m = await env.DB.prepare(`SELECT id, league, kickoff, season, detail, ext_fail FROM matches WHERE ext IS NULL AND detail_state='final' AND kickoff>=?
    AND COALESCE(ext_try,0)<? ORDER BY kickoff DESC LIMIT 1`).bind(seasonStart(cs - 1), now - 20 * MIN).first();
  if (!m) return false;
  let ext;
  try { ext = await extRows(env, m, m.detail ? JSON.parse(m.detail) : null); } catch (e) { ext = { state: null, err: String(e && e.message || e).slice(0, 200) }; }
  try { await kvSet(env, 'ext:last', { at: now, id: m.id, state: ext.state ?? null, ok: ext.ok ?? null, total: ext.total ?? null, blocked: !!coreBlocked, err: ext.err || null }); } catch (e) { }
  // a blocked core API is not this match's fault: try again later without counting it
  const fails = ext.state == null ? (m.ext_fail || 0) + (coreBlocked ? 0 : 1) : 0;
  const state = ext.state ?? (fails >= 5 ? 3 : null);
  const stmts = [env.DB.prepare('UPDATE matches SET ext=?, ext_try=?, ext_fail=?, xv=? WHERE id=?').bind(state, now, fails, state === 1 ? 1 : null, m.id)];
  if (ext.stmt) stmts.push(ext.stmt);
  await env.DB.batch(stmts);
  return true;
}
async function getSquad(env, league, team) {
  const k = 'squad:' + team;
  let squad = await kvGet(env, k, DAY);
  if (squad) return squad;
  try {
    const j = await espn(ESPN + league + '/teams/' + team + '/roster');
    squad = { players: (j.athletes || []).map(a => ({ id: String(a.id), name: a.displayName, no: a.jersey || '', age: a.age || null, nat: a.citizenship || '', pos: a.position?.abbreviation || '', posName: a.position?.displayName || '', inj: (a.injuries || []).length ? 1 : 0 })) };
    await kvSet(env, k, squad);
  } catch (e) { squad = await kvGet(env, k); }
  return squad;
}
function posGroup(pos) {
  const p = String(pos || '').toUpperCase();
  if (/^G/.test(p)) return 'GK';
  if (/^(CD|CB|LB|RB|LWB|RWB|SW|D)(\b|-|$)/.test(p)) return 'DEF';
  if (/M/.test(p)) return 'MID';
  return 'FWD';
}
const PEAK = { FWD: [24, 29], MID: [25, 30], DEF: [26, 31], GK: [27, 33] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const p90 = (x, mins) => mins > 0 ? x * 90 / mins : 0;
// metric catalogue: base = from pstats/pold (goals etc.), px = detailed feed; sum of several keys allowed
const MET = {
  g: { zh: '进球', en: 'Goals', base: ['g'] }, a: { zh: '助攻', en: 'Assists', base: ['a'] }, ga: { zh: '进球+助攻', en: 'Goals + assists', base: ['g', 'a'] },
  sh: { zh: '射门', en: 'Shots', base: ['sh'] }, sot: { zh: '射正', en: 'Shots on target', base: ['sot'] },
  xg: { zh: '预期进球 xG', en: 'Expected goals (xG)', px: ['xg'] }, xa: { zh: '预期助攻 xA', en: 'Expected assists (xA)', px: ['xa'] },
  kp: { zh: '创造射门机会', en: 'Chances created', px: ['kp'] }, pasa: { zh: '成功传球', en: 'Accurate passes', px: ['pasa'] },
  ft3: { zh: '进攻三区成功传球', en: 'Final-third passes', px: ['ft3'] }, prog: { zh: '带球推进', en: 'Progressive carries', px: ['prog'] },
  drb: { zh: '过人成功', en: 'Dribbles won', px: ['drb'] }, tch: { zh: '触球', en: 'Touches', px: ['tch'] },
  tkint: { zh: '抢断+拦截', en: 'Tackles + interceptions', px: ['tk', 'itc'] }, rec: { zh: '夺回球权', en: 'Ball recoveries', px: ['rec'] },
  clr: { zh: '解围', en: 'Clearances', px: ['clr'] }, blk: { zh: '封堵射门', en: 'Blocks', px: ['blk'] },
  dw: { zh: '对抗成功', en: 'Duels won', px: ['dw'] }, aw: { zh: '争顶成功', en: 'Aerials won', px: ['aw'] },
};
// per-position weights (per-90 value relative to the average regular player in the same position)
const WEIGHTS = {
  FWD: { g: .2, xg: .2, sot: .1, a: .1, xa: .1, kp: .1, drb: .1, tch: .1 },
  MID: { ga: .1, xa: .15, kp: .15, pasa: .15, ft3: .1, prog: .1, tkint: .15, rec: .1 },
  DEF: { tkint: .25, clr: .15, rec: .1, dw: .15, aw: .1, pasa: .15, blk: .1 },
};
const TABLE = {
  FWD: ['g', 'xg', 'sh', 'sot', 'xa', 'kp', 'drb', 'tch'],
  MID: ['ga', 'xa', 'kp', 'pasa', 'ft3', 'prog', 'tkint', 'rec'],
  DEF: ['tkint', 'clr', 'rec', 'dw', 'aw', 'blk', 'pasa'],
  GK: [],
};
function agg(rows) {
  const t = { n: 0, st: 0, mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, pts: 0, gf: 0, ga: 0, tn: 0, xm: {}, x: {} };
  for (const k of PXM) { t.x[k] = 0; t.xm[k] = 0; }
  for (const r of rows) {
    t.n++; t.st += r.starter ? 1 : 0; t.mins += r.mins || 0; t.g += r.goals || 0; t.a += r.assists || 0; t.sh += r.shots || 0; t.sot += r.sot || 0; t.sv += r.saves || 0; t.cc += r.conc || 0;
    if (r.home_score != null) { const home = r.team_id === r.home_id; const f = home ? r.home_score : r.away_score, g = home ? r.away_score : r.home_score; t.gf += f; t.ga += g; t.pts += f > g ? 3 : f === g ? 1 : 0; t.tn++; }
    if (r.px) for (const k of PXM) if (r.px[k] != null) { t.x[k] += r.px[k]; t.xm[k] += r.mins || 0; }
  }
  return t;
}
// per-90 value of a catalogue metric; null when there is no data behind it
function m90(t, key) {
  const d = MET[key];
  if (d.base) return t.mins >= 1 ? p90(d.base.reduce((s, k) => s + t[k], 0), t.mins) : null;
  const mins = Math.min(...d.px.map(k => t.xm[k]));
  return mins >= 1 ? p90(d.px.reduce((s, k) => s + t.x[k], 0), mins) : null;
}
function mMins(t, key) { const d = MET[key]; return d.base ? t.mins : Math.min(...d.px.map(k => t.xm[k])); }
const pacc = t => t.xm.pas > 0 && t.x.pas > 0 ? t.x.pasa / t.x.pas : null;
const svPct = t => (t.sv + t.cc) > 0 ? t.sv / (t.sv + t.cc) : null;
// ratio of recent vs usual, shrunk toward 1 with 2 matches' worth of the usual rate so tiny samples don't swing it
function shrunk(rv, rmins, uv) {
  if (rv == null || uv == null) return null;
  if (!(uv > 0)) return rv > 0 ? 1.5 : 1;
  const n = rmins / 90;
  return ((rv * n + uv * 2) / (n + 2)) / uv;
}
// average per-90 for regular players of each position group this season (cached 12h)
async function norms(env) {
  const cs = curSeason(), k = 'pxnorm:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const [b, x] = await Promise.all([
    env.DB.prepare('SELECT pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc FROM pstats WHERE kickoff>=? AND mins>0 AND pos IS NOT NULL GROUP BY pos').bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT pos, ' + PXM.map(k => 'SUM(CASE WHEN ' + k + ' IS NOT NULL THEN mins ELSE 0 END) m_' + k + ', SUM(' + k + ') ' + k).join(', ') + ' FROM px WHERE season=? AND mins>0 AND pos IS NOT NULL GROUP BY pos').bind(cs).all(),
  ]);
  const G = {};
  const g0 = () => { const t = { n: 0, st: 0, mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {} }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = G[posGroup(r.pos)] = G[posGroup(r.pos)] || g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; }
  for (const r of x.results || []) { const t = G[posGroup(r.pos)] = G[posGroup(r.pos)] || g0(); for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const out = {};
  for (const [grp, t] of Object.entries(G)) {
    const o = {};
    for (const key of Object.keys(MET)) { const v = mMins(t, key) >= 900 ? m90(t, key) : null; if (v != null) o[key] = v; }
    o.pacc = pacc(t); o.svp = svPct(t); o.gp90 = t.xm.gp > 0 ? p90(t.x.gp, t.xm.gp) : 0;
    out[grp] = o;
  }
  await kvSet(env, k, out);
  return out;
}
const L2 = x => Math.log2(clamp(x, 0.25, 4));
// ----- percentiles vs every regular player in the same position group this season (cached 12h) -----
const PCT_MIN = 450;
const RADAR = {
  FWD: ['g', 'xg', 'sh', 'sot', 'xa', 'kp', 'drb', 'tch'],
  MID: ['ga', 'xa', 'kp', 'pasa', 'ft3', 'prog', 'tkint', 'rec'],
  DEF: ['tkint', 'clr', 'rec', 'dw', 'aw', 'blk', 'pasa', 'pacc'],
  GK: ['svp', 'sv', 'gp', 'cc'],
};
const PCT_EXTRA = { pacc: { zh: '传球成功率', en: 'Pass accuracy', pct: 1 }, svp: { zh: '扑救率', en: 'Save %', pct: 1 }, sv: { zh: '扑救', en: 'Saves' }, gp: { zh: '扑出的预期进球', en: 'Goals prevented' }, cc: { zh: '失球（越少越好）', en: 'Goals conceded (fewer is better)', low: 1 } };
// value of a radar metric for an aggregate; null when the sample is too small to compare
function pctVal(t, key) {
  if (key === 'pacc') return t.xm.pas >= PCT_MIN ? pacc(t) : null;
  if (key === 'svp') return t.mins >= PCT_MIN && (t.sv + t.cc) >= 10 ? svPct(t) : null;
  if (key === 'sv') return t.mins >= PCT_MIN ? p90(t.sv, t.mins) : null;
  if (key === 'cc') return t.mins >= PCT_MIN ? p90(t.cc, t.mins) : null;
  if (key === 'gp') return t.xm.gp >= PCT_MIN ? p90(t.x.gp, t.xm.gp) : null;
  return mMins(t, key) >= PCT_MIN ? m90(t, key) : null;
}
async function pctDists(env) {
  const cs = curSeason(), k = 'pxdist:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const [b, x] = await Promise.all([
    env.DB.prepare('SELECT player_id, pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc FROM pstats WHERE kickoff>=? AND mins>0 GROUP BY player_id, pos').bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT player_id, ' + PXM.map(kk => 'SUM(CASE WHEN ' + kk + ' IS NOT NULL THEN mins ELSE 0 END) m_' + kk + ', SUM(' + kk + ') ' + kk).join(', ') + ' FROM px WHERE season=? AND mins>0 GROUP BY player_id').bind(cs).all(),
  ]);
  const P = {};
  const g0 = () => { const t = { mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {}, pm: {} }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = P[r.player_id] ??= g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; if (r.pos) t.pm[r.pos] = (t.pm[r.pos] || 0) + (r.mins || 0); }
  for (const r of x.results || []) { const t = P[r.player_id]; if (!t) continue; for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const out = {};
  for (const t of Object.values(P)) {
    const pos = Object.keys(t.pm).sort((p, q) => t.pm[q] - t.pm[p] || (p < q ? -1 : 1))[0]; if (!pos || t.mins < PCT_MIN) continue;
    const grp = posGroup(pos), o = out[grp] ??= { n: 0 }; o.n++;
    for (const key of RADAR[grp]) { const v = pctVal(t, key); if (v != null) (o[key] ??= []).push(+v.toFixed(4)); }
  }
  for (const o of Object.values(out)) for (const [key, a] of Object.entries(o)) if (Array.isArray(a)) a.sort((p, q) => p - q);
  await kvSet(env, k, out);
  return out;
}
// share of the pool below v (ties count half); flipped when fewer is better
function pctOf(arr, v, low) {
  let lo = 0, eq = 0; for (const x of arr) { if (x < v - 1e-9) lo++; else if (Math.abs(x - v) <= 1e-9) eq++; }
  const p = (lo + eq / 2) / arr.length; return low ? 1 - p : p;
}
async function apiRating(env, id) {
  const ck = 'rt2:' + id;
  const cached = await kvGet(env, ck, 30 * MIN);
  if (cached) return json(cached, 200, 300);
  const cs = curSeason(), curStart = seasonStart(cs);
  const [curR, oldR, oldP, pxR, prog, N] = await Promise.all([
    env.DB.prepare(`SELECT p.match_id, p.team_id, p.tname, p.league, p.kickoff, p.name, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.saves, p.conc,
      m.home_id, m.away_id, m.home_score, m.away_score FROM pstats p JOIN matches m ON m.id=p.match_id WHERE p.player_id=? AND p.kickoff>=? ORDER BY p.kickoff`).bind(id, curStart).all(),
    env.DB.prepare('SELECT match_id, season, league, team_id, pos, starter, mins, goals, assists, shots, sot, saves, conc FROM pold WHERE player_id=?').bind(id).all(),
    env.DB.prepare('SELECT p.match_id, m.season, p.league, p.team_id, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.saves, p.conc FROM pstats p JOIN matches m ON m.id=p.match_id WHERE p.player_id=? AND p.kickoff<?').bind(id, curStart).all(),
    env.DB.prepare('SELECT match_id, ' + PXM.join(', ') + ' FROM px WHERE player_id=?').bind(id).all(),
    kvGet(env, 'old:prog'),
    norms(env),
  ]);
  const D = await pctDists(env);
  const PX = {};
  for (const r of pxR.results || []) PX[r.match_id] = r;
  const cur = (curR.results || []).filter(r => r.mins > 0);
  if (!cur.length) return json({ error: 'no data' }, 404);
  for (const r of cur) r.px = PX[r.match_id] || null;
  const last = cur[cur.length - 1];
  const team = last.team_id;
  const posCount = {};
  for (const r of cur) if (r.pos) posCount[r.pos] = (posCount[r.pos] || 0) + (r.mins || 0);
  const pos = Object.keys(posCount).sort((a, b) => posCount[b] - posCount[a] || (a < b ? -1 : 1))[0] || last.pos || '';
  const grp = posGroup(pos);
  const norm = N[grp] || {};
  // past seasons: pold plus any old matches someone opened (stored in pstats)
  const seen = new Set();
  const past = [];
  for (const r of [...(oldR.results || []), ...(oldP.results || [])]) { if (seen.has(r.match_id) || !(r.mins > 0)) continue; seen.add(r.match_id); r.px = PX[r.match_id] || null; past.push(r); }

  const all = agg(cur);
  const detailedMins = all.xm.tk || 0;
  const detailed = detailedMins >= 270;
  const recentRows = cur.slice(-5), restRows = cur.slice(0, -5);
  const recent = agg(recentRows), rest = agg(restRows);
  // usual level = earlier this season (or the whole season when that is too short)
  const usual = rest.mins >= 450 ? rest : all;
  const teamBase = rest.tn >= 3 ? rest : all;
  const ppg = t => t.tn ? t.pts / t.tn : null;
  const gaPer = t => t.tn ? t.ga / t.tn : null;

  // ----- form: weighted change of each metric vs his usual level -----
  const changes = [];
  let mix = 0, wsum = 0;
  const W = WEIGHTS[grp] || {};
  for (const [key, w] of Object.entries(W)) {
    const rv = m90(recent, key), uv = m90(usual, key);
    if (rv == null || uv == null || mMins(recent, key) < 90) continue;
    const r = shrunk(rv, mMins(recent, key), uv);
    mix += w * L2(r); wsum += w;
    changes.push({ k: key, zh: MET[key].zh, en: MET[key].en, recent: rv, usual: uv, ratio: rv / Math.max(uv, 1e-6) });
  }
  // the team's results count a little for everyone, and more for defenders and keepers
  const rPpg = ppg(teamBase) ? ((recent.pts + ppg(teamBase) * 2) / (recent.tn + 2)) / Math.max(0.3, ppg(teamBase)) : 1;
  const rGa = gaPer(teamBase) != null ? (gaPer(teamBase) + 0.3) / (((recent.ga + gaPer(teamBase) * 2) / (recent.tn + 2)) + 0.3) : 1;
  if (grp === 'GK') {
    const us = svPct(usual), rs = svPct(recent);
    const rSv = us && rs != null ? ((recent.sv + us * 6) / (recent.sv + recent.cc + 6)) / us : 1;
    const gpR = recent.xm.gp > 0 ? p90(recent.x.gp, recent.xm.gp) : null, gpU = usual.xm.gp > 0 ? p90(usual.x.gp, usual.xm.gp) : null;
    mix = 0.45 * L2(rSv) + (gpR != null && gpU != null ? 0.35 * clamp(gpR - gpU, -1, 1) : 0) + 0.2 * L2(rGa); wsum = 1;
  } else if (grp === 'DEF') { mix += 0.25 * L2(rGa) + 0.1 * L2(rPpg); wsum += 0.35; }
  else { mix += 0.1 * L2(rPpg); wsum += 0.1; }
  const enough = cur.length >= 4 && wsum > 0;
  const formScore = enough ? Math.round(clamp(50 + 35 * mix / wsum, 5, 99)) : null;

  // ----- level: this season per 90 vs the average regular player in his position -----
  const strengths = [], weak = [];
  let q = 0, qw = 0;
  for (const [key, w] of Object.entries(W)) {
    const v = m90(all, key), nv = norm[key];
    if (v == null || !(nv > 0) || mMins(all, key) < 270) continue;
    const r = v / nv;
    q += w * L2(Math.min(r, 3)); qw += w;
    const item = { k: key, zh: MET[key].zh, en: MET[key].en, v, norm: nv, ratio: r };
    if (r >= 1.3) strengths.push(item); else if (r <= 0.7) weak.push(item);
  }
  const pa = pacc(all);
  if (pa != null && norm.pacc && grp !== 'FWD') { const d = pa - norm.pacc; q += 0.1 * clamp(d * 10, -1, 1); qw += 0.1; if (d >= 0.04) strengths.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', v: pa, norm: norm.pacc, pct: 1 }); if (d <= -0.06) weak.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', v: pa, norm: norm.pacc, pct: 1 }); }
  let levelScore = qw > 0 ? Math.round(clamp(50 + 45 * q / qw, 5, 99)) : null;
  if (grp === 'GK') {
    const sp = svPct(all), gp90 = all.xm.gp > 0 ? p90(all.x.gp, all.xm.gp) : null;
    levelScore = sp == null ? null : Math.round(clamp(50 + 150 * (sp - (norm.svp || 0.68)) + (gp90 != null ? 60 * (gp90 - (norm.gp90 || 0)) : 0), 5, 99));
  }
  strengths.sort((a, b) => (b.ratio || 1) - (a.ratio || 1)); weak.sort((a, b) => (a.ratio || 1) - (b.ratio || 1));

  // ----- team context this season -----
  const tm = (await env.DB.prepare('SELECT id, kickoff, home_id, away_id, home_score, away_score FROM matches WHERE (home_id=? OR away_id=?) AND completed=1 AND kickoff>=? ORDER BY kickoff').bind(team, team, curStart).all()).results || [];
  const res = m => { const home = m.home_id === team; const f = home ? m.home_score : m.away_score, g = home ? m.away_score : m.home_score; return { f, g, pts: f > g ? 3 : f === g ? 1 : 0 }; };
  const tAgg = list => { const t = { n: 0, pts: 0, gf: 0, ga: 0 }; for (const m of list) { if (m.home_score == null) continue; const r = res(m); t.n++; t.pts += r.pts; t.gf += r.f; t.ga += r.g; } return t; };
  const teamAll = tAgg(tm), teamRecent = tAgg(tm.slice(-5));
  const started = new Set(cur.filter(r => r.starter).map(r => r.match_id));
  const withT = tAgg(tm.filter(m => started.has(m.id))), withoutT = tAgg(tm.filter(m => !started.has(m.id)));

  // ----- fit: coach trust, his part in the team's play, team with vs without him -----
  const minsShare = teamAll.n ? clamp(all.mins / (teamAll.n * 90), 0, 1) : 0;
  const sTrust = clamp(minsShare / 0.85, 0, 1);
  let invShare = null, sRole;
  if (grp === 'FWD' || grp === 'MID') { invShare = all.gf > 0 ? Math.min(1, (all.g + all.a) / all.gf) : 0; sRole = clamp(invShare / (grp === 'FWD' ? 0.4 : 0.22) * 0.75, 0, 1); }
  else { const gpg = all.tn ? all.ga / all.tn : 1.4; sRole = clamp(1 - (gpg - 0.6) / 1.4, 0, 1); }
  let sWW = null;
  if (withoutT.n >= 3 && withT.n >= 3) sWW = clamp(0.5 + (withT.pts / withT.n - withoutT.pts / withoutT.n) / 1.5, 0, 1);
  const fitScore = Math.round(100 * (sWW == null ? (0.5 * sTrust + 0.5 * sRole) : (0.35 * sTrust + 0.35 * sRole + 0.3 * sWW)));

  // ----- career: per season, age, peak window -----
  const bySeason = {};
  for (const r of past) (bySeason[r.season] = bySeason[r.season] || []).push(r);
  bySeason[cs] = cur;
  const seasons = Object.keys(bySeason).map(Number).sort((a, b) => b - a).map(s => {
    const t = agg(bySeason[s]);
    return { s, n: t.n, st: t.st, mins: t.mins, g: t.g, a: t.a, sh: t.sh, sot: t.sot, sv: t.sv, cc: t.cc, tkint: m90(t, 'tkint'), pasa: m90(t, 'pasa'), xg: m90(t, 'xg'), _t: t };
  });
  const key = x => grp === 'GK' ? svPct(x._t) : grp === 'DEF' ? (x.tkint != null && x._t.xm.tk >= 900 ? x.tkint + (m90(x._t, 'clr') || 0) : null) : p90(x.g + x.a, x.mins);
  const prevGood = seasons.filter(x => x.s < cs && x.mins >= 900 && key(x) != null);
  const best = prevGood.length ? Math.max(...prevGood.map(key)) : null;
  const curKey = key(seasons.find(x => x.s === cs));
  const trend = best && curKey != null ? curKey / Math.max(best, 1e-6) : null;
  for (const x of seasons) delete x._t;
  const league = cur.slice().reverse().find(r => OLD_LEAGUES.includes(r.league))?.league || last.league;
  let age = null;
  try { const sq = await getSquad(env, league, team); age = sq?.players?.find(p => p.id === String(id))?.age || null; } catch (e) { }
  const win = PEAK[grp];
  const phase = age == null ? null : age < win[0] ? 'rising' : age <= win[1] ? 'peak' : 'late';
  const oldDone = prog && prog.monthsLeft === 0 && prog.left === 0;
  let career;
  if (trend == null) career = oldDone || prevGood.length ? 'nohist' : 'pending';
  else if (trend >= 0.9 && phase !== 'late') career = phase === 'rising' && trend >= 1.05 ? 'rising' : 'peak';
  else if (trend >= 0.9) career = 'holding';
  else if (phase === 'late') career = 'declining';
  else career = 'below';

  // ----- why: the main cause of a dip -----
  const teamDown = teamAll.n >= 6 && teamRecent.n >= 3 && (teamRecent.pts / teamRecent.n) < (teamAll.pts / teamAll.n) * 0.75;
  let cause = null;
  const finishing = { xgR: null, gMinusXg: null };
  if (recent.xm.xg >= 90 && usual.xm.xg >= 90) { finishing.xgR = m90(recent, 'xg') / Math.max(m90(usual, 'xg'), 1e-6); finishing.gMinusXg = recent.g - recent.x.xg; finishing.xg = recent.x.xg; }
  if (formScore != null && formScore < 45) {
    if (grp === 'FWD' || grp === 'MID') {
      if (finishing.xgR != null) cause = finishing.xgR >= 0.85 && finishing.gMinusXg <= -0.8 ? 'finishing' : finishing.xgR < 0.85 ? 'chances' : 'involvement';
      else { const rSh = shrunk(m90(recent, 'sh'), recent.mins, m90(usual, 'sh')) || 1; cause = rSh >= 0.85 ? 'finishing' : 'chances'; }
    } else cause = 'team';
  }
  let verdict;
  if (formScore == null) verdict = 'insufficient';
  else if (formScore >= 65) verdict = 'hot';
  else if (formScore >= 45) verdict = 'normal';
  else if (career === 'declining') verdict = 'decline';
  else verdict = 'dip';
  changes.sort((a, b) => Math.abs(Math.log(b.ratio || 1)) - Math.abs(Math.log(a.ratio || 1)));
  const tableKeys = TABLE[grp];
  const table = tableKeys.map(k => ({ k, zh: MET[k].zh, en: MET[k].en, recent: m90(recent, k), usual: m90(usual, k), norm: norm[k] ?? null })).filter(r => r.recent != null || r.usual != null);
  if (grp !== 'GK') table.push({ k: 'pacc', zh: '传球成功率', en: 'Pass accuracy', pct: 1, recent: pacc(recent), usual: pacc(usual), norm: norm.pacc ?? null });
  if (grp === 'FWD' || grp === 'MID') table.push({ k: 'conv', zh: '射门转化率', en: 'Shot conversion', pct: 1, recent: recent.sh ? recent.g / recent.sh : null, usual: usual.sh ? usual.g / usual.sh : null, norm: null });
  if (grp === 'GK') {
    table.push({ k: 'svp', zh: '扑救率', en: 'Save %', pct: 1, recent: svPct(recent), usual: svPct(usual), norm: norm.svp ?? null });
    table.push({ k: 'cc', zh: '失球', en: 'Goals conceded', recent: p90(recent.cc, recent.mins), usual: p90(usual.cc, usual.mins), norm: null });
    table.push({ k: 'gp', zh: '扑出的预期进球', en: 'Goals prevented', recent: recent.xm.gp ? p90(recent.x.gp, recent.xm.gp) : null, usual: usual.xm.gp ? p90(usual.x.gp, usual.xm.gp) : null, norm: norm.gp90 ?? null });
  }
  table.push({ k: 'ppg', zh: '球队场均得分', en: 'Team points / game', raw: 1, recent: ppg(recent), usual: ppg(teamBase), norm: null });
  // percentile in his position group (whole season so far; needs 450+ minutes, and a pool of 10+ players per metric)
  let pctl = null;
  if (all.mins >= PCT_MIN && D[grp]) {
    const rows = [];
    for (const key of RADAR[grp]) {
      const v = pctVal(all, key), arr = D[grp][key];
      if (v == null || !arr || arr.length < 10) continue;
      const meta = MET[key] || PCT_EXTRA[key];
      rows.push({ k: key, zh: meta.zh, en: meta.en, pct: meta.pct ? 1 : 0, low: PCT_EXTRA[key]?.low ? 1 : 0, v, p: Math.round(100 * pctOf(arr, +v.toFixed(4), PCT_EXTRA[key]?.low)), n: arr.length });
    }
    if (rows.length >= 3) pctl = { pool: D[grp].n, rows };
  }
  const out = {
    id: String(id), name: last.name, team, tname: last.tname, pos, grp, age, window: win, phase, detailed, pctl,
    form: { score: formScore, n: recent.n, st: recent.st },
    level: { score: levelScore, strengths: strengths.slice(0, 3), weak: weak.slice(0, 3) },
    changes: changes.filter(c => c.ratio <= 0.8 || c.ratio >= 1.25).slice(0, 3), finishing, cause, teamDown, team_recent: teamRecent, team_all: teamAll,
    table,
    fit: { score: fitScore, minsShare, invShare, with: withT, without: withoutT },
    career: { state: career, trend, seasons },
    verdict, prog: prog || null,
  };
  await kvSet(env, ck, out);
  return json(out, 200, 300);
}

// ---------- team strength ----------
// Attack/defence from goals (xG later), shrunk toward the league average by TM_K goals.
// TM_K=6 was the best of 1..12 when backtested on 2026/27 top-5 league matches (log loss 0.988 vs 1.059 base rates, 1.106 table order).
const TM_K = 3;
// Team strength model (Maher-style Poisson with shrinkage toward league average).
// ms: [{home_id, away_id, hg, ag}] finished league matches. k: prior strength in goals.
function tmFit(ms, k = 4, it = 40) {
  const T = {};
  const t = id => T[id] ??= { id, n: 0, gf: 0, ga: 0, att: 1, def: 1 };
  let H = 0, A = 0, W = 0;
  // m.wt: weight of a match (last season's matches count less); m.old: not part of this season's games played
  for (const m of ms) { const q = m.wt ?? 1; H += q * m.hg; A += q * m.ag; W += q; const h = t(m.home_id), a = t(m.away_id); if (!m.old) { h.n++; a.n++; } h.gf += q * m.hg; h.ga += q * m.ag; a.gf += q * m.ag; a.ga += q * m.hg; }
  W = W || 1; H = Math.max(0.3, H / W); A = Math.max(0.3, A / W);
  const L = Object.values(T);
  for (let i = 0; i < it; i++) {
    for (const x of L) x.ea = x.ed = 0;
    for (const m of ms) { const h = T[m.home_id], a = T[m.away_id], q = m.wt ?? 1;
      h.ea += q * H * a.def; a.ea += q * A * h.def;   // expected goals scored if att=1
      h.ed += q * A * a.att; a.ed += q * H * h.att;   // expected goals conceded if def=1
    }
    for (const x of L) { x.att = (x.gf + k) / (x.ea + k); x.def = (x.ga + k) / (x.ed + k); }
    const ma = L.reduce((s, x) => s + x.att, 0) / L.length, md = L.reduce((s, x) => s + x.def, 0) / L.length;
    for (const x of L) { x.att /= ma; x.def /= md; }
  }
  return { H, A, T };
}
function tmPois(l, n = 10) { const p = []; let f = Math.exp(-l); for (let i = 0; i <= n; i++) { p.push(f); f *= l / (i + 1); } return p; }
// P(home win, draw, away win) and expected goals for a fixture
function tmProb(M, hid, aid) {
  const h = M.T[hid] || { att: 1, def: 1 }, a = M.T[aid] || { att: 1, def: 1 };
  const lh = M.H * h.att * a.def, la = M.A * a.att * h.def;
  const ph = tmPois(lh), pa = tmPois(la); let w = 0, d = 0, l = 0;
  for (let i = 0; i < ph.length; i++) for (let j = 0; j < pa.length; j++) { const p = ph[i] * pa[j]; if (i > j) w += p; else if (i === j) d += p; else l += p; }
  const s = w + d + l; return { w: w / s, d: d / s, l: l / s, lh, la };
}
// strength vs a league-average opponent, half home half away: expected points per game
function tmPpg(M, id) {
  const avg = '__avg__'; const T2 = { ...M.T, [avg]: { att: 1, def: 1 } }; const M2 = { ...M, T: T2 };
  const h = tmProb(M2, id, avg), a = tmProb(M2, avg, id);
  return ((3 * h.w + h.d) + (3 * a.l + a.d)) / 2;
}
// Backtest: walk forward by matchday. ms sorted by kickoff, each {kickoff, home_id, away_id, hg, ag}.
// Compares the model with two baselines: league base rates, and "higher in the table wins".
function tmBacktest(ms, opts = {}) {
  const k = opts.k ?? 4, minPlayed = opts.minPlayed ?? 40;
  const R = { model: { ll: 0, br: 0, hit: 0 }, base: { ll: 0, br: 0, hit: 0 }, table: { ll: 0, br: 0, hit: 0 }, n: 0 };
  const res = m => m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
  const add = (o, p, r) => { const q = Math.max(1e-6, p[r]); o.ll += -Math.log(q); o.br += p.reduce((s, x, i) => s + (x - (i === r ? 1 : 0)) ** 2, 0); const best = p.indexOf(Math.max(...p)); if (best === r) o.hit++; };
  // group into rounds of ~matchweeks: a new block whenever a gap of >= 2 days appears
  let i = 0;
  while (i < ms.length) {
    let j = i + 1; while (j < ms.length && (Date.parse(ms[j].kickoff) - Date.parse(ms[j - 1].kickoff)) < 2 * 864e5) j++;
    if (i >= minPlayed) {
      const past = ms.slice(0, i), M = tmFit(tmBlend(past, opts.w || 0).concat(opts.prior || []), k);
      // base rates
      const c = [0, 0, 0]; for (const m of past) c[res(m)]++; const bp = c.map(x => (x + 1) / (past.length + 3));
      // table: ppg per team; favourite = higher ppg; probabilities from past favourite outcomes
      const pp = {}; for (const m of past) { const r = res(m); for (const [id, pts] of [[m.home_id, [3, 1, 0][r]], [m.away_id, [0, 1, 3][r]]]) { const x = pp[id] ??= { p: 0, n: 0 }; x.p += pts; x.n++; } }
      const ppg = id => pp[id] ? pp[id].p / pp[id].n : 1.35;
      const fc = [0, 0, 0]; for (const m of past) { const hf = ppg(m.home_id) >= ppg(m.away_id); const r = res(m); fc[hf ? r : 2 - r]++; } // [fav win, draw, fav lose]
      const fp = fc.map(x => (x + 1) / (past.length + 3));
      for (const m of ms.slice(i, j)) {
        const r = res(m), p = tmProb(M, m.home_id, m.away_id);
        add(R.model, [p.w, p.d, p.l], r); add(R.base, bp, r);
        const hf = ppg(m.home_id) >= ppg(m.away_id); add(R.table, hf ? fp : [fp[2], fp[1], fp[0]], r);
        R.n++;
      }
    }
    i = j;
  }
  for (const key of ['model', 'base', 'table']) { const o = R[key]; o.ll = +(o.ll / R.n).toFixed(4); o.br = +(o.br / R.n).toFixed(4); o.hit = +(o.hit / R.n).toFixed(3); }
  return R;
}

// Team xG per finished match from ESPN team statistics (xG, set-play xG, xG on target). Newest first; old seasons follow once current is done.
const XG_KEYS = ['expectedGoals', 'expectedGoalsSetPlay', 'expectedGoalsOnTarget', 'totalShots', 'touchesInOppBox', 'penAreaEntries', 'touches', 'ppda', 'possWonAtt3rd', 'attemptsIbox'];
function xgStmt(env, id, h, a) {
  const num = v => Number.isFinite(+v) && v !== null && v !== '' ? +(+v).toFixed(3) : null;
  const hx = num(h.expectedGoals), ax = num(a.expectedGoals);
  // ESPN leaves old seasons at zero: no usable xG when both sides are 0 and there were shots
  const ok = hx != null && ax != null && (hx + ax > 0.05 || (+h.totalShots || 0) + (+a.totalShots || 0) === 0);
  const ni = v => Number.isFinite(+v) && v !== null && v !== '' ? Math.round(+v) : null;
  // box touches / entries only count when both sides have touches (old feeds answer zeros)
  const tk = ni(h.touches) > 0 && ni(a.touches) > 0;
  return env.DB.prepare('UPDATE matches SET ' + (ok ? 'hxg=?, axg=?, hxsp=?, axsp=?, hxot=?, axot=?, xgest=NULL, xv=CASE WHEN xgest=1 AND ext=1 THEN NULL ELSE xv END' : 'hxg=COALESCE(?, CASE WHEN xgest IN (1,3) THEN hxg END), axg=COALESCE(?, CASE WHEN xgest IN (1,3) THEN axg END), hxsp=COALESCE(?, CASE WHEN xgest IN (1,3) THEN hxsp END), axsp=COALESCE(?, CASE WHEN xgest IN (1,3) THEN axsp END), hxot=?, axot=?') + ', xgst=?, htib=?, atib=?, hpae=?, apae=?, htch=?, atch=?, hppda=?, appda=?, hpwa=?, apwa=?, hsib=?, asib=?, tv=? WHERE id=?')
    .bind(ok ? hx : null, ok ? ax : null, ok ? num(h.expectedGoalsSetPlay) : null, ok ? num(a.expectedGoalsSetPlay) : null, ok ? num(h.expectedGoalsOnTarget) : null, ok ? num(a.expectedGoalsOnTarget) : null, ok ? 1 : 2,
      tk ? ni(h.touchesInOppBox) : null, tk ? ni(a.touchesInOppBox) : null, tk ? ni(h.penAreaEntries) : null, tk ? ni(a.penAreaEntries) : null, tk ? ni(h.touches) : null, tk ? ni(a.touches) : null,
      tk ? num(h.ppda) : null, tk ? num(a.ppda) : null, tk ? ni(h.possWonAtt3rd) : null, tk ? ni(a.possWonAtt3rd) : null, tk ? ni(h.attemptsIbox) : null, tk ? ni(a.attemptsIbox) : null, tk ? 1 : 2, id);
}
async function tickTeamXg(env) {
  const q = (await env.DB.prepare('SELECT id, league, home_id, away_id, xgfail FROM matches WHERE xgst IS NULL AND completed=1 ORDER BY kickoff DESC LIMIT 2').all()).results || [];
  const stmts = [];
  for (const m of q) {
    try {
      const get = async tid => { const j = await espnCore(env, CORE + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/' + tid + '/statistics/0'); const o = {}; for (const c of j.splits?.categories || []) for (const x of c.stats || []) o[x.name] = x.value; return o; };
      const [h, a] = await Promise.all([get(m.home_id), get(m.away_id)]);
      stmts.push(xgStmt(env, m.id, h, a));
    } catch (e) {
      const f = (m.xgfail || 0) + (coreBlocked ? 0 : 1);
      stmts.push(env.DB.prepare('UPDATE matches SET xgfail=?, xgst=? WHERE id=?').bind(f, f >= 5 ? 3 : null, m.id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return q.length;
}
// fit data: goals, or goals blended with xG (w = xG weight) where the match has xG for both sides
const tmBlend = (ms, w) => !w ? ms : ms.map(m => m.hx == null ? m : { ...m, hg: (1 - w) * m.hg + w * m.hx, ag: (1 - w) * m.ag + w * m.ax });
// Chosen by walk-forward backtests on 2026/27 (342 matches) and checked out of sample on 2017/18 against 538 and closing odds:
// xG half, last season's matches at weight 0.4, shrinkage 3 goals. Log loss 0.952 vs 0.987 goals-only this season.
const TM_XW = 0.5, TM_PRIOR = 0.4;
// last season's league matches as a weak prior (promoted teams have none and start at league average)
async function tmPrior(env, league, season) {
  const k = 'tpr:' + league + ':' + season;
  let c = await kvGet(env, k, DAY);
  if (!c) {
    const r = await env.DB.prepare('SELECT home_id, away_id, home_score hg, away_score ag FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL').bind(league, season).all();
    c = (r.results || []).map(m => [m.home_id, m.away_id, +m.hg, +m.ag]);
    await kvSet(env, k, c);
  }
  return c.map(([home_id, away_id, hg, ag]) => ({ home_id, away_id, hg, ag, old: 1, wt: TM_PRIOR }));
}
// Everything the strength page and the "why the gap" breakdown share: matches, xG, prior, which model, the fit.
async function tmBase(env, league) {
  const season = curSeason();
  const r = await env.DB.prepare('SELECT id, kickoff, home_id, home_name, away_id, away_name, home_score hg, away_score ag, hxg, axg, hxsp, axsp, hxot, axot, xgest FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL ORDER BY kickoff').bind(league, season).all();
  const ms = (r.results || []).map(m => {
    const ok = m.hxg != null && m.axg != null;
    return { id: String(m.id), kickoff: m.kickoff, home_id: m.home_id, home_name: m.home_name, away_id: m.away_id, away_name: m.away_name, hg: +m.hg, ag: +m.ag,
      hx: ok ? +m.hxg : null, ax: ok ? +m.axg : null, hsp: ok ? m.hxsp : null, asp: ok ? m.axsp : null, hot: ok ? m.hxot : null, aot: ok ? m.axot : null, xe: ok && m.xgest === 1 ? 1 : 0 };
  });
  const prior = await tmPrior(env, league, season - 1);
  const xgN = ms.filter(m => m.hx != null).length, cov = ms.length ? xgN / ms.length : 0;
  const xgE = ms.filter(m => m.xe).length, xgK = xgN + (xgE ? 'e' + xgE : ''); // xgE: matches with our own estimate
  // backtests only change when a match finishes or new xG arrives
  let bt = null, btx = null;
  if (ms.length >= 60) {
    const bk = 'tbt:' + league + ':' + ms.length + ':' + xgK + ':' + prior.length, cb = await kvGet(env, bk, 7 * DAY);
    if (cb) ({ bt, btx } = cb);
    else {
      const o = { k: TM_K, minPlayed: Math.round(ms.length * 0.4), prior };
      bt = tmBacktest(ms, o);
      if (cov >= 0.8) btx = tmBacktest(ms, { ...o, w: TM_XW });
      await kvSet(env, bk, { bt, btx });
    }
  }
  const w = btx && btx.model.ll < bt.model.ll ? TM_XW : 0;
  const M = tmFit(tmBlend(ms, w).concat(prior), TM_K);
  // teams of this season only (the prior brings in relegated sides)
  const cur = new Set(); for (const m of ms) { cur.add(m.home_id); cur.add(m.away_id); }
  return { season, ms, prior, M, w, xgN, xgE, xgK, cov, bt, btx, cur };
}

// ---------- why points differ from the rating ----------
// Evidence people already use for "lucky or good": chance quality (xG, or shots on target when xG is missing),
// finishing and goalkeeping against the league norm, one-goal games, goals from the 85th minute on, penalties, red cards, own goals.
const LATE_MIN = 85;
function evMin(s) { const m = String(s || '').match(/(\d+)'?(?:\s*\+\s*(\d+))?/); return m ? { b: +m[1], x: m[2] ? +m[2] : 0 } : null; }
// ev: [{t, m, team, so}] from the stored match detail. Own goals are tagged with the team that benefits (checked on 548 matches).
function matchFacts(ev, hid, aid, hg, ag) {
  const f = { goals: [], pen: [0, 0], pm: [0, 0], og: [0, 0], red: [], ok: false };
  const side = t => t === hid ? 0 : t === aid ? 1 : -1;
  for (const e of ev || []) {
    if (e.so) continue;
    const t = String(e.t || '').toLowerCase(), s = side(e.team), mm = evMin(e.m);
    if (s < 0) continue;
    if (t.includes('red card')) { f.red.push([s, mm ? mm.b + mm.x / 100 : null]); continue; }
    if (t.startsWith('penalty') && !t.includes('scored')) { f.pm[s]++; continue; }
    const og = t.includes('own goal'), pen = t.startsWith('penalty');
    if (!(og || pen || t.startsWith('goal'))) continue;
    if (og) f.og[s]++; if (pen) f.pen[s]++;
    f.goals.push([s, mm ? mm.b : null, mm ? mm.x : 0]);
  }
  const n = [0, 0]; for (const g of f.goals) n[g[0]]++;
  f.ok = n[0] === hg && n[1] === ag && f.goals.every(g => g[1] != null);
  return f;
}
const ptsOf = (a, b) => a > b ? 3 : a === b ? 1 : 0;
function pwdl(lh, la) { const ph = tmPois(lh, 12), pa = tmPois(la, 12); let w = 0, d = 0, l = 0; for (let i = 0; i < ph.length; i++) for (let j = 0; j < pa.length; j++) { const p = ph[i] * pa[j]; if (i > j) w += p; else if (i === j) d += p; else l += p; } const s = w + d + l; return [w / s, d / s, l / s]; }
// ms: [{id, kickoff, home_id, away_id, hg, ag, hx, ax, ev, st}], M: fitted model, M0: same fit with almost no shrinkage
function luckCompute(ms, M, M0) {
  const num = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : null; };
  // league norms
  let G = 0, OG = 0, SOT = 0, nS = 0, X = 0, nX = 0, one = 0, sh = 0, SP = 0;
  const rows = ms.map(m => {
    const st = {}; for (const s of m.st || []) st[s.k] = s;
    const hs = num(st.totalShots?.h), as = num(st.totalShots?.a), hst = num(st.shotsOnTarget?.h), ast = num(st.shotsOnTarget?.a);
    const f = matchFacts(m.ev, m.home_id, m.away_id, m.hg, m.ag);
    if (hst != null && ast != null) { G += m.hg + m.ag - f.og[0] - f.og[1]; OG += f.og[0] + f.og[1]; SOT += hst + ast; sh += (hs || 0) + (as || 0); nS++; }
    if (m.hx != null) { X += m.hx + m.ax; nX++; SP += (m.hsp || 0) + (m.asp || 0); }
    if (Math.abs(m.hg - m.ag) <= 1) one++;
    return { m, hs, as, hst, ast, f };
  });
  const conv = SOT ? G / SOT : 0.3;
  const T = {}, tm = id => T[id] ??= { id, gp: 0, pts: 0, xpts: 0, xpts0: 0, xc: 0, xcN: 0, xs: 0, gf: 0, ga: 0, ogf: 0, oga: 0, sh: 0, sha: 0, sot: 0, sota: 0, nS: 0, gS: 0, gaS: 0, xgf: 0, xga: 0, nX: 0, gX: 0, gaX: 0, spf: 0, spa: 0, otf: 0, ota: 0, nOT: 0, gOT: 0, gaOT: 0, one: [0, 0, 0], late: 0, nL: 0, pen: [0, 0], pm: [0, 0], red: [0, 0] };
  const out = rows.map(({ m, hs, as, hst, ast, f }) => {
    const p = tmProb(M, m.home_id, m.away_id), p0 = tmProb(M0, m.home_id, m.away_id);
    // chance quality: xG if we have it, else shots on target x league conversion
    let cx = null, xs = null;
    if (m.hx != null) { cx = [m.hx, m.ax]; xs = 'xg'; } else if (hst != null && ast != null) { cx = [hst * conv, ast * conv]; xs = 'sot'; }
    const cp = cx ? pwdl(cx[0], cx[1]) : null;
    // score at the end of the 84th minute
    let late = null;
    if (f.ok) { const s = [0, 0]; for (const g of f.goals) if (g[1] < LATE_MIN) s[g[0]]++; late = s; }
    for (const [id, i] of [[m.home_id, 0], [m.away_id, 1]]) {
      const t = tm(id), gf = i ? m.ag : m.hg, ga = i ? m.hg : m.ag, o = 1 - i;
      const P = ptsOf(gf, ga), e = i ? 3 * p.l + p.d : 3 * p.w + p.d, e0 = i ? 3 * p0.l + p0.d : 3 * p0.w + p0.d;
      t.gp++; t.pts += P; t.xpts += e; t.xpts0 += e0; t.gf += gf; t.ga += ga; t.ogf += f.og[i]; t.oga += f.og[o];
      if (cp) { t.xc += i ? 3 * cp[2] + cp[1] : 3 * cp[0] + cp[1]; t.xcN++; if (xs === 'xg') t.xs++; }
      if (hst != null && ast != null) { t.sh += (i ? as : hs) || 0; t.sha += (i ? hs : as) || 0; t.sot += i ? ast : hst; t.sota += i ? hst : ast; t.nS++; t.gS += gf - f.og[i]; t.gaS += ga - f.og[o]; }
      if (m.hx != null) { t.xgf += i ? m.ax : m.hx; t.xga += i ? m.hx : m.ax; t.nX++; t.gX += gf - f.og[i]; t.gaX += ga - f.og[o]; t.spf += (i ? m.asp : m.hsp) || 0; t.spa += (i ? m.hsp : m.asp) || 0; }
      // xG on target: what the shots that hit the target were worth; goals above it = finishing past the keeper, below it on the other side = goalkeeping
      if (m.hot != null && m.aot != null) { t.otf += i ? m.aot : m.hot; t.ota += i ? m.hot : m.aot; t.nOT++; t.gOT += gf - f.og[i]; t.gaOT += ga - f.og[o]; }
      if (Math.abs(gf - ga) <= 1) t.one[gf > ga ? 0 : gf === ga ? 1 : 2]++;
      if (late) { t.late += P - ptsOf(late[i], late[o]); t.nL++; }
      t.pen[0] += f.pen[i]; t.pen[1] += f.pen[o]; t.pm[0] += f.pm[i]; t.pm[1] += f.pm[o];
      for (const r of f.red) t.red[r[0] === i ? 1 : 0]++;
    }
    const r3 = x => +x.toFixed(3), r2 = x => x == null ? null : +x.toFixed(2);
    return { id: m.id, d: m.kickoff, h: m.home_id, a: m.away_id, hg: m.hg, ag: m.ag, p: [r3(p.w), r3(p.d), r3(p.l)],
      s: [hs, as], sot: [hst, ast], cx: cx ? cx.map(r2) : null, xs, cp: cp ? cp.map(r3) : null,
      late, pen: f.pen, pm: f.pm, og: f.og, red: f.red };
  });
  const teams = Object.values(T).map(t => {
    const r1 = x => +x.toFixed(1), r3 = x => +x.toFixed(3);
    return { id: t.id, gp: t.gp, pts: t.pts, xpts: r1(t.xpts), diff: r1(t.pts - t.xpts), shrink: r1((t.pts - t.xpts) - (t.pts - t.xpts0)),
      xc: t.xcN ? r1(t.xc) : null, xcN: t.xcN, xs: t.xs, gf: t.gf, ga: t.ga, ogf: t.ogf, oga: t.oga,
      nS: t.nS, sh: t.sh, sha: t.sha, sot: t.sot, sota: t.sota,
      // finishing: own goals (not own goals) per shot on target; keeping: share of shots on target faced that did not go in
      conv: t.sot ? r3(t.gS / t.sot) : null, save: t.sota ? r3(1 - t.gaS / t.sota) : null,
      gAbove: t.nS ? r1(t.gS - t.sot * conv) : null, gSaved: t.nS ? r1(t.sota * conv - t.gaS) : null,
      nX: t.nX, xgf: r1(t.xgf), xga: r1(t.xga), gAboveX: t.nX ? r1(t.gX - t.xgf) : null, gSavedX: t.nX ? r1(t.xga - t.gaX) : null,
      spf: r1(t.spf), spa: r1(t.spa), nOT: t.nOT, otf: r1(t.otf), ota: r1(t.ota), shotQ: t.nOT ? r1(t.otf - t.xgf) : null, finOT: t.nOT ? r1(t.gOT - t.otf) : null, keepOT: t.nOT ? r1(t.ota - t.gaOT) : null,
      one: t.one, late: t.late, nL: t.nL, pen: t.pen, pm: t.pm, red: t.red };
  }).sort((a, b) => b.diff - a.diff);
  const n = ms.length || 1;
  return { n: ms.length, late: LATE_MIN, norms: { conv: +conv.toFixed(3), sotPg: nS ? +(SOT / nS / 2).toFixed(2) : null, shPg: nS ? +(sh / nS / 2).toFixed(2) : null, xgPg: nX ? +(X / nX / 2).toFixed(2) : null, spPg: nX ? +(SP / nX / 2).toFixed(2) : null, nX, nS, one: +(one / n).toFixed(3) }, teams, matches: out };
}
async function savePreds(env, league, now) {
  const r = await apiTeamRating(env, league);
  if (!r.fix || !r.fix.length) return;
  const soon = (await env.DB.prepare('SELECT id FROM matches WHERE league=? AND completed=0 AND kickoff>? AND kickoff<?').bind(league, iso(now), iso(now + 2 * DAY)).all()).results || [];
  const ids = new Set(soon.map(x => String(x.id)));
  const rows = r.fix.filter(f => ids.has(f[0])).map(f => '(' + [f[0], league, f[3], f[4], now].map(lit).join(',') + ')');
  if (rows.length) await env.DB.prepare('INSERT OR REPLACE INTO pred(match_id, league, pw, pd, t) VALUES ' + rows.join(',')).run();
}
// what the model would have said before each match, using only the matches played on earlier days
function tmWalk(ms, w, prior = [], minPast = prior.length ? 0 : 20) {
  const out = {}; let fit = null, upTo = -1;
  const day = m => String(m.kickoff).slice(0, 10);
  for (let i = 0; i < ms.length; i++) {
    let j = 0; while (j < ms.length && day(ms[j]) < day(ms[i])) j++;
    if (j < minPast) continue;
    if (j !== upTo) { fit = tmFit(tmBlend(ms.slice(0, j), w).concat(prior), TM_K); upTo = j; }
    const p = tmProb(fit, ms[i].home_id, ms[i].away_id); out[ms[i].id] = [+p.w.toFixed(3), +p.d.toFixed(3), +p.l.toFixed(3)];
  }
  return out;
}
async function apiTeamLuck(env, league) {
  const k = 'tl3:' + league;
  const c = await kvGet(env, k, HOUR);
  if (c) return c;
  const B = await tmBase(env, league);
  const r = await env.DB.prepare("SELECT id, json_extract(detail, '$.events') ev, json_extract(detail, '$.stats') st FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL AND away_score IS NOT NULL").bind(league, B.season).all();
  const D = {}; for (const x of r.results || []) { try { D[x.id] = { ev: x.ev ? JSON.parse(x.ev) : [], st: x.st ? JSON.parse(x.st) : [] }; } catch (e) { /* skip */ } }
  const ms = B.ms.map(m => ({ ...m, ...(D[m.id] || { ev: [], st: [] }) }));
  // same data with no prior and almost no shrinkage: the difference is how much the model's caution moved each team
  const M0 = tmFit(tmBlend(B.ms, B.w), 0.5);
  const L = luckCompute(ms, B.M, M0);
  // honest pre-match view: walk-forward chances (no later results used), and the chances actually stored before kickoff where we have them
  const wk = 'twf:' + league + ':' + B.ms.length + ':' + B.xgK + ':' + B.w + ':' + B.prior.length;
  let WF = await kvGet(env, wk, 7 * DAY);
  if (!WF) { WF = tmWalk(B.ms, B.w, B.prior); await kvSet(env, wk, WF); }
  let PR = {};
  try { const pr = await env.DB.prepare('SELECT match_id, pw, pd FROM pred WHERE league=?').bind(league).all(); for (const x of pr.results || []) PR[x.match_id] = [x.pw, x.pd, +Math.max(0, 1 - x.pw - x.pd).toFixed(3)]; } catch (e) { /* optional */ }
  for (const m of L.matches) { m.wf = WF[m.id] || null; m.pre = PR[m.id] || null; }
  for (const t of L.teams) {
    let x = 0, p = 0, n = 0;
    for (const m of L.matches) { if (!m.wf || (m.h !== t.id && m.a !== t.id)) continue; const h = m.h === t.id, gf = h ? m.hg : m.ag, ga = h ? m.ag : m.hg; x += 3 * (h ? m.wf[0] : m.wf[2]) + m.wf[1]; p += ptsOf(gf, ga); n++; }
    t.wf = { n, pts: p, xpts: +x.toFixed(1), diff: +(p - x).toFixed(1) };
  }
  const names = {}; for (const m of B.ms) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  for (const t of L.teams) t.name = names[t.id];
  // what the page needs to replay the season from the model itself (how big a gap chance alone produces)
  const model = { H: +B.M.H.toFixed(4), A: +B.M.A.toFixed(4), k: TM_K, w: B.w, wp: TM_PRIOR, T: Object.fromEntries(Object.values(B.M.T).map(t => [t.id, [+t.att.toFixed(4), +t.def.toFixed(4)]])),
    // last season's matches, which every refit in the replay includes exactly like the real fit
    pm: B.prior.map(m => [m.home_id, m.away_id, m.hg, m.ag]) };
  const out = { league, season: B.season, w: B.w, xgE: B.xgE, ...L, model };
  await kvSet(env, k, out);
  return out;
}

async function predictionAuditLeague(env, league) {
  const currentSeason = curSeason();
  const key = 'pa4:' + currentSeason + ':' + league;
  const cached = await kvGet(env, key, 5 * MIN);
  if (cached) return cached;
  const { results = [] } = await env.DB.prepare(`
    SELECT m.id, m.season, m.kickoff, m.home_id, m.home_name, m.away_id, m.away_name,
           m.home_score hg, m.away_score ag, CASE WHEN m.hxg IS NOT NULL AND m.axg IS NOT NULL THEN m.hxg END hx,
           CASE WHEN m.hxg IS NOT NULL AND m.axg IS NOT NULL THEN m.axg END ax, p.pw, p.pd, p.t saved
    FROM matches m
    LEFT JOIN pred p ON p.match_id=m.id AND p.league=m.league
    WHERE m.league=? AND m.completed=1 AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
    ORDER BY m.kickoff, m.id
  `).bind(league).all();

  const first = await env.DB.prepare(`
    SELECT MIN(p.t) AS t FROM pred p JOIN matches m ON m.id=p.match_id AND m.league=p.league
    WHERE p.league=? AND p.t>0 AND p.t<ROUND((julianday(m.kickoff)-2440587.5)*86400000)
      AND p.pw BETWEEN 0 AND 1 AND p.pd BETWEEN 0 AND 1 AND p.pw+p.pd<=1.000000001
  `).bind(league).first();
  const cutoff = first?.t ?? Infinity;
  const history = results.filter(m => m.season === currentSeason && Date.parse(m.kickoff) < cutoff);
  let replay = {};
  if (history.length) {
    const prior = results.filter(m => m.season === currentSeason - 1 && m.kickoff < history[0].kickoff)
      .map(m => ({ home_id: m.home_id, away_id: m.away_id, hg: m.hg, ag: m.ag, old: 1, wt: TM_PRIOR }));
    const replayKey = 'paw2:' + currentSeason + ':' + league;
    // 回测参数用本赛季数据选定，命中率可能略偏高。
    const xgWeight = league === 'esp.1' ? 0 : TM_XW;
    const inputs = JSON.stringify([xgWeight, prior, history.map(m => [m.id, m.kickoff, m.home_id, m.away_id, m.hg, m.ag, m.hx, m.ax])]);
    const stored = await kvGet(env, replayKey);
    if (stored?.inputs === inputs) replay = stored.probs;
    else {
      replay = tmWalk(history, xgWeight, prior);
      await kvSet(env, replayKey, { inputs, probs: replay });
    }
  }

  const summary = { n: 0, model: 0, table: 0, modelBrierSum: 0, tableBrierSum: 0, baseBrierSum: 0 };
  const outcomes = [0, 0, 0]; // All earlier UTC matchdays in this league, including prior seasons.
  const matches = [];
  const standings = new Map();
  function seasonTable(season) {
    if (!standings.has(season)) standings.set(season, new Map());
    return standings.get(season);
  }
  const ppg = record => record ? record.pts / record.played : 1.35;
  for (let start = 0; start < results.length;) {
    const day = results[start].kickoff.slice(0, 10);
    const played = outcomes[0] + outcomes[1] + outcomes[2];
    const baseline = outcomes.map(count => played ? count / played : 1 / 3);
    let end = start;
    // Read the table before the UTC matchday, then apply the entire day's results.
    while (end < results.length && results[end].kickoff.startsWith(day)) {
      const m = results[end++];
      const live = Number.isFinite(m.saved) && m.saved > 0 && m.saved < Date.parse(m.kickoff)
        && Number.isFinite(m.pw) && Number.isFinite(m.pd) && m.pw >= 0 && m.pd >= 0 && m.pw + m.pd <= 1 + 1e-9;
      const forecast = live ? [m.pw, m.pd] : replay[m.id];
      if (!forecast) continue;
      const win = Math.round(1000 * forecast[0]), draw = Math.round(1000 * forecast[1]);
      const probs = [win, draw, 1000 - win - draw];
      const outcome = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
      const model = probs.indexOf(Math.max(...probs));
      const teams = seasonTable(m.season);
      const table = ppg(teams.get(m.home_id)) >= ppg(teams.get(m.away_id)) ? 0 : 2;
      summary.n++;
      summary.model += Number(model === outcome);
      summary.table += Number(table === outcome);
      for (let k = 0; k < 3; k++) {
        const actual = Number(k === outcome);
        summary.modelBrierSum += (probs[k] / 1000 - actual) ** 2;
        summary.baseBrierSum += (baseline[k] - actual) ** 2;
      }
      summary.tableBrierSum += table === outcome ? 0 : 2;
      matches.push([m.id, m.kickoff, m.home_id, m.away_id, m.home_name, m.away_name, m.hg, m.ag, probs, live ? 'live' : 'backtest']);
    }
    for (let i = start; i < end; i++) {
      const m = results[i];
      outcomes[m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2]++;
      const teams = seasonTable(m.season);
      for (const [id, pts] of [[m.home_id, ptsOf(m.hg, m.ag)], [m.away_id, ptsOf(m.ag, m.hg)]]) {
        if (!teams.has(id)) teams.set(id, { pts: 0, played: 0 });
        const record = teams.get(id);
        record.pts += pts;
        record.played++;
      }
    }
    start = end;
  }
  const out = { summary, matches };
  // Bound cached payloads as the archive grows. The response can still include the complete history.
  if (matches.length <= 2500) await kvSet(env, key, out);
  return out;
}

async function apiPredictionAudit(env, league) {
  const keys = LEAGUES.filter(l => !l[2]).map(l => l[0]);
  const data = await Promise.all(keys.map(key => predictionAuditLeague(env, key)));
  const leagues = Object.fromEntries(keys.map((key, i) => [key, data[i].summary]));
  return { leagues, matches: data[keys.indexOf(league)].matches };
}

function leaguePer(ms) {
  const draws = ms.filter(m => m.hg === m.ag).length;
  return ms.length ? (3 * ms.length - draws) / (2 * ms.length) : 1.35;
}

// Rank before rounding, exactly as on the strength table.
function scaleRatings(teams, per) {
  teams.sort((a, b) => b.ppg - a.ppg || b.pts - a.pts);
  const avg = teams.length ? teams.reduce((s, t) => s + t.ppg, 0) / teams.length : per;
  teams.forEach((t, i) => { t.ppg = +(t.ppg * per / avg).toFixed(2); t.rank = i + 1; });
}

function teamTrend(B, ids, names) {
  const { ms, prior, w, season } = B, per = leaguePer(ms);
  const pts = [], teams = {}, points = {};
  for (const id of ids) { teams[id] = { name: names[id], r: [] }; points[id] = 0; }
  function append(M, end) {
    const rows = ids.map(id => {
      const side = M.T[id] || { att: 1, def: 1 };
      return { id, pts: points[id], ppg: tmPpg(M, id), att: Math.round(100 * side.att), def: Math.round(100 / side.def) };
    });
    scaleRatings(rows, per);
    for (const t of rows) teams[t.id].r.push([t.ppg, t.att, t.def, t.rank]);
    pts.push({ d: end ? ms[end - 1].kickoff.slice(0, 10) : null, n: end });
  }
  append(ms.length ? tmFit(prior, TM_K) : B.M, 0);
  const blended = tmBlend(ms, w);
  for (let i = 0; i < ms.length;) {
    const m = ms[i++];
    points[m.home_id] += ptsOf(m.hg, m.ag);
    points[m.away_id] += ptsOf(m.ag, m.hg);
    if (i === ms.length) append(B.M, i);
    else if (Date.parse(ms[i].kickoff) - Date.parse(m.kickoff) >= 2 * DAY)
      append(tmFit(blended.slice(0, i).concat(prior), TM_K), i);
  }
  return { season, per: +per.toFixed(3), pts, teams };
}

async function apiTeamTrend(env, league) {
  const outer = 'tt1:' + league;
  const cached = await kvGet(env, outer, HOUR);
  if (cached) return cached;
  const B = await tmBase(env, league);
  const left = (await env.DB.prepare('SELECT home_id, home_name, away_id, away_name FROM matches WHERE league=? AND season=? AND completed=0').bind(league, B.season).all()).results || [];
  const names = {};
  for (const m of left.concat(B.ms)) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  const ids = Object.keys(names);
  const key = ['ttw1', league, B.season, B.ms.length, B.xgK, B.w, B.prior.length, ids.join(',')].join(':');
  let out = await kvGet(env, key, 7 * DAY);
  if (!out) {
    out = { league, ...teamTrend(B, ids, names) };
    await kvSet(env, key, out);
  }
  await kvSet(env, outer, out);
  return out;
}
async function apiTeamRating(env, league) {
  const k = 'tr7:' + league;
  const c = await kvGet(env, k, HOUR);
  if (c) return c;
  const { season, ms, M, w, xgN, xgE, cov, bt: bt0, btx, cur, prior } = await tmBase(env, league);
  const left = (await env.DB.prepare('SELECT id, kickoff, home_id, home_name, home_abbr, away_id, away_name, away_abbr FROM matches WHERE league=? AND season=? AND completed=0 ORDER BY kickoff').bind(league, season).all()).results || [];
  const names = {};
  for (const m of left) { names[m.home_id] ??= m.home_name; names[m.away_id] ??= m.away_name; }
  for (const m of ms) { names[m.home_id] = m.home_name; names[m.away_id] = m.away_name; }
  for (const m of left) { cur.add(m.home_id); cur.add(m.away_id); }
  const enough = ms.length >= 40, fixtures = [], abbr = {};
  const againstAvg = {};
  const byTeam = {};
  if (enough) {
    for (const id of cur) {
      const home = tmProb(M, id, '__avg__'), away = tmProb(M, '__avg__', id);
      againstAvg[id] = [3 * away.l + away.d, 3 * home.w + home.d];
      byTeam[id] = [];
    }
    for (const m of left) {
      const h = m.home_id, a = m.away_id, p = tmProb(M, h, a);
      abbr[h] = m.home_abbr || names[h]; abbr[a] = m.away_abbr || names[a];
      const home = againstAvg[h][1] - (3 * p.w + p.d), away = againstAvg[a][0] - (3 * p.l + p.d);
      const round = x => +x.toFixed(3);
      const row = [String(m.id), h, a, m.kickoff, round(p.w), round(p.d), round(p.l), home, away];
      fixtures.push(row);
      byTeam[h].push(row); byTeam[a].push(row);
    }
  }
  const teams = Object.values(M.T).filter(t => cur.has(t.id)).map(t => {
    let playedBase = 0, pts = 0, xpts = 0, gf = 0, ga = 0;
    for (const m of ms) {
      if (m.home_id !== t.id && m.away_id !== t.id) continue;
      const p = tmProb(M, m.home_id, m.away_id), h = m.home_id === t.id, res = m.hg > m.ag ? 0 : m.hg === m.ag ? 1 : 2;
      if (enough) playedBase += againstAvg[t.id][Number(h)];
      xpts += h ? 3 * p.w + p.d : 3 * p.l + p.d; pts += h ? [3, 1, 0][res] : [0, 1, 3][res];
      gf += h ? m.hg : m.ag; ga += h ? m.ag : m.hg; // real goals (the fit may use goals blended with xG)
    }
    // projection: points so far + expected points from each remaining fixture.
    // Every fixture hands out 3 - P(draw) <= 3 points in total, so the league total can never exceed what is available.
    let proj = pts, rem = 0;
    for (const m of left) {
      if (m.home_id !== t.id && m.away_id !== t.id) continue;
      const p = tmProb(M, m.home_id, m.away_id); proj += m.home_id === t.id ? 3 * p.w + p.d : 3 * p.l + p.d; rem++;
    }
    const schedule = enough ? byTeam[t.id] : [];
    const diff = row => row[row[1] === t.id ? 7 : 8];
    const sum = schedule.reduce((n, row) => n + diff(row), 0);
    const five = schedule.slice(0, 5);
    const next5 = five.map(([id,h,a,date,w,d,l]) => h === t.id ? [id,a,1,date,w,d,l] : [id,h,0,date,l,d,w]);
    return { sosLeft: rem && enough ? +(sum/rem).toFixed(2) : null,
      sosLeftTot: enough ? +sum.toFixed(1) : null,
      sosNext5: five.length ? +(five.reduce((n,row)=>n+diff(row),0)/five.length).toFixed(2) : null,
      sosPlayed: enough && t.n ? +((playedBase-xpts)/t.n).toFixed(2) : null,
      oppLeft: null, next5: enough ? next5 : null, id: t.id, name: names[t.id], gp: t.n, gf, ga, att: Math.round(100 * t.att), def: Math.round(100 / t.def), ppg: tmPpg(M, t.id), pts, xpts: +xpts.toFixed(1), diff: +(pts - xpts).toFixed(1), left: rem, proj: +proj.toFixed(1) };
  });
  const per = leaguePer(ms);
  scaleRatings(teams, per);
  const ratings = new Map(teams.map(t => [t.id,t.ppg]));
  for (const t of teams) {
    if (!enough || !t.left) continue;
    const opponents = byTeam[t.id].map(f => ratings.get(f[1] === t.id ? f[2] : f[1]));
    if (opponents.every(Number.isFinite)) t.oppLeft = +(opponents.reduce((a,b)=>a+b,0)/t.left).toFixed(2);
  }
  const bt = w ? btx : bt0;
  const projTotal = teams.reduce((s, t) => s + t.proj, 0), allGames = ms.length + left.length;
  const out = { league, season, sosFixtures: enough ? fixtures.map(row => [...row.slice(0, 7), +row[7].toFixed(3), +row[8].toFixed(3)]) : null, abbr, matches: ms.length, left: left.length, source: w ? 'blend' : 'goals', xgW: w, xgN, xgE, xgCov: +cov.toFixed(3), prior: prior.length, priorW: TM_PRIOR,
    // both models' backtests, so the page can show why this one is used
    bt2: bt0 ? { goals: { ll: bt0.model.ll, hit: bt0.model.hit }, blend: btx ? { ll: btx.model.ll, hit: btx.model.hit, w: TM_XW } : null } : null, home: +M.H.toFixed(2), away: +M.A.toFixed(2), perGame: +per.toFixed(3),
    totals: { pts: teams.reduce((s, t) => s + t.pts, 0), proj: Math.round(projTotal), max: 3 * allGames }, teams, backtest: bt,
    // remaining fixtures with model probabilities [id, home, away, P(home win), P(draw)]; the page runs the season simulation from these
    // (only once 40+ matches are in: before that the ratings are mostly noise)
    fix: fixtures.map(([id,h,a,date,w,d]) => [id,h,a,w,d]) };
  await kvSet(env, k, out);
  return out;
}
// ---------- who a team's attack depends on, and what is left without them ----------
// Involvement = xG of his own shots + xA of his passes. Each player's per-90 rate is pulled towards the average for his position
// (AT_K matches' worth), because a few games say little.
// How much a changed line-up really moves a team's xG was measured on 808 team performances from this season's five leagues, using only
// earlier matches: a line-up 10% weaker on paper made about 4% less xG (slope 0.42, standard error 0.23). Team-mates make up much of the
// difference, so the page shows the 0.42 estimate together with the range 0 to 0.88.
const AT_K = 3, AT_BASE = { GK: 0.01, DEF: 0.09, MID: 0.25, FWD: 0.42 };
const AT_B = [0.42, 0, 0.88];
function attackShare(rows, up) {
  const P = {}, games = new Set(), xi = {};
  let tot = 0;
  for (const r of rows) {
    if (r.xg == null) continue;
    games.add(r.match_id);
    const p = P[r.player_id] ??= { id: String(r.player_id), name: r.name, grp: posGroup(up[r.player_id] || r.pos), m: 0, v: 0, g: 0, a: 0, xg: 0, xa: 0, st: 0, last: '' };
    const v = (+r.xg || 0) + (+r.xa || 0);
    p.m += +r.mins || 0; p.v += v; p.xg += +r.xg || 0; p.xa += +r.xa || 0; p.g += +r.goals || 0; p.a += +r.assists || 0; tot += v;
    if (r.starter) { p.st++; (xi[r.match_id] ??= []).push(p); }
    if (r.kickoff > p.last) { p.last = r.kickoff; p.name = r.name; }
  }
  const n = games.size, L = Object.values(P);
  if (n < 5 || !tot) return null;
  const base = g => AT_BASE[g] ?? AT_BASE.MID;
  for (const p of L) p.rate = (p.v + AT_K * base(p.grp)) / (p.m / 90 + AT_K);
  const sums = Object.values(xi).filter(x => x.length >= 10).map(x => x.reduce((s, p) => s + p.rate, 0));
  if (!sums.length) return null;
  const usual = sums.reduce((a, b) => a + b, 0) / sums.length;
  // starts in the last five matches: tells a current regular from someone who left the side
  const last5 = [...new Set(rows.slice().sort((a, b) => a.kickoff < b.kickoff ? 1 : -1).map(r => r.match_id))].slice(0, 5);
  const rec = {}; for (const id of last5) for (const p of xi[id] || []) rec[p.id] = (rec[p.id] || 0) + 1;
  const card = p => {
    // stand-in: team-mates in the same line who start less often, weighted by minutes; the league average for the line if there are none
    const alt = L.filter(q => q !== p && q.grp === p.grp && q.st < p.st && q.m > 0), am = alt.reduce((s, q) => s + q.m, 0);
    const rep = am >= 180 ? alt.reduce((s, q) => s + q.rate * q.m, 0) / am : base(p.grp);
    return { id: p.id, name: p.name, grp: p.grp, st: p.st, last: rec[p.id] || 0, g: p.g, a: p.a, xg: +p.xg.toFixed(1), xa: +p.xa.toFixed(1), sh: +(p.v / tot).toFixed(3),
      // his edge over an average player in his line, and the change on paper if the stand-in starts instead (he only counts for the share of games he starts)
      up: +(p.v - base(p.grp) * p.m / 90).toFixed(2), q: p.grp === 'GK' ? 0 : +(-(p.st / n) * Math.max(0, p.rate - rep) / usual).toFixed(3) };
  };
  const pl = L.filter(p => p.grp !== 'GK' && p.m >= 180).sort((a, b) => b.v - a.v || (a.id < b.id ? -1 : 1)).slice(0, 5).map(card);
  // players who matter for availability: anyone with 3+ starts
  const all = Object.fromEntries(L.filter(p => p.st >= 3).map(p => [p.id, card(p)]));
  const over = L.reduce((s, p) => s + p.v - base(p.grp) * p.m / 90, 0);
  return { n, over: +over.toFixed(2), usual: +usual.toFixed(3), pl, all, rates: Object.fromEntries(L.filter(p => p.m >= 90).map(p => [p.id, +p.rate.toFixed(3)])) };
}
// ---------- who is likely to miss the next match ----------
// ESPN has no injury list for football. For Premier League clubs one comes from 08c_injuries.js; everywhere else this uses
// what the match records do show, checked on this season's matches so far:
//   sent off in the last match of the same competition: 132 of 134 missed the next one;
//   yellow-card bans (Premier League, Bundesliga, Serie A): 21 of 21 missed the next one; LaLiga 18 of 23 (some cards are rescinded);
//   regulars who did not appear in the last two matches: 21% started the next one, after three or more 10%.
// Ligue 1 bans start about a match later, so there the fifth yellow is only a warning.
const YC_RULE = {
  'eng.1': (y, g) => (y === 5 && g <= 19) || (y === 10 && g <= 32) || y === 15,
  'esp.1': y => y % 5 === 0, 'ger.1': y => y % 5 === 0, 'fra.1': y => y % 5 === 0,
  'ita.1': y => y === 5 || y === 10, // later thresholds differ between sources, so they are left out
};
const ycRule = lg => YC_RULE[lg] || (String(lg).startsWith('uefa.') ? y => y >= 4 && y % 2 === 0 : null);
// rows: this season's player rows of one team (all competitions), league: the competition of the next match
// inj: published injuries of this club by player id, or null when there is no list for it
function availability(rows, league, all, inj) {
  const games = {}, by = {};
  for (const r of rows) { games[r.match_id] ??= { id: r.match_id, k: r.kickoff, lg: r.league }; ((by[r.player_id] ??= { name: r.name, g: {} }).g)[r.match_id] = r; }
  const gs = Object.values(games).sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : a.id < b.id ? -1 : 1), lgs = gs.filter(g => g.lg === league), rule = ycRule(league), out = [];
  for (const id in by) {
    const P = by[id]; let y = 0, trig = 0;
    lgs.forEach((g, i) => { const r = P.g[g.id]; trig = 0; if (r && r.yc && !r.rc) { y++; if (rule && rule(y, i + 1)) trig = y; } });
    const last = lgs.length ? P.g[lgs[lgs.length - 1].id] : null, c = all && all[id];
    const x = { id, name: P.name };
    const e = inj && inj[id];
    if (last && last.rc) x.why = 'red';
    else if (trig) { x.why = 'yellow'; x.n = trig; if (league === 'fra.1') x.soft = 1; }
    else if (e && e.st === 's') { x.why = 'ban'; x.back = e.back; }
    else if (e && e.st !== 's') { x.why = 'inj'; x.what = e.what; x.ch = e.ch; x.back = e.back; if (e.ap) x.ap = e.ap; if (e.so) x.so = 1; if (e.ms) x.ms = 1; if (e.st === 'd' && !e.ms && (e.ch == null || e.ch >= 50)) x.soft = 1; }
    else {
      let miss = 0; while (miss < gs.length && !P.g[gs[gs.length - 1 - miss].id]) miss++;
      const before = gs.slice(0, gs.length - miss), st = before.filter(g => P.g[g.id]?.starter).length;
      if (miss >= 2 && before.length >= 4 && st / before.length >= 0.6) { x.why = 'absent'; x.n = miss; if (inj) x.fit = 1; }
      else if (rule && rule(y + 1, lgs.length + 1) && st / Math.max(1, before.length) >= 0.3) { x.why = 'risk'; x.n = y; }
    }
    if (!x.why) continue;
    if (c) { x.q = c.q; x.grp = c.grp; x.sh = c.sh; x.st = c.st; x.g = c.g; x.a = c.a; }
    // short-term squad players would only add noise
    if (x.why !== 'risk' && !c) continue;
    out.push(x);
  }
  const ord = { red: 0, ban: 0, yellow: 1, inj: 2, absent: 3, risk: 4 };
  return out.sort((a, b) => ord[a.why] - ord[b.why] || (b.sh || 0) - (a.sh || 0) || (a.id < b.id ? -1 : 1)).slice(0, 14);
}
// someone expected back by the day of the match is a doubt, not an absentee
const forDay = (av, kickoff) => av.map(x => x.back && x.back <= String(kickoff).slice(0, 10) ? { ...x, soft: 1, due: 1 } : x);
// who does most of the pressing, creating and so on: the top two per theme with their share of the team's total
const WHO = { create: ['kp'], box: ['tib'], press: ['pwa'], win: ['tkw', 'itc'] };
function teamWho(rows) {
  const out = {};
  for (const k in WHO) {
    const by = {}; let tot = 0;
    for (const r of rows) { const v = WHO[k].reduce((s, c) => s + (+r[c] || 0), 0); if (!v) continue; tot += v; (by[r.player_id] ??= [r.player_id, r.name, 0])[2] += v; }
    if (tot >= 20) out[k] = Object.values(by).sort((a, b) => b[2] - a[2] || (a[0] < b[0] ? -1 : 1)).slice(0, 2).map(x => [x[0], x[1], +(x[2] / tot).toFixed(3)]);
  }
  return out;
}
const isOut = x => x.why !== 'risk' && !x.soft;
// bans and absences only say something about a side's next match; further ahead nothing is assumed
async function nextFor(env, ms) {
  if (!ms.length) return {};
  const t = [...new Set(ms.flatMap(m => [m.home_id, m.away_id]))].map(lit).join(','), out = {};
  const up = (await env.DB.prepare('SELECT id, league, home_id, away_id, kickoff FROM matches WHERE completed=0 AND kickoff>=? AND kickoff<=? AND (home_id IN (' + t + ') OR away_id IN (' + t + ')) ORDER BY kickoff, id')
    .bind(iso(Date.now() - 6 * HOUR), ms.reduce((x, m) => m.kickoff > x ? m.kickoff : x, '')).all()).results || [];
  for (const m of up) for (const id of [m.home_id, m.away_id]) out[id + ':' + m.league] ??= m.id;
  return out;
}
async function attackOf(env, team, league) {
  const k = 'atk4:' + team + ':' + league, c0 = await kvGet(env, k, 3 * HOUR);
  if (c0) return c0.none ? null : c0;
  const rows = (await env.DB.prepare('SELECT p.match_id, p.player_id, p.name, p.tname, p.pos, p.starter, p.mins, p.goals, p.assists, p.yc, p.rc, p.league, p.kickoff, x.xg, x.xa, x.kp, x.tib, x.pwa, x.tkw, x.itc FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.team_id=? AND p.kickoff>=? AND p.mins>0')
    .bind(String(team), iso(Date.UTC(curSeason(), 6, 1))).all()).results || [];
  // usual position by minutes this season (a substitute's row has none)
  const c = {}, up = {};
  for (const r of rows) if (r.pos) { const q = c[r.player_id] ??= {}; q[r.pos] = (q[r.pos] || 0) + (+r.mins || 0); }
  for (const id in c) up[id] = Object.keys(c[id]).sort((a, b) => c[id][b] - c[id][a] || (a < b ? -1 : 1))[0];
  const out = attackShare(rows, up);
  if (out) {
    const last = rows.reduce((a, r) => r.kickoff > a.kickoff ? r : a), names = [...new Map(rows.map(r => [r.player_id, r.name]))].map(([id, name]) => ({ id, name }));
    const inj = injuriesFor(await injuryLists(env), last.tname || '', names, league);
    if (inj) out.inj = inj.src;
    out.av = availability(rows, league, out.all, inj && inj.by); out.who = teamWho(rows); delete out.all;
  }
  await kvSet(env, k, out || { none: 1 });
  return out;
}
// change on paper from the players expected to miss the match; the page applies it to the published chances
const availQ = T => T ? +Math.max(-0.4, (T.av || []).filter(isOut).reduce((s, x) => s + (x.q || 0), 0)).toFixed(3) : 0;
// for lists of upcoming matches: /api/avail?ids=1,2,3 -> { adj: { id: [home, away, names out home, names out away] }, pending }
async function apiKeymen(env, id, u) {
  const lg = u.searchParams.get('league') || '';
  if (!leagueOk(lg)) return json({ error: 'league' }, 400, 0);
  const T = await attackOf(env, id, lg);
  const n = T && T.av.some(x => x.back) && await env.DB.prepare('SELECT kickoff FROM matches WHERE league=? AND completed=0 AND kickoff>=? AND (home_id=? OR away_id=?) ORDER BY kickoff LIMIT 1').bind(lg, iso(Date.now() - 6 * HOUR), id, id).first();
  if (n) T.av = forDay(T.av, n.kickoff);
  return json(T ? { n: T.n, inj: T.inj, over: T.over, pl: T.pl, av: T.av, who: T.who } : { pl: [], av: [] }, 200, 600);
}
async function apiAvail(env, u) {
  const ids = [...new Set((u.searchParams.get('ids') || '').split(',').filter(x => /^\d+$/.test(x)))].slice(0, 20);
  if (!ids.length) return json({ error: 'ids' }, 400, 0);
  const ms = (await env.DB.prepare('SELECT id, league, home_id, away_id, kickoff FROM matches WHERE completed=0 AND id IN (' + ids.map(lit).join(',') + ')').all()).results || [];
  const need = [...new Set(ms.flatMap(m => [m.home_id + ':' + m.league, m.away_id + ':' + m.league]))];
  const got = {}, now = Date.now();
  if (need.length) for (const r of (await env.DB.prepare('SELECT k, v, t FROM kv WHERE k IN (' + need.map(x => lit('atk4:' + x)).join(',') + ')').all()).results || []) if (now - r.t < 3 * HOUR) got[r.k.slice(5)] = JSON.parse(r.v);
  const todo = need.filter(x => !got[x]), run = todo.slice(0, 6);
  await Promise.all(run.map(async x => { const i = x.indexOf(':'); got[x] = await attackOf(env, x.slice(0, i), x.slice(i + 1)) || { none: 1 }; }));
  const nx = await nextFor(env, ms);
  const adj = {}, nm = T => (T.av || []).filter(isOut).slice(0, 3).map(x => [x.name, x.why]);
  for (const m of ms) { const h = got[m.home_id + ':' + m.league], a = got[m.away_id + ':' + m.league]; if (!h || !a) continue; for (const T of [h, a]) if (!T.none) T.av = forDay(T.av, m.kickoff);
    const H = !h.none && nx[m.home_id + ':' + m.league] === m.id, A = !a.none && nx[m.away_id + ':' + m.league] === m.id; adj[m.id] = [H ? availQ(h) : 0, A ? availQ(a) : 0, H ? nm(h) : [], A ? nm(a) : []]; }
  return json({ adj, b: AT_B[0], pending: todo.length - run.length }, 200, todo.length > run.length ? 0 : 300);
}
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
// ---------- owner's browser fill ----------
// ESPN's core API refuses requests from Cloudflare (403 for every header variant) but answers browsers.
// The owner's browser (key in localStorage 'fillk') fetches player and team stats and posts them here.

// ======================= v20 features =======================
// ---------- shots, closing odds and team-style numbers from the ESPN summary ----------
// shot flags: 1 goal, 2 header, 4 penalty, 8 set piece, 16 own goal, 32 on target, 64 blocked, 128 woodwork,
// 256 fast break, 512 through ball, 1024 cross, 2048 headed pass, 4096 very close range, 8192 direct free kick (these feed shotXg)
const SHOT_V = 1; // detail.sv: rows carry the bits from 256 up and the passer (index 7)
const SHOT_RE = /^(shot-|goal|penalty---(scored|saved|missed|hit-woodwork)|own-goal)/;
function parseShots(s, teams) {
  const names = {};
  for (const side of ['home', 'away']) if (teams[side]?.name) names[teams[side].name] = side === 'home' ? 0 : 1;
  for (const c of s.header?.competitions?.[0]?.competitors || []) { const nm = c.team?.displayName; if (nm && !(nm in names)) names[nm] = c.homeAway === 'away' ? 1 : 0; }
  const out = [];
  for (const c of s.commentary || []) {
    const p = c.play || {}, ty = p.type?.type || '';
    if (!SHOT_RE.test(ty) || (p.period?.number || 0) >= 5) continue; // period 5 = shoot-out
    let side = names[p.team?.displayName];
    if (side == null) continue;
    const text = String(c.text || p.text || '');
    let f = 0;
    if (/^goal|^penalty---scored|^own-goal/.test(ty)) f |= 1;
    if (/header/i.test(ty) || /\bheader\b/i.test(text)) f |= 2;
    if (/^penalty/.test(ty)) f |= 4;
    else if (/following a (corner|set piece situation|free kick|throw in)|from a (direct )?free kick|direct free kick|from a corner/i.test(text)) f |= 8; // not "bottom left corner"
    // ESPN tags an own goal with the team that benefits (checked on 70 matches: goals per side = score)
    if (ty === 'own-goal') f |= 16;
    if (ty === 'shot-on-target' || ty === 'penalty---saved') f |= 32;
    if (ty === 'shot-blocked') f |= 64;
    if (/hit-woodwork$/.test(ty)) f |= 128;
    if (/fast break/i.test(text)) f |= 256;
    if (/through ball/i.test(text)) f |= 512;
    if (/with a cross/i.test(text)) f |= 1024;
    if (/headed pass/i.test(text)) f |= 2048;
    if (/very close range/i.test(text)) f |= 4096;
    if (/direct free kick|from a free kick/i.test(text)) f |= 8192;
    const mm = evMin(c.time?.displayValue || p.clock?.displayValue);
    const x = Number.isFinite(p.fieldPositionX) ? +p.fieldPositionX : null, y = Number.isFinite(p.fieldPositionY) ? +p.fieldPositionY : null;
    const who = p.participants?.[0]?.athlete?.displayName || '';
    out.push([mm ? mm.b + mm.x : 0, side, x, y, f, who, p.period?.number || 0, p.participants?.[1]?.athlete?.displayName || '']);
  }
  out.sort((a, b) => a[6] - b[6] || a[0] - b[0]);
  // v21 keeps the period (index 6) so stoppage time of the first half stays in the first half
  return out;
}
// v21: fouls / fouls won / offsides per player with minute and period, for the first-half vs second-half split
function parseActs(s) {
  const out = [];
  for (const c of s.commentary || []) {
    const p = c.play || {}, per = p.period?.number || 0;
    if (per < 1 || per > 4) continue;
    const text = String(c.text || p.text || ''), mm = evMin(c.time?.displayValue || p.clock?.displayValue), min = mm ? mm.b + mm.x : 0;
    let r;
    if ((r = text.match(/^Foul by (.+?) \(/))) out.push([min, per, 1, r[1]]);
    else if ((r = text.match(/^(.+?) \([^)]*\) wins a free kick/))) out.push([min, per, 2, r[1]]);
    else if ((r = text.match(/\. (.+?) is caught offside/))) out.push([min, per, 3, r[1]]);
  }
  return out;
}
// American moneyline -> implied probability
function mlProb(v) {
  const n = parseFloat(String(v ?? '').replace('+', ''));
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 100 / (n + 100) : -n / (-n + 100);
}
// bookmaker closing odds (ESPN pickcenter, first provider), margin removed proportionally
function parseOdds(s) {
  for (const pc of s.pickcenter || []) {
    const ml = pc.moneyline || {};
    let h = mlProb(ml.home?.close?.odds), d = mlProb(ml.draw?.close?.odds), a = mlProb(ml.away?.close?.odds);
    if (h == null || d == null || a == null) { h = mlProb(pc.homeTeamOdds?.moneyLine); d = mlProb(pc.drawOdds?.moneyLine); a = mlProb(pc.awayTeamOdds?.moneyLine); }
    if (h == null || d == null || a == null) continue;
    const t = h + d + a;
    if (!(t > 0.9 && t < 1.4)) continue;
    return [+(h / t).toFixed(4), +(d / t).toFixed(4), +(a / t).toFixed(4)];
  }
  return null;
}
const STY_KEYS = { possessionPct: 'poss', totalPasses: 'pas', accuratePasses: 'pasa', totalCrosses: 'crs', totalLongBalls: 'lb', totalTackles: 'tk', interceptions: 'itc', foulsCommitted: 'fc', totalShots: 'sh', shotsOnTarget: 'sot', wonCorners: 'cor' };
const inBox = (x, y) => x != null && y != null && x >= 84.3 && y >= 20.4 && y <= 79.6;
// compact per-side numbers for the team style profile (no need to parse the big detail JSON later)
function styleOf(stats, shots) {
  const o = { h: {}, a: {} };
  for (const st of stats || []) { const k = STY_KEYS[st.k]; if (!k) continue; const h = parseFloat(st.h), a = parseFloat(st.a); if (Number.isFinite(h)) o.h[k] = h; if (Number.isFinite(a)) o.a[k] = a; }
  for (const [side, key] of [[0, 'h'], [1, 'a']]) {
    const t = o[key]; let spg = 0, peng = 0, opg = 0, bx = 0, dist = 0, nd = 0;
    for (const s of shots) {
      if (s[1] !== side) continue;
      if (s[4] & 16) continue; // own goals are not this side's shots
      if (s[4] & 1) { if (s[4] & 4) peng++; else if (s[4] & 8) spg++; else opg++; }
      if (s[4] & 4) continue;
      if (inBox(s[2], s[3])) bx++;
      if (s[2] != null && s[3] != null) { dist += Math.hypot((100 - s[2]) * 1.05, (s[3] - 50) * 0.68); nd++; }
    }
    Object.assign(t, { spg, peng, opg, bx, ns: nd, dist: +dist.toFixed(1) });
  }
  return o;
}
// shot xG from position and commentary text: logistic, fitted on 1,058 matches (30,225 shots, Jul-Dec 2026) against ESPN's own xG.
// Fitted on the first 65% and checked on the later 370 matches: 0.94 correlation with ESPN per team and match, average miss 0.24 goals.
// When ESPN has the team xG only the shape matters: each side's shots are rescaled to ESPN's total.
const PEN_XG = 0.788;
function shotXg(x, y, f) {
  if (f & 4) return PEN_XG;
  if (x == null || y == null) { x = 88; y = 50; }
  const dx = Math.max(0.5, (100 - x) * 1.05), dy = (y - 50) * 0.68, d = Math.hypot(dx, dy);
  let a = Math.atan2(7.32 * dx, dx * dx + dy * dy - 13.4); if (a < 0) a += Math.PI;
  const head = f & 2 ? 1 : 0, set = f & 8 && !(f & 8192);
  const z = -6.7782 - 0.1864 * d + 3.6237 * a + 2.1913 * Math.log(d) + head * (2.3816 - 0.2535 * d - 1.3673 * a)
    + (f & 8192 && !head ? 0.9182 : 0) + (f & 256 ? 0.7231 : 0) + (f & 512 ? 1.1128 : 0) - (f & 1024 ? 0.233 : 0) - (f & 2048 ? 0.3327 : 0) - (f & 4096 ? 0.2841 : 0) - (set ? 0.4437 : 0);
  return 1 / (1 + Math.exp(-z));
}
function xgTimeline(m, d) {
  const shots = d?.shots;
  if (!Array.isArray(shots)) return null;
  const raw = shots.map(s => (s[4] & 16) ? 0 : shotXg(s[2], s[3], s[4]));
  const espn = [m.hxg, m.axg], scaled = [false, false];
  for (const side of [0, 1]) {
    const tgt = espn[side];
    if (tgt == null) continue;
    let pen = 0, open = 0;
    shots.forEach((s, i) => { if (s[1] !== side || (s[4] & 16)) return; if (s[4] & 4) pen += raw[i]; else open += raw[i]; });
    const want = Math.max(0, tgt - pen);
    if (open > 0) { const k = want / open; shots.forEach((s, i) => { if (s[1] === side && !(s[4] & 16) && !(s[4] & 4)) raw[i] *= k; }); scaled[side] = true; }
  }
  const pts = shots.map((s, i) => [s[0], s[1], +raw[i].toFixed(3), s[4], s[5], s[2], s[3]]);
  const tot = [0, 1].map(side => +pts.filter(p => p[1] === side).reduce((n, p) => n + p[2], 0).toFixed(2));
  // chance of each result if every shot is an independent coin flip with its xG (own goals added as they happened)
  const dist = side => { let pr = [1]; for (const p of pts) { if (p[1] !== side || (p[3] & 16)) continue; const q = Math.min(0.99, p[2]), nx = new Array(pr.length + 1).fill(0); pr.forEach((v, k) => { nx[k] += v * (1 - q); nx[k + 1] += v * q; }); pr = nx; } return pr; };
  const og = [0, 1].map(side => pts.filter(p => p[1] === side && (p[3] & 16)).length);
  const ph = dist(0), pa = dist(1); let w = 0, dr = 0, l = 0;
  ph.forEach((a, i) => pa.forEach((b, j) => { const g1 = i + og[0], g2 = j + og[1]; if (g1 > g2) w += a * b; else if (g1 === g2) dr += a * b; else l += a * b; }));
  return { pts, tot, espn, scaled, est: m.xgest === 1, wdl: [+w.toFixed(3), +dr.toFixed(3), +l.toFixed(3)] };
}
// re-read a finished match's summary for shots / odds / style (no pstats rewrite)
async function refreshDetail(env, m) {
  const s = await espn(ESPN + m.league + '/summary?event=' + m.id);
  const p = parseSummary(s);
  if (!p.final) { await env.DB.prepare('UPDATE matches SET dv=1 WHERE id=?').bind(m.id).run(); return null; }
  const o = p.odds || [null, null, null];
  await env.DB.prepare('UPDATE matches SET detail=?, dv=2, oh=?, od=?, oa=?, sty=? WHERE id=?').bind(JSON.stringify(p.detail), o[0], o[1], o[2], JSON.stringify(p.sty), m.id).run();
  return p;
}
async function tickRefresh(env, now) {
  // read this season's finished matches once more when the parser changes (v21: half-by-half events; v24: set-piece goal flag)
  if (!(await kvGet(env, 'dvreset:24'))) {
    await env.DB.prepare("UPDATE matches SET dv=NULL WHERE dv=2 AND detail_state='final' AND kickoff>=?").bind(seasonStart(curSeason(new Date(now)))).run();
    await kvSet(env, 'dvreset:24', { at: now });
  }
  const r = await env.DB.prepare("SELECT id, league FROM matches WHERE dv IS NULL AND detail_state='final' AND kickoff>=? ORDER BY kickoff DESC LIMIT 2").bind(seasonStart(curSeason(new Date(now)))).all();
  for (const m of r.results || []) { try { await refreshDetail(env, m); } catch (e) { await env.DB.prepare('UPDATE matches SET dv=0 WHERE id=?').bind(m.id).run(); } }
}

// ---------- per-match player rating (0-10 scale, 6.0 = neutral) ----------
// Weights hand-set, then scaled so 2026/27 starters average ~6.8 with sd ~0.7 in every position group.
// Every term of the rating, by theme, before scaling. matchRating() adds them up; the verdict page uses the same terms to say why.
function ratingParts(r, grp) {
  const n = v => +v || 0, mins = n(r.mins);
  if (mins < 10) return null;
  const f = Math.min(1, mins / 90), home = r.team_id === r.home_id;
  const gf = home ? r.home_score : r.away_score, ga = home ? r.away_score : r.home_score;
  if (gf == null || ga == null) return null;
  const off = Math.max(0, n(r.shots) - n(r.sot)), hasx = r.hasx ?? (r.xg != null), back = grp === 'GK' || grp === 'DEF';
  const p = {
    result: (gf > ga ? 0.3 : gf < ga ? -0.3 : 0) * f,
    goals: n(r.goals) * (grp === 'FWD' ? 0.9 : grp === 'MID' ? 1.0 : 1.1), assists: n(r.assists) * 0.65,
    og: -0.8 * n(r.og), cards: -0.3 * n(r.yc) - 1.5 * n(r.rc),
    shots: 0, create: 0, dribble: 0, pass: 0, defend: 0, duels: 0, lost: 0, keep: 0,
    base: (grp === 'GK' ? 0.3 : 0) + (grp === 'FWD' ? 0.15 : 0),
    back: back ? (ga === 0 && mins >= 60 ? (grp === 'GK' ? 0.5 : 0.4) : -0.15 * ga * f) : 0,
  };
  if (hasx) {
    p.shots = 0.7 * n(r.xg) + 0.08 * n(r.sot) - 0.03 * off;
    p.create = 0.7 * n(r.xa) + 0.12 * n(r.kp) + 0.15 * n(r.bcc);
    p.dribble = 0.15 * n(r.drb) - 0.04 * (n(r.drt) - n(r.drb)) + 0.03 * n(r.prog);
    p.pass = 0.015 * n(r.ft3) + 0.006 * n(r.pasa) - 0.03 * (n(r.pas) - n(r.pasa));
    p.defend = 0.15 * n(r.tkw) + 0.05 * (n(r.tk) - n(r.tkw)) + 0.15 * n(r.itc) + 0.03 * n(r.rec) + (back ? 0.06 : 0.04) * n(r.clr) + 0.2 * n(r.blk);
    p.duels = 0.04 * n(r.dw) - 0.04 * n(r.dl) + 0.05 * n(r.aw) - 0.03 * n(r.al);
    p.lost = -0.06 * n(r.tov);
    if (grp === 'GK') p.keep = 0.6 * n(r.gp);
  } else p.shots = 0.15 * n(r.sot) - 0.03 * off;
  if (grp === 'GK') p.keep += 0.18 * n(r.saves);
  return p;
}
function ratingScale(sum) {
  let s = 6 + 0.7 * sum;
  if (s > 8.5) s = 8.5 + (s - 8.5) * 0.6;
  return Math.round(clamp(s, 3, 10) * 10) / 10;
}
function matchRating(r, grp) {
  const p = ratingParts(r, grp);
  return p && ratingScale(Object.values(p).reduce((a, b) => a + b, 0));
}
const PX_SEL = 'x.player_id IS NOT NULL AND COALESCE(x.xe,0)<2 hasx, x.xe, ' + PXM.map(k => 'x.' + k).join(', ');
// most-played position per player (subs have no position in the match feed)
async function usualPos(env, ids) {
  const out = {};
  if (!ids.length) return out;
  const r = await env.DB.prepare('SELECT player_id, pos, SUM(mins) m FROM pstats WHERE player_id IN (' + ids.map(lit).join(',') + ') AND pos IS NOT NULL GROUP BY player_id, pos').all();
  const best = {};
  for (const x of r.results || []) if (!best[x.player_id] || x.m > best[x.player_id]) { best[x.player_id] = x.m; out[x.player_id] = x.pos; }
  return out;
}
async function matchRatings(env, m) {
  if (!m.completed || m.home_score == null) return null;
  const rows = (await env.DB.prepare('SELECT p.player_id, p.team_id, p.pos, p.starter, p.mins, p.goals, p.assists, p.shots, p.sot, p.yc, p.rc, p.saves, p.conc, p.og, ' + PX_SEL + ' FROM pstats p LEFT JOIN px x ON x.player_id=p.player_id AND x.match_id=p.match_id WHERE p.match_id=?').bind(m.id).all()).results || [];
  if (!rows.length) return null;
  const need = rows.filter(r => !r.pos).map(r => r.player_id), up = await usualPos(env, need);
  const out = {}; let motm = null, hasx = 0;
  for (const r of rows) {
    const grp = posGroup(r.pos || up[r.player_id]);
    const v = matchRating({ ...r, home_id: m.home_id, home_score: m.home_score, away_score: m.away_score }, grp);
    if (v == null) continue;
    out[r.player_id] = v; if (r.hasx) hasx++;
    // same tie-break as the verdict: goals and assists, then minutes
    const o = motm && rows.find(x => x.player_id === motm), ga = x => (+x.goals || 0) + (+x.assists || 0);
    if (!o || v > out[motm] || (v === out[motm] && (ga(r) - ga(o) || r.mins - o.mins || (r.player_id < motm ? 1 : -1)) > 0)) motm = r.player_id;
  }
  return { r: out, motm, full: hasx > 0 };
}

// ---------- similar players: distance between percentile profiles in the same position group ----------
async function simPool(env) {
  const cs = curSeason(), k = 'sim1:' + cs;
  const c = await kvGet(env, k, 12 * HOUR);
  if (c) return c;
  const D = await pctDists(env);
  const [b, x] = await Promise.all([
    env.DB.prepare("SELECT player_id, pos, SUM(mins) mins, SUM(goals) g, SUM(assists) a, SUM(shots) sh, SUM(sot) sot, SUM(saves) sv, SUM(conc) cc, MAX(kickoff||'|'||team_id||'|'||league||'|'||COALESCE(tname,'')||'|'||COALESCE(name,'')) lt FROM pstats WHERE kickoff>=? AND mins>0 GROUP BY player_id, pos").bind(seasonStart(cs)).all(),
    env.DB.prepare('SELECT player_id, ' + PXM.map(kk => 'SUM(CASE WHEN ' + kk + ' IS NOT NULL THEN mins ELSE 0 END) m_' + kk + ', SUM(' + kk + ') ' + kk).join(', ') + ' FROM px WHERE season=? AND mins>0 GROUP BY player_id').bind(cs).all(),
  ]);
  const P = {};
  const g0 = () => { const t = { mins: 0, g: 0, a: 0, sh: 0, sot: 0, sv: 0, cc: 0, xm: {}, x: {}, pm: {}, lt: '' }; for (const kk of PXM) { t.x[kk] = 0; t.xm[kk] = 0; } return t; };
  for (const r of b.results || []) { const t = P[r.player_id] ??= g0(); for (const kk of ['mins', 'g', 'a', 'sh', 'sot', 'sv', 'cc']) t[kk] += r[kk] || 0; if (r.pos) t.pm[r.pos] = (t.pm[r.pos] || 0) + (r.mins || 0); if ((r.lt || '') > t.lt) t.lt = r.lt; }
  for (const r of x.results || []) { const t = P[r.player_id]; if (!t) continue; for (const kk of PXM) { t.x[kk] += r[kk] || 0; t.xm[kk] += r['m_' + kk] || 0; } }
  const list = [];
  for (const [id, t] of Object.entries(P)) {
    const pos = Object.keys(t.pm).sort((p, q) => t.pm[q] - t.pm[p] || (p < q ? -1 : 1))[0]; if (!pos || t.mins < PCT_MIN) continue;
    const grp = posGroup(pos), Dg = D[grp]; if (!Dg) continue;
    const v = RADAR[grp].map(key => { const val = pctVal(t, key), arr = Dg[key]; return val == null || !arr || arr.length < 10 ? null : Math.round(100 * pctOf(arr, +val.toFixed(4), PCT_EXTRA[key]?.low)); });
    const [, team, league, tname, ...nm] = t.lt.split('|');
    list.push([id, nm.join('|'), team, tname, league, grp, t.mins, v, pos]);
  }
  const out = { season: cs, list };
  await kvSet(env, k, out);
  return out;
}
async function apiSimilar(env, id, u) {
  const scope = ['all', 'league', 'other', 'top5'].includes(u.searchParams.get('scope')) ? u.searchParams.get('scope') : 'all';
  const pool = await simPool(env), me = pool.list.find(p => p[0] === id);
  const labels = k => { const m = MET[k] || PCT_EXTRA[k]; return { k, zh: m.zh, en: m.en }; };
  if (!me) return json({ id, scope, error: 'pool', min: PCT_MIN }, 200, 300);
  const keys = RADAR[me[5]], have = keys.map((_, i) => me[7][i] != null);
  const need = Math.max(3, have.filter(Boolean).length - 2);
  const out = [];
  for (const p of pool.list) {
    if (p[0] === id || p[5] !== me[5]) continue;
    if (scope === 'league' && p[4] !== me[4]) continue;
    if (scope === 'other' && p[2] === me[2]) continue;
    if (scope === 'top5' && !OLD_LEAGUES.includes(p[4])) continue;
    let sq = 0, n = 0, worst = null;
    keys.forEach((_, i) => { const a = me[7][i], b2 = p[7][i]; if (a == null || b2 == null) return; const dd = b2 - a; sq += dd * dd; n++; if (!worst || Math.abs(dd) > Math.abs(worst[1])) worst = [keys[i], dd]; });
    if (n < need) continue;
    const dist = Math.sqrt(sq / n);
    out.push({ id: p[0], name: p[1], team: p[2], tname: p[3], league: p[4], mins: p[6], v: p[7], sim: Math.round(100 - dist), dist, n, worst });
  }
  out.sort((a, b) => a.dist - b.dist || b.mins - a.mins || (a.id < b.id ? -1 : 1));
  return json({ id, scope, grp: me[5], me: { id, name: me[1], team: me[2], tname: me[3], league: me[4], mins: me[6], v: me[7] }, keys: keys.map(labels), pool: pool.list.filter(p => p[5] === me[5]).length, list: out.slice(0, 5).map(x => ({ ...x, dist: +x.dist.toFixed(2) })) }, 200, 300);
}

// ---------- prediction record: model vs bookmaker closing odds ----------
async function apiRecord(env) {
  const cs = curSeason(), ck = 'rec1:' + cs;
  const c = await kvGet(env, ck, 10 * MIN);
  if (c) return c;
  const keys = LEAGUES.filter(l => !l[2]).map(l => l[0]);
  const data = await Promise.all(keys.map(key => predictionAuditLeague(env, key)));
  const odds = {};
  for (const r of (await env.DB.prepare('SELECT id, oh, od, oa FROM matches WHERE season=? AND completed=1 AND oh IS NOT NULL').bind(cs).all()).results || []) odds[String(r.id)] = [r.oh, r.od, r.oa];
  const cov = await env.DB.prepare("SELECT COUNT(*) n, SUM(CASE WHEN dv IS NOT NULL THEN 1 ELSE 0 END) done FROM matches WHERE season=? AND detail_state='final' AND league NOT LIKE 'uefa.%'").bind(cs).first();
  const matches = [];
  keys.forEach((key, i) => {
    for (const m of data[i].matches) {
      if (Date.parse(m[1]) < Date.parse(seasonStart(cs))) continue;
      matches.push([m[0], m[1], key, m[4], m[5], m[6], m[7], m[8], odds[String(m[0])] || null, m[9] === 'live' ? 1 : 0, m[2], m[3]]);
    }
  });
  matches.sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : (a[0] < b[0] ? -1 : 1));
  const out = { season: cs, matches, refreshed: { n: cov?.n || 0, done: cov?.done || 0 } };
  await kvSet(env, ck, out);
  return out;
}

// ---------- team style profile ----------
async function apiStyle(env, league) {
  const cs = curSeason(), ck = 'sty1:' + league;
  const c = await kvGet(env, ck, HOUR);
  if (c) return c;
  const rows = (await env.DB.prepare('SELECT id, home_id, away_id, home_name, away_name, home_score hg, away_score ag, hxg, axg, xgest, sty FROM matches WHERE league=? AND season=? AND completed=1 AND home_score IS NOT NULL').bind(league, cs).all()).results || [];
  const T = {};
  const t0 = (id, name) => T[id] ??= { id, name, n: 0, ns: 0, poss: 0, pas: 0, pasa: 0, opas: 0, crs: 0, lb: 0, def: 0, sh: 0, osh: 0, sot: 0, gf: 0, ga: 0, nx: 0, nxe: 0, xg: 0, xga: 0, xsh: 0, xosh: 0, spg: 0, peng: 0, opg: 0, bx: 0, shn: 0, dist: 0, nd: 0, cor: 0 };
  for (const m of rows) {
    const H = t0(m.home_id, m.home_name), A = t0(m.away_id, m.away_name);
    H.n++; A.n++; H.gf += m.hg; H.ga += m.ag; A.gf += m.ag; A.ga += m.hg;
    let s = null; try { s = m.sty ? JSON.parse(m.sty) : null; } catch (e) { s = null; }
    if (!s || !s.h || s.h.poss == null || s.a.poss == null) continue;
    for (const [me, op, a, b, xg, xga] of [[H, A, s.h, s.a, m.hxg, m.axg], [A, H, s.a, s.h, m.axg, m.hxg]]) {
      me.ns++; me.poss += a.poss; me.pas += a.pas || 0; me.pasa += a.pasa || 0; me.opas += b.pas || 0; me.crs += a.crs || 0; me.lb += a.lb || 0;
      me.def += (a.tk || 0) + (a.itc || 0) + (a.fc || 0); me.sh += a.sh || 0; me.osh += b.sh || 0; me.sot += a.sot || 0; me.cor += a.cor || 0;
      me.spg += a.spg || 0; me.peng += a.peng || 0; me.opg += a.opg || 0; me.bx += a.bx || 0; me.shn += (a.sh || 0); me.dist += a.dist || 0; me.nd += a.ns || 0;
      if (xg != null && xga != null) { me.nx++; if (m.xgest === 1) me.nxe++; me.xg += xg; me.xga += xga; me.xsh += a.sh || 0; me.xosh += b.sh || 0; }
    }
  }
  const r2 = (v, d = 2) => v == null || !Number.isFinite(v) ? null : +v.toFixed(d);
  const teams = Object.values(T).map(t => {
    const goals = t.spg + t.peng + t.opg;
    return {
      id: t.id, name: t.name, n: t.n, ns: t.ns, nx: t.nx, nxe: t.nxe,
      poss: t.ns ? r2(t.poss / t.ns, 1) : null,
      pacc: t.pas ? r2(100 * t.pasa / t.pas, 1) : null,
      pas: t.ns ? r2(t.pas / t.ns, 0) : null,
      ppda: t.def ? r2(t.opas / t.def, 1) : null,
      sh: t.ns ? r2(t.sh / t.ns, 1) : null,
      osh: t.ns ? r2(t.osh / t.ns, 1) : null,
      xgsh: t.xsh ? r2(t.xg / t.xsh, 3) : null,
      xgash: t.xosh ? r2(t.xga / t.xosh, 3) : null,
      xg: t.nx ? r2(t.xg / t.nx) : null, xga: t.nx ? r2(t.xga / t.nx) : null,
      crs: t.ns ? r2(t.crs / t.ns, 1) : null,
      lbp: t.pas ? r2(100 * t.lb / t.pas, 1) : null,
      box: t.nd ? r2(100 * t.bx / Math.max(1, t.nd), 1) : null,
      dist: t.nd ? r2(t.dist / t.nd, 1) : null,
      spg: t.spg, peng: t.peng, opg: t.opg, goals,
      spShare: goals ? r2(100 * (t.spg + t.peng) / goals, 1) : null,
    };
  }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const out = { league, season: cs, matches: rows.length, covered: rows.filter(m => m.sty).length, teams };
  await kvSet(env, ck, out);
  return out;
}

// ---------- UEFA league-phase simulation inputs ----------
const UEFA_KEYS = ['uefa.champions', 'uefa.europa', 'uefa.europa.conf'];
async function apiCupSim(env, league) {
  const cs = curSeason(), ck = 'cs2:' + league;
  const c = await kvGet(env, ck, 30 * MIN);
  if (c) return c;
  // strength from every UEFA match of this season (all three cups) plus last season's at weight 0.4
  const all = (await env.DB.prepare("SELECT id, league, season, stage, kickoff, completed, home_id, home_name, away_id, away_name, home_score hg, away_score ag, home_so, away_so, leg, hxg, axg, xgest FROM matches WHERE league LIKE 'uefa.%' AND season>=? ORDER BY kickoff").bind(cs - 1).all()).results || [];
  const fitMs = [];
  for (const m of all) {
    if (!m.completed || m.hg == null || m.ag == null) continue;
    const xgOk = m.hxg != null && m.axg != null;
    const hg = xgOk ? (1 - TM_XW) * m.hg + TM_XW * m.hxg : m.hg, ag = xgOk ? (1 - TM_XW) * m.ag + TM_XW * m.axg : m.ag;
    fitMs.push(m.season === cs ? { home_id: m.home_id, away_id: m.away_id, hg, ag } : { home_id: m.home_id, away_id: m.away_id, hg, ag, old: 1, wt: TM_PRIOR });
  }
  const M = tmFit(fitMs, TM_K);
  const phase = all.filter(m => m.league === league && m.season === cs && m.stage === 'league-phase');
  const T = {};
  const t0 = (id, name) => T[id] ??= { id, name, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, agf: 0, aw: 0, pts: 0 };
  const left = [];
  for (const m of phase) {
    const h = t0(m.home_id, m.home_name), a = t0(m.away_id, m.away_name);
    if (m.completed && m.hg != null && m.ag != null) {
      h.p++; a.p++; h.gf += m.hg; h.ga += m.ag; a.gf += m.ag; a.ga += m.hg; a.agf += m.ag;
      if (m.hg > m.ag) { h.w++; a.l++; h.pts += 3; } else if (m.hg < m.ag) { a.w++; h.l++; a.pts += 3; a.aw++; } else { h.d++; a.d++; h.pts++; a.pts++; }
    } else {
      const p = tmProb(M, m.home_id, m.away_id);
      left.push([String(m.id), m.home_id, m.away_id, +p.lh.toFixed(3), +p.la.toFixed(3), m.kickoff]);
    }
  }
  const str = {};
  for (const id of Object.keys(T)) { const x = M.T[id]; str[id] = [x ? +x.att.toFixed(3) : 1, x ? +x.def.toFixed(3) : 1, x ? x.n : 0]; }
  // knockout fixtures between known teams (ESPN lists later rounds with placeholder sides): [stage, leg, home, away, done, hg, ag, home pens, away pens]
  const kom = all.filter(m => m.league === league && m.season === cs && KO.includes(m.stage));
  const ko = kom.length;
  const km = kom.filter(m => T[m.home_id] && T[m.away_id]).map(m => { const d = m.completed && m.hg != null && m.ag != null; return [m.stage, m.leg || null, m.home_id, m.away_id, d ? 1 : 0, d ? m.hg : null, d ? m.ag : null, d ? m.home_so : null, d ? m.away_so : null, String(m.id), m.kickoff]; });
  const out = { league, season: cs, H: +M.H.toFixed(3), A: +M.A.toFixed(3), teams: Object.values(T), left, str, played: phase.length - left.length, total: phase.length, ko, km, fitN: fitMs.length, xgE: all.filter(m => m.completed && m.hxg != null && m.xgest === 1).length };
  await kvSet(env, ck, out);
  return out;
}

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

const APP_HTML = "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"theme-color\" content=\"#0f1d17\">\n<meta name=\"apple-mobile-web-app-capable\" content=\"yes\">\n<meta name=\"apple-mobile-web-app-title\" content=\"纯净球讯\">\n<title>纯净球讯</title>\n<style>\n:root{--bg:#f3f5f4;--card:#fff;--ink:#14201b;--sub:#6b7a73;--line:#e6ebe8;--acc:#0f7a4f;--acc2:#e7f4ee;--dark:#0f1d17;--win:#0f7a4f;--lose:#c2412d;--draw:#8a9690}\n@media (prefers-color-scheme:dark){:root{--bg:#0c1210;--card:#151d1a;--ink:#e8efeb;--sub:#8b9a93;--line:#24302b;--acc:#35c287;--acc2:#16271f;--dark:#0b1411}}\n*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}\nhtml,body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,\"PingFang SC\",\"Hiragino Sans GB\",\"Microsoft YaHei\",system-ui,sans-serif}\nhtml,body{overscroll-behavior-y:none}\na{color:inherit;text-decoration:none}\nheader{position:sticky;top:0;z-index:5;background:var(--dark);color:#fff;padding:calc(env(safe-area-inset-top) + 10px) 14px 10px;display:flex;align-items:center;gap:10px}\nheader .back{font-size:22px;line-height:1;padding:0 6px 0 0;cursor:pointer;opacity:.9}\nheader .lang{border:1px solid rgba(255,255,255,.35);background:transparent;color:#fff;border-radius:999px;padding:3px 10px;font:600 12px/1.4 inherit;cursor:pointer;flex:none}\nheader .lang b{color:#5fe0a3}\nheader h1{font-size:17px;margin:0;font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\nbody{min-height:100dvh}\nmain{overflow-x:clip;padding:10px 10px calc(64px + env(safe-area-inset-bottom));max-width:760px;margin:0 auto}\nnav.bottom{position:fixed;bottom:0;left:0;right:0;z-index:5;background:var(--card);border-top:1px solid var(--line);display:flex;padding-bottom:env(safe-area-inset-bottom)}\nnav.bottom a{flex:1;text-align:center;padding:9px 0 8px;font-size:12px;color:var(--sub)}\nnav.bottom a b{display:block;font-size:18px;line-height:1.2;font-weight:600}\nnav.bottom a.on{color:var(--acc)}\n.card{background:var(--card);border-radius:12px;margin:0 0 10px;overflow:hidden;border:1px solid var(--line)}\n.card h3{margin:0;padding:10px 12px;font-size:13px;color:var(--sub);font-weight:600;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}\n.tabs{display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px;scrollbar-width:none}\n.tabs::-webkit-scrollbar{display:none}\n.tabs a,.tabs button{flex:none;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:6px 13px;border-radius:999px;font-size:14px;cursor:pointer}\n.tabs .on{background:var(--acc);border-color:var(--acc);color:#fff}\n.dates{display:flex;gap:6px;overflow-x:auto;padding:2px 0 10px;scrollbar-width:none}\n.dates::-webkit-scrollbar{display:none}\n.dates a{flex:none;min-width:52px;padding-left:6px!important;padding-right:6px!important;text-align:center;border-radius:10px;padding:6px 0;background:var(--card);border:1px solid var(--line);font-size:12px;color:var(--sub)}\n.dates a b{display:block;font-size:16px;color:var(--ink)}\n.dates a.on{background:var(--acc);border-color:var(--acc);color:#fff}.dates a.on b{color:#fff}\n.m{display:grid;grid-template-columns:52px 1fr 58px 1fr;align-items:center;padding:10px 10px;border-top:1px solid var(--line);gap:6px}\n.card h3+.m,.card .m:first-child{border-top:0}\n.m .t{font-size:12px;color:var(--sub);text-align:left;line-height:1.25}\n.m .tm{display:flex;align-items:center;gap:6px;min-width:0}\n.m .tm span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.m .tm.h{justify-content:flex-end;text-align:right}\n.m .sc{text-align:center;font-weight:700;font-variant-numeric:tabular-nums;font-size:16px}\n.m .sc small{display:block;font-size:10px;font-weight:500;color:var(--sub)}\n.m .w{font-weight:700}\nimg.lg{width:22px;height:22px;object-fit:contain;flex:none}\nimg.lg.big{width:52px;height:52px}\n.empty{padding:28px 12px;text-align:center;color:var(--sub);font-size:14px}\ntable{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}\nth,td{padding:8px 4px;text-align:center;font-size:13px;border-top:1px solid var(--line);white-space:nowrap}\nth{color:var(--sub);font-weight:600;font-size:12px;border-top:0;position:sticky;top:0;background:var(--card)}\ntd.l,th.l{text-align:left}\ntd.tn{text-align:left;max-width:150px;overflow:hidden;text-overflow:ellipsis}\ntd.tn a{display:flex;align-items:center;gap:6px}\ntd.tn a span{overflow:hidden;text-overflow:ellipsis}\n@media(max-width:480px){th,td{padding-left:3px;padding-right:3px}td.tn a span{display:block;max-width:31vw}.pv td{padding:8px 5px}.pv td.l{white-space:normal;overflow-wrap:anywhere}}\ntd.rk{width:30px;color:var(--sub);position:relative}\ntd.rk i{position:absolute;left:0;top:6px;bottom:6px;width:3px;border-radius:2px}\ntd b{font-weight:700}\n.scroll{overflow-x:auto}\n.pb{display:flex;height:18px;border-radius:9px;overflow:hidden;font-size:11px;font-weight:600;line-height:18px;font-variant-numeric:tabular-nums}\n.pb i{font-style:normal;text-align:center;min-width:34px;white-space:nowrap}\n.pb .w{background:#d9f2e3;color:#13803f}.pb .d{background:#eceeed;color:#5b6660}.pb .l{background:#dde8f7;color:#2a5ea8}\n.mp{padding:0 10px 9px 68px;margin-top:-4px}\n.pv-prob{padding:10px 12px 12px}.pv-prob .pb{height:26px;line-height:26px;border-radius:13px;font-size:13px}.pv-prob .nm{display:flex;justify-content:space-between;font-size:12px;color:var(--sub);margin-bottom:6px}\n.legend{padding:8px 12px;font-size:12px;color:var(--sub);display:flex;flex-wrap:wrap;gap:4px 14px;border-top:1px solid var(--line)}\n.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px;vertical-align:-1px}\n.mh{padding:16px 12px 14px;text-align:center}\n.mh .lgname{font-size:12px;color:var(--sub);margin-bottom:10px}\n.mh .row{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:8px}\n.mh .tmb{display:flex;flex-direction:column;align-items:center;gap:6px;font-weight:600;font-size:14px}\n.mh .big{font-size:34px;font-weight:800;font-variant-numeric:tabular-nums;letter-spacing:1px}\n.mh .st{font-size:12px;color:var(--sub);margin-top:4px}\n.ev{display:grid;grid-template-columns:1fr 44px 1fr;align-items:center;padding:7px 10px;border-top:1px solid var(--line);font-size:13px;gap:6px}\n.ev .mn{text-align:center;color:var(--sub);font-variant-numeric:tabular-nums;font-size:12px}\n.ev .r{text-align:left}.ev .lft{text-align:right}\n.ev small{display:block;color:var(--sub);font-size:11px}\n.ic{display:inline-block;font-size:11px;font-weight:700;min-width:16px;height:16px;line-height:16px;text-align:center;border-radius:3px;margin:0 3px;vertical-align:-2px}\n.ic.g{background:var(--acc2);color:var(--acc)}\n.ic.y{background:#f4c430;color:#4a3a00;width:11px;min-width:11px;height:15px}\n.ic.rd{background:#d63a2a;color:#fff;width:11px;min-width:11px;height:15px}\n.ic.in{color:var(--acc)}.ic.out{color:var(--lose)}\n.pl{display:flex;align-items:center;gap:8px;padding:7px 12px;border-top:1px solid var(--line);font-size:14px}\n.pl .no{width:24px;text-align:center;color:var(--sub);font-variant-numeric:tabular-nums;font-size:13px}\n.pl .nm{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.pl .ps{font-size:11px;color:var(--sub);width:34px;text-align:right}\n.bar{padding:8px 12px;border-top:1px solid var(--line)}\n.bar .lab{display:flex;justify-content:space-between;font-size:13px;margin-bottom:5px;font-variant-numeric:tabular-nums}\n.bar .lab span:nth-child(2){color:var(--sub);font-size:12px}\n.bar .tr{display:flex;gap:4px;height:6px}\n.bar .tr i{display:block;border-radius:3px;background:var(--line);flex:1;position:relative;overflow:hidden}\n.bar .tr i b{position:absolute;top:0;bottom:0;background:var(--acc)}\n.bar .tr i:first-child b{right:0}.bar .tr i:last-child b{left:0;background:#7b8c85}\n.filters{display:flex;flex-wrap:wrap;gap:8px;padding:10px 12px;align-items:center}\n.filters label{font-size:12px;color:var(--sub);display:flex;flex-direction:column;gap:3px}\n.filters input,.filters select{font:inherit;font-size:14px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);min-width:0}\n.quick{display:flex;gap:6px;padding:0 12px 10px;flex-wrap:wrap}\n.quick button{border:1px solid var(--line);background:var(--bg);color:var(--ink);border-radius:999px;padding:4px 11px;font-size:13px;cursor:pointer}\n.br{display:flex;gap:10px;overflow-x:auto;padding:12px}\n.br .col{flex:none;width:180px;display:flex;flex-direction:column}\n.br .col h4{margin:0 0 8px;font-size:12px;color:var(--sub);text-align:center}\n.br .col .ties{flex:1;display:flex;flex-direction:column;justify-content:space-around;gap:8px}\n.tie{border:1px solid var(--line);border-radius:9px;background:var(--bg);font-size:13px;overflow:hidden}\n.tie .tr{display:flex;align-items:center;gap:6px;padding:5px 8px}\n.tie .tr+.tr{border-top:1px solid var(--line)}\n.tie .tr span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.tie .tr b{font-variant-numeric:tabular-nums}\n.tie .tr.win span{font-weight:700}\n.tie .legs{font-size:11px;color:var(--sub);padding:3px 8px;border-top:1px dashed var(--line)}\n.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}\n.grid a{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 14px;font-weight:700;font-size:17px}\n.grid a small{display:block;font-weight:500;font-size:12px;color:var(--sub);margin-top:3px}\n.muted{color:var(--sub);font-size:12px}\n.rlc{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;margin:2px 0 2px 4px;white-space:nowrap}.rlc.warn{background:#fdf0dc;color:#9a5b00}.rlc.bad{background:#fbe3df;color:var(--lose)}.rlc.good{background:var(--acc2);color:var(--acc)}.rlc.info{background:#e6eef8;color:#2b5d8f}.rlc.mute{background:var(--line);color:var(--sub)}\n.rlrow{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 12px;border-top:1px solid var(--line);color:var(--ink);text-decoration:none}.rlrow.on{background:var(--acc2)}.rlrow .ch{text-align:right}\n.rlsw a.on{outline:2px solid var(--acc)}.rlwhy{padding:4px 12px 8px;font-size:14px;line-height:1.55}.rlwhy p{margin:6px 0}\n.rlt td{padding:6px 10px;border-top:1px solid var(--line);font-size:13px;text-align:center;white-space:nowrap}.rlt td.l{text-align:left;white-space:normal}\n.zb{display:inline-block;position:relative;width:60px;height:6px;border-radius:3px;background:var(--line);vertical-align:middle;margin-right:5px}.zb i{position:absolute;top:-2px;width:10px;height:10px;border-radius:50%;margin-left:-5px}\n.rlshots>div{display:flex;gap:10px;padding:6px 12px;border-top:1px solid var(--line);font-size:13px}.rlshots>div span:first-child{width:44px;color:var(--sub)}.rlshots b{width:40px}\n.nwi{padding:10px 12px;border-top:1px solid var(--line)}.nwi a{color:var(--ink)}.nwi p{margin:4px 0;font-size:13px;color:var(--sub);line-height:1.45}\n.pill{display:inline-block;font-size:11px;padding:1px 7px;border-radius:999px;background:var(--acc2);color:var(--acc);margin-left:6px;vertical-align:1px}\n.pager{display:flex;justify-content:space-between;align-items:center;padding:0 2px 10px}\n.pager button{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:6px 12px;font-size:14px;cursor:pointer}\n.pager span{font-size:13px;color:var(--sub)}\n.loading{padding:40px 0;text-align:center;color:var(--sub)}\n.res{display:inline-block;width:18px;height:18px;line-height:18px;border-radius:4px;color:#fff;font-size:11px;font-weight:700;text-align:center}\n.star{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:999px;padding:5px 14px;font-size:14px;cursor:pointer;margin-top:10px}.star.on{background:#fff6d6;border-color:#f0c64a;color:#a5780a}\n.cmp{width:100%;border-collapse:collapse}.cmp td{padding:7px 10px;border-top:1px solid var(--line);font-size:14px}.cmp td.v{width:30%;font-variant-numeric:tabular-nums}.cmp td.v.l{text-align:right}.cmp td.k{text-align:center;color:var(--mut,#888);font-size:12px;width:40%}.cmp td.win{font-weight:800;color:var(--acc)}.cmp-h{display:flex;gap:8px;padding:12px}.cmp-h a{flex:1;text-align:center;font-weight:700;color:var(--ink);text-decoration:none}.cmp-h .vs{flex:0;color:var(--mut,#888);font-weight:400}.cal-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid var(--line)}.cal-bar a,.cal-bar button{font:inherit;font-size:13px;padding:6px 12px;border-radius:16px;border:1px solid var(--line);background:none;color:var(--ink);text-decoration:none;cursor:pointer}.cal-bar a{background:var(--ink);color:#fff;border-color:var(--ink)}.cal-bar .muted{font-size:12px;width:100%}.fav-row{display:flex;align-items:center;gap:8px;padding:9px 12px;border-top:1px solid var(--line);font-size:14px;color:var(--ink);text-decoration:none}.fav-row .nm{font-weight:600;flex:1;display:flex;align-items:center;gap:6px;min-width:0}.fav-row .nx{color:var(--sub);font-size:12px;text-align:right}\n.pv{width:100%;border-collapse:collapse;font-size:14px}.pv td{padding:8px 10px;text-align:center;border-top:1px solid var(--line)}.pv td.l{text-align:left}.pv tr:first-child td{border-top:0;color:var(--sub);font-size:12px}\n.res.W{background:var(--win)}.res.L{background:var(--lose)}.res.D{background:var(--draw)}\n.rrow{display:flex;align-items:center;gap:8px;padding:6px 0}.rname{width:68px;flex:none;font-size:13px;color:var(--mut,#6b7280)}.rbar{flex:1;height:8px;border-radius:4px;background:var(--line);overflow:hidden}.rbar i{display:block;height:100%;border-radius:4px}.rval{width:86px;flex:none;font-size:13px;text-align:right}.rval b{font-size:16px}.rtext{flex:1;font-size:13px;line-height:1.5}.rverdict{margin:8px 12px 4px;padding:10px 12px;border-left:4px solid;border-radius:6px;background:rgba(127,127,127,.08);font-weight:700;font-size:16px}.rsec{padding:10px 12px 2px;font-weight:700;font-size:14px}.rlist{margin:4px 0 6px;padding:0 14px 0 30px;font-size:13px;line-height:1.6}\n.rt{display:inline-block;min-width:28px;padding:0 4px;border-radius:4px;color:#fff;font-size:12px;font-weight:700;text-align:center;line-height:18px;margin-left:4px}\n.sos-chip{display:inline-block;margin:2px;padding:2px 4px;border:1px solid;border-radius:4px;color:var(--ink);white-space:nowrap}.legend.sos-control select{max-width:100%;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:4px}\n.vd{border-left:4px solid var(--acc)}.vdk{padding:10px 12px 0;font-size:12px;color:var(--sub);font-weight:600}.vdh{padding:2px 12px 8px;font-size:18px;font-weight:700;line-height:1.35;overflow-wrap:anywhere}.vdl{margin:0;padding:0 12px 10px 28px;font-size:14px;line-height:1.6}.vdl li{margin:2px 0}.vdm{color:var(--acc);white-space:nowrap;font-size:13px}\n.vdp{display:flex;gap:8px;align-items:flex-start;padding:10px 12px;border-top:1px solid var(--line);font-size:14px}.vdp .vi{flex:none;width:22px;text-align:center}.vdp .vn{flex:1;min-width:0;overflow-wrap:anywhere}.vdp .vt{font-size:12px;color:var(--sub)}.vdp .vnm{font-size:16px;font-weight:700}.vdp .vdl{padding:4px 0 0 18px}.vdp.s{padding:3px 0;border:0;font-size:13px}.vdp .rt{flex:none}.vdp img.lg{width:18px;height:18px;vertical-align:-4px}\n.vdr{display:flex;align-items:center;gap:8px;padding:10px 12px;border-top:1px solid var(--line);font-size:14px}.vdr .vn{flex:1;min-width:0}.vdr small{display:block;color:var(--sub);font-size:12px}.vdr img.lg,.vdn img.lg,.vdx img.lg{width:18px;height:18px;vertical-align:-4px}.vdr .vp{flex:none;font-size:18px;font-weight:800;color:var(--acc);font-variant-numeric:tabular-nums}\n.vdn,.vdx{display:block;padding:10px 12px;border-top:1px solid var(--line);font-size:14px}.vdn .t{font-size:12px;color:var(--sub)}.vdn .g,.vdx .g{display:block;margin:2px 0;line-height:1.5}.vdn .r,.vdx .r{margin:2px 0 6px}\n.tg{display:inline-block;font-size:12px;font-weight:600;line-height:1.5;padding:1px 8px;border-radius:999px;margin:2px 4px 2px 0;background:var(--acc2);color:var(--acc);white-space:nowrap}.tg.b{background:rgba(217,119,6,.14);color:#b45309}\n.atk{display:flex;gap:10px;align-items:flex-start;width:100%;text-align:left;background:none;border:0;border-top:1px solid var(--line);padding:9px 12px;font:inherit;font-size:14px;color:inherit;cursor:pointer}.atk .bx{flex:none;width:20px;height:20px;border-radius:5px;border:2px solid var(--acc);background:var(--acc);color:#fff;font-size:13px;line-height:16px;text-align:center}.atk.off .bx{background:none;color:transparent;border-color:var(--sub)}.atk.off b{text-decoration:line-through}.atk .ai{flex:none;width:20px;text-align:center}div.atk{cursor:default}.avt{font-weight:700;padding:9px 12px 4px;border-top:1px solid var(--line)}.avt+.atk,.avt+.atr{border-top:0}.atk .vn{flex:1;min-width:0;overflow-wrap:anywhere}.atk small{display:block;color:var(--sub);font-size:12px;line-height:1.5}\n.atr{padding:10px 12px;border-top:1px solid var(--line);font-size:14px;line-height:1.6}\n.vdb{padding:0 12px 10px}.vdb a{display:flex;align-items:center;gap:8px;padding:4px 0;font-size:13px}.vdb .n{width:42%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.vdb .n img{width:18px;height:18px;vertical-align:-4px}.vdb i{flex:1;height:8px;border-radius:4px;background:var(--line);overflow:hidden}.vdb i b{display:block;height:100%;background:var(--acc)}.vdb .p{width:42px;text-align:right;font-weight:700;font-variant-numeric:tabular-nums}\n</style>\n</head>\n<body>\n<header><span class=\"back\" id=\"back\" hidden>‹</span><h1 id=\"title\">纯净球讯</h1><button id=\"lang\" class=\"lang\" type=\"button\" aria-label=\"Language\">中 / EN / ES</button></header>\n<main id=\"app\"><div class=\"loading\">加载中…</div></main>\n<nav class=\"bottom\">\n  <a href=\"#/\" data-n=\"home\"><b>⚽</b><span>比赛</span></a>\n  <a href=\"#/v\" data-n=\"verdict\"><b>💡</b><span>结论</span></a>\n  <a href=\"#/comps\" data-n=\"comps\"><b>🏆</b><span>赛事</span></a>\n  <a href=\"#/stats\" data-n=\"stats\"><b>📊</b><span>数据</span></a>\n</nav>\n<script>\nlet LANG='zh';try{const nl=(navigator.language||'').toLowerCase();LANG=localStorage.getItem('lang')||(nl.startsWith('zh')?'zh':nl.startsWith('es')?'es':'en')}catch(e){}\nif(!['zh','en','es'].includes(LANG))LANG='en';\nconst EN={\"上周\": \"Prev week\", \"下周\": \"Next week\", \"两回合比分为总比分，括号内为点球大战比分。点日期查看单场。\": \"Two-leg scores are aggregate; brackets show penalty shoot-out. Tap a date for the match.\", \"中场\": \"Midfielders\", \"主教练：\": \"Manager: \", \"乌龙球\": \"Own goal\", \"事件\": \"Events\", \"五大联赛\": \"Top 5 leagues\", \"乌龙\": \"OG\", \"今天\": \"Today\", \"任意球\": \"free kick\", \"传中\": \"Crosses\", \"传球\": \"Passes\", \"传球成功率\": \"Pass accuracy\", \"伤\": \"Inj\", \"位置\": \"Pos\", \"保级附加赛\": \"Relegation play-off\", \"全部\": \"All\", \"其他\": \"Other\", \"决赛\": \"Final\", \"净\": \"GD\", \"出场\": \"Apps\", \"出场分钟\": \"Minutes\", \"出场次数\": \"Appearances\", \"分\": \"Pts\", \"分钟\": \"Min\", \"分钟数根据换人和红牌时间估算。\": \"Minutes are estimated from substitution and red-card times.\", \"前锋\": \"Forwards\", \"加载中\": \"Loading\", \"加载失败：\": \"Failed to load: \", \"助攻\": \"Assists\", \"助攻：\": \"Assist: \", \"升级\": \"Promotion\", \"半决赛\": \"Semi-finals\", \"可以先看上赛季的对阵。\": \"You can view last season's bracket meanwhile.\", \"后卫\": \"Defenders\", \"失球\": \"Conceded\", \"头球\": \"header\", \"完场\": \"FT\", \"对手\": \"Opponent\", \"射正\": \"On target\", \"射门\": \"Shots\", \"平\": \"D\", \"开始\": \"From\", \"德甲\": \"Bundesliga\", \"意甲\": \"Serie A\", \"成功传中\": \"Accurate crosses\", \"成功传球\": \"Accurate passes\", \"成功抢断\": \"Tackles won\", \"成功长传\": \"Accurate long balls\", \"扑救\": \"Saves\", \"技术统计\": \"Team stats\", \"抢断\": \"Tackles\", \"拦截\": \"Interceptions\", \"排序\": \"Sort by\", \"控球率\": \"Possession\", \"日期\": \"Date\", \"暂无事件\": \"No events yet\", \"暂无技术统计\": \"No team stats yet\", \"暂无数据\": \"No data\", \"暂无比赛\": \"No matches\", \"暂无积分榜\": \"No table available\", \"暂无详细数据，稍后再来看看\": \"No details yet, check back later\", \"暂无阵容数据\": \"No squad data\", \"替补\": \"Substitutes\", \"有效解围\": \"Effective clearances\", \"未开始\": \"Not started\", \"本赛季\": \"This season\", \"本赛季已完赛\": \"Finished this season:\", \"欧冠\": \"Champions League\", \"欧冠资格赛\": \"UCL qualifying\", \"欧协联\": \"Conference League\", \"欧协联资格赛\": \"UECL qualifying\", \"欧战\": \"European cups\", \"欧联\": \"Europa League\", \"欧联资格赛\": \"UEL qualifying\", \"比分\": \"Score\", \"比赛\": \"Matches\", \"没有比赛\": \"no matches\", \"法甲\": \"Ligue 1\", \"淘汰赛\": \"Knockouts\", \"淘汰赛还没开始，联赛阶段结束后这里会生成对阵图。\": \"Knockouts haven't started; the bracket appears after the league phase.\", \"淘汰赛附加赛\": \"Knockout play-offs\", \"点球\": \"Pens\", \"点球大战\": \"Penalty shoot-out\", \"点球进球\": \"Penalty goals\", \"犯规\": \"Fouls\", \"球员\": \"Player\", \"球员数据\": \"Player stats\", \"球队\": \"Team\", \"直接进16强\": \"Round of 16\", \"积分榜\": \"Table\", \"积分榜 · 赛程 · 对阵\": \"Table · Fixtures · Bracket\", \"积分榜 · 赛程 · 球员\": \"Table · Fixtures · Players\", \"红\": \"R\", \"红牌\": \"Red cards\", \"纯净球讯\": \"Pure Football\", \"结束\": \"To\", \"联赛阶段\": \"League phase\", \"胜\": \"W\", \"英超\": \"Premier League\", \"被封堵射门\": \"Blocked shots\", \"被犯规\": \"Fouled\", \"西甲\": \"LaLiga\", \"角球\": \"Corners\", \"解围\": \"Clearances\", \"负\": \"L\", \"赛\": \"P\", \"赛事\": \"Comps\", \"赛季数据正在后台陆续补全。\": \"Season data is still being filled in.\", \"赛程\": \"Fixtures\", \"越位\": \"Offsides\", \"近 30 天\": \"Last 30 days\", \"近 5 场\": \"Last 5\", \"近 7 天\": \"Last 7 days\", \"这一周没有比赛\": \"No matches this week\", \"这个时间段内没有出场记录\": \"No appearances in this period\", \"这个时间段内没有数据。\": \"No data in this period.\", \"进/失\": \"GF:GA\", \"进球\": \"Goals\", \"进球+助攻\": \"Goals + assists\", \"进行中\": \"Live\", \"逐场数据\": \"Match log\", \"重试\": \"Retry\", \"长传\": \"Long balls\", \"门将\": \"Goalkeepers\", \"阵容\": \"Squad\", \"降级\": \"Relegation\", \"首发\": \"Starts\", \"首发名单通常在开赛前约 1 小时公布\": \"Line-ups are usually announced about 1 hour before kick-off\", \"首发未公布\": \"Line-up not announced\", \"黄\": \"Y\", \"黄/红\": \"Y/R\", \"黄牌\": \"Yellow cards\", \"场，已收录球员数据\": \"; player data for\", \"场，其余正在后台补全。\": \"so far — the rest is being filled in.\"};\nconst ES={\"Prev week\":\"Semana anterior\",\"Next week\":\"Semana siguiente\",\"Two-leg scores are aggregate; brackets show penalty shoot-out. Tap a date for the match.\":\"Los resultados a doble partido son globales; entre paréntesis, la tanda de penaltis. Toca una fecha para ver el partido.\",\"Midfielders\":\"Centrocampistas\",\"Manager: \":\"Entrenador: \",\"Own goal\":\"Gol en propia\",\"Events\":\"Incidencias\",\"Top 5 leagues\":\"5 grandes ligas\",\"OG\":\"p.p.\",\"Today\":\"Hoy\",\"free kick\":\"tiro libre\",\"Crosses\":\"Centros\",\"Passes\":\"Pases\",\"Pass accuracy\":\"Precisión de pase\",\"Inj\":\"Les.\",\"Pos\":\"Pos.\",\"Relegation play-off\":\"Promoción de permanencia\",\"All\":\"Todos\",\"Other\":\"Otros\",\"Final\":\"Final\",\"GD\":\"DG\",\"Apps\":\"PJ\",\"Minutes\":\"Minutos\",\"Appearances\":\"Partidos\",\"Pts\":\"Pts\",\"Min\":\"Min\",\"Minutes are estimated from substitution and red-card times.\":\"Los minutos se estiman a partir de los cambios y las expulsiones.\",\"Forwards\":\"Delanteros\",\"Loading\":\"Cargando\",\"Failed to load: \":\"Error al cargar: \",\"Assists\":\"Asistencias\",\"Assist: \":\"Asistencia: \",\"Promotion\":\"Ascenso\",\"Semi-finals\":\"Semifinales\",\"You can view last season's bracket meanwhile.\":\"Mientras tanto, puedes ver el cuadro de la temporada pasada.\",\"Defenders\":\"Defensas\",\"Conceded\":\"Encajados\",\"header\":\"cabezazo\",\"FT\":\"Final\",\"Opponent\":\"Rival\",\"On target\":\"A puerta\",\"Shots\":\"Tiros\",\"From\":\"Desde\",\"Bundesliga\":\"Bundesliga\",\"Serie A\":\"Serie A\",\"Accurate crosses\":\"Centros precisos\",\"Accurate passes\":\"Pases precisos\",\"Tackles won\":\"Entradas ganadas\",\"Accurate long balls\":\"Balones largos precisos\",\"Saves\":\"Paradas\",\"Team stats\":\"Estadísticas del equipo\",\"Tackles\":\"Entradas\",\"Interceptions\":\"Intercepciones\",\"Sort by\":\"Ordenar por\",\"Possession\":\"Posesión\",\"Date\":\"Fecha\",\"No events yet\":\"Aún no hay incidencias\",\"No team stats yet\":\"Aún no hay estadísticas del equipo\",\"No data\":\"Sin datos\",\"No matches\":\"Sin partidos\",\"No table available\":\"Clasificación no disponible\",\"No details yet, check back later\":\"Aún no hay detalles, vuelve más tarde\",\"No squad data\":\"Sin datos de la plantilla\",\"Substitutes\":\"Suplentes\",\"Effective clearances\":\"Despejes efectivos\",\"Not started\":\"No empezado\",\"This season\":\"Esta temporada\",\"Finished this season:\":\"Terminados esta temporada:\",\"Champions League\":\"Champions League\",\"UCL qualifying\":\"Previa de Champions\",\"Conference League\":\"Conference League\",\"UECL qualifying\":\"Previa de Conference\",\"European cups\":\"Copas europeas\",\"Europa League\":\"Europa League\",\"UEL qualifying\":\"Previa de Europa League\",\"Score\":\"Resultado\",\"Matches\":\"Partidos\",\"no matches\":\"sin partidos\",\"Ligue 1\":\"Ligue 1\",\"Knockouts\":\"Eliminatorias\",\"Knockouts haven't started; the bracket appears after the league phase.\":\"Las eliminatorias no han empezado; el cuadro aparecerá tras la fase de liga.\",\"Knockout play-offs\":\"Play-off de eliminatorias\",\"Pens\":\"Pen.\",\"Penalty shoot-out\":\"Tanda de penaltis\",\"Penalty goals\":\"Goles de penalti\",\"Fouls\":\"Faltas\",\"Player\":\"Jugador\",\"Player stats\":\"Estadísticas de jugadores\",\"Team\":\"Equipo\",\"Round of 16\":\"Octavos de final\",\"Table\":\"Clasificación\",\"Table · Fixtures · Bracket\":\"Clasificación · Calendario · Cuadro\",\"Table · Fixtures · Players\":\"Clasificación · Calendario · Jugadores\",\"Red cards\":\"Tarjetas rojas\",\"Pure Football\":\"Pure Football\",\"To\":\"Hasta\",\"League phase\":\"Fase de liga\",\"Premier League\":\"Premier League\",\"Blocked shots\":\"Tiros bloqueados\",\"Fouled\":\"Faltas recibidas\",\"LaLiga\":\"LaLiga\",\"Corners\":\"Córners\",\"Clearances\":\"Despejes\",\"Comps\":\"Torneos\",\"Season data is still being filled in.\":\"Los datos de la temporada aún se están completando.\",\"Fixtures\":\"Calendario\",\"Offsides\":\"Fueras de juego\",\"Last 30 days\":\"Últimos 30 días\",\"Last 5\":\"Últimos 5\",\"Last 7 days\":\"Últimos 7 días\",\"No matches this week\":\"No hay partidos esta semana\",\"No appearances in this period\":\"Sin partidos jugados en este periodo\",\"No data in this period.\":\"No hay datos en este periodo.\",\"GF:GA\":\"GF:GC\",\"Goals\":\"Goles\",\"Goals + assists\":\"Goles + asistencias\",\"Live\":\"En directo\",\"Match log\":\"Partidos jugados\",\"Retry\":\"Reintentar\",\"Long balls\":\"Balones largos\",\"Goalkeepers\":\"Porteros\",\"Squad\":\"Plantilla\",\"Relegation\":\"Descenso\",\"Starts\":\"Titular\",\"Line-ups are usually announced about 1 hour before kick-off\":\"Las alineaciones suelen anunciarse 1 hora antes del inicio\",\"Line-up not announced\":\"Alineación no anunciada\",\"Yellow cards\":\"Tarjetas amarillas\",\"; player data for\":\"; datos de jugadores de\",\"so far — the rest is being filled in.\":\"hasta ahora; el resto se está completando.\",\"Round of 32\":\"Dieciseisavos\",\"Quarter-finals\":\"Cuartos de final\",\"Stats\":\"Datos\",\"📅 Add to calendar\":\"📅 Añadir al calendario\",\"Copy link\":\"Copiar enlace\",\"Subscribe once: the calendar follows your followed teams automatically. Alerts 30 min before kickoff.\":\"Suscríbete una vez: el calendario sigue a tus equipos automáticamente. Aviso 30 min antes del inicio.\",\"Copied ✓\":\"Copiado ✓\",\"★ Following\":\"★ Siguiendo\",\"☆ Follow\":\"☆ Seguir\",\"★ My teams\":\"★ Mis equipos\",\"My teams · last / next\":\"Mis equipos · último / próximo\",\"vs \":\"vs \",\"No fixture\":\"Sin partido\",\"📈 Prediction record\":\"📈 Historial de predicciones\",\"Model vs bookmaker odds\":\"Modelo vs cuotas de apuestas\",\"Odds\":\"Cuotas\",\"Strength\":\"Nivel\",\"Season simulation\":\"Simulación de la temporada\",\"Avg pts\":\"Pts medios\",\"Title\":\"Título\",\"Top 4\":\"Top 4\",\"Releg.\":\"Desc.\",\" — rare, so \\\"luck\\\" alone is not an answer; the matches and factors are listed below.\":\": poco habitual, así que la \\\"suerte\\\" sola no lo explica; abajo están los partidos y los factores.\",\" — within normal luck.\":\": dentro de la suerte normal.\",\"Won by 1\":\"Ganó por 1\",\"Lost by 1\":\"Perdió por 1\",\"Opp. missed pen\":\"Penalti fallado rival\",\"Missed pen\":\"Penalti fallado\",\"Opp. red\":\"Roja rival\",\"Own red\":\"Roja propia\",\"Won without the better chances\":\"Ganó sin tener las mejores ocasiones\",\"Lost despite better chances\":\"Perdió pese a tener mejores ocasiones\",\"saved \":\"paradas \",\"shots on target\":\"tiros a puerta\",\". That matches the rating, so the rating is not missing how well the team plays; the extra points did not come from creating more.\":\". Coincide con la valoración, así que la valoración no se pierde lo bien que juega el equipo; los puntos extra no vinieron de generar más.\",\"Other: \":\"Otros: \",\"Measure\":\"Medida\",\"League\":\"Liga\",\"Shots for / against pg\":\"Tiros a favor / en contra por partido\",\"Volume\":\"Volumen\",\"On target for / against pg\":\"A puerta a favor / en contra por partido\",\"xG against\":\"xG en contra\",\" pg\":\" por partido\",\"Chance quality (expected goals)\":\"Calidad de ocasiones (goles esperados)\",\"Set-play xG for / against pg\":\"xG a balón parado a favor / en contra por partido\",\"Chances from corners, free kicks etc.\":\"Ocasiones de córners, tiros libres, etc.\",\"Keeper: goals saved vs xGOT\":\"Portero: goles evitados vs xGOT\",\"Positive = keeper saved more than average\":\"Positivo = el portero paró más que la media\",\"Goals per shot on target\":\"Goles por tiro a puerta\",\"Far above average rarely lasts\":\"Muy por encima de la media rara vez dura\",\"Save rate\":\"Porcentaje de paradas\",\"Same; usually drifts back\":\"Igual; suele volver a la media\",\"Conversion + save rate, a common luck gauge; tends to 100\":\"Conversión + paradas, un indicador habitual de suerte; tiende a 100\",\"Within 1 goal W-D-L\":\"Por 1 gol o menos G-E-P\",\" of games\":\" de los partidos\",\"Close to coin flips\":\"Casi a cara o cruz\",\"Match (most extra points first)\":\"Partido (más puntos extra primero)\",\"Win %\":\"% victoria\",\"xPts\":\"xPts\",\"Shots<br>on tgt\":\"Tiros<br>a puerta\",\"Chances\":\"Ocasiones\",\"Why\":\"Por qué\",\"Close\":\"Ajustado\",\"Simulating the range of luck…\":\"Simulando el margen de la suerte…\",\"Where the gaps come from\":\"De dónde salen las diferencias\",\"Tap a team\":\"Toca un equipo\",\"vs<br>chances\":\"vs<br>ocasiones\",\"≤1 goal<br>W-D-L\":\"≤1 gol<br>G-E-P\",\"Pens<br>F-A\":\"Pen.<br>F-C\",\"Reds<br>opp-own\":\"Rojas<br>rival-propia\",\"Historical prediction accuracy\":\"Acierto histórico de las predicciones\",\"Prediction audit is temporarily unavailable\":\"La auditoría de predicciones no está disponible por ahora\",\"Full record vs odds ›\":\"Historial completo vs cuotas ›\",\"Accuracy\":\"Acierto\",\"Brier score ↓\":\"Puntuación Brier ↓\",\"Sample note\":\"Nota sobre la muestra\",\"Model W/D/L\":\"Modelo G/E/P\",\"Table pick\":\"Pronóstico por tabla\",\"Model\":\"Modelo\",\"Baseline\":\"Referencia\",\"Top five leagues combined\":\"Las cinco grandes ligas juntas\",\"The Brier score measures how accurate the probabilities are and is more stable than hit rate. It ranges from 0 to 2. Lower is better. The table assigns 100% to its pick. The baseline uses this league’s home win, draw and away win frequencies on earlier UTC matchdays, including prior seasons. With no history, each gets one third.\":\"La puntuación Brier mide lo acertadas que son las probabilidades y es más estable que el porcentaje de acierto. Va de 0 a 2. Cuanto más baja, mejor. La tabla asigna un 100% a su pronóstico. La referencia usa las frecuencias de victoria local, empate y victoria visitante de esta liga en jornadas UTC anteriores, incluidas temporadas pasadas. Sin historial, cada una vale un tercio.\",\"Backtest parameters were selected using this season’s data, so the hit rate may be slightly optimistic.\":\"Los parámetros del backtest se eligieron con datos de esta temporada, así que el acierto puede ser algo optimista.\",\"Both rates cover the same finished matches, combining live snapshots with walk-forward backtests from before recording began this season. England, Germany, Italy and France weight goals and xG equally, using goals alone for any match missing either xG value. Spain uses goals only. Each forecast uses results from earlier UTC matchdays and gives last season’s goals a weight of 0.4. The model picks the most likely outcome, breaking ties in home win, draw, away win order. The table picks the team with more points per game before that UTC matchday in the same season, using 1.35 for teams yet to play and picking the home side on ties. Draws count in the accuracy calculation.\":\"Ambas tasas cubren los mismos partidos terminados, combinando predicciones guardadas en directo con backtests walk-forward de antes de que empezara el registro esta temporada. Inglaterra, Alemania, Italia y Francia ponderan por igual goles y xG, y usan solo goles en los partidos sin alguno de los dos xG. España usa solo goles. Cada pronóstico usa resultados de jornadas UTC anteriores y da a los goles de la temporada pasada un peso de 0,4. El modelo elige el resultado más probable y, en caso de empate, sigue el orden victoria local, empate, victoria visitante. La tabla elige al equipo con más puntos por partido antes de esa jornada UTC en la misma temporada, usando 1,35 para equipos que aún no han jugado y eligiendo al local si hay empate. Los empates cuentan en el cálculo del acierto.\",\"Saved live\":\"Guardada en directo\",\"Backtest\":\"Backtest\",\"No saved predictions for finished matches\":\"No hay predicciones guardadas de partidos terminados\",\"Date (UTC+8)\":\"Fecha (UTC+8)\",\"Expected pts\":\"Pts esperados\",\"Actual pts\":\"Pts reales\",\"Difference\":\"Diferencia\",\"Source\":\"Fuente\",\"Total\":\"Total\",\"Too few matches to calculate\":\"Muy pocos partidos para calcular\",\"Remaining difficulty\":\"Dificultad restante\",\"Next five difficulty\":\"Dificultad próximos cinco\",\"Played difficulty\":\"Dificultad jugada\",\"Opponent rating\":\"Valoración del rival\",\"Strength rank\":\"Posición por nivel\",\"Remaining schedule difficulty\":\"Dificultad del calendario restante\",\"Using current ratings at the same venue, subtract expected points against the actual opponent from expected points against an average side. Positive means harder, in points per game. League only. European fixture congestion and injuries are excluded.\":\"Con las valoraciones actuales y en el mismo campo, se restan los puntos esperados contra el rival real de los puntos esperados contra un equipo medio. Positivo significa más difícil, en puntos por partido. Solo liga. No se incluyen la acumulación de partidos europeos ni las lesiones.\",\"Rating (PPG)\":\"Valoración (PPP)\",\"Left\":\"Quedan\",\"Difficulty (pts/game)\":\"Dificultad (pts/partido)\",\"Next five\":\"Próximos cinco\",\"Proj. points\":\"Puntos proyectados\",\"Sort\":\"Ordenar\",\"Rating\":\"Valoración\",\"Attack\":\"Ataque\",\"Defence\":\"Defensa\",\"No ratings yet\":\"Aún no hay valoraciones\",\"Preseason\":\"Pretemporada\",\"Strength trend\":\"Evolución del nivel\",\"League average\":\"Media de la liga\",\"Strength trend · league only\":\"Evolución del nivel · solo liga\",\"Compare\":\"Comparar\",\"None\":\"Ninguno\",\"Each point uses only matches played by that date. Displayed ratings share the current season’s points-per-game scale.\":\"Cada punto usa solo los partidos jugados hasta esa fecha. Las valoraciones mostradas usan la escala de puntos por partido de la temporada actual.\",\"Remaining fixtures · league only\":\"Partidos restantes · solo liga\",\"No data yet\":\"Aún no hay datos\",\"Difficulty\":\"Dificultad\",\"Win / draw / loss (%)\":\"Victoria / empate / derrota (%)\",\"No finished matches yet\":\"Aún no hay partidos terminados\",\"Team strength\":\"Nivel del equipo\",\"from goals and xG, half each\":\"a partir de goles y xG, mitad y mitad\",\"from goals scored and conceded\":\"a partir de goles marcados y encajados\",\", with last season\":\", con la temporada pasada\",\"Att\":\"Atq.\",\"Def\":\"Def.\",\"Proj.\":\"Proy.\",\"Prediction audit\":\"Auditoría de predicciones\",\"Open\":\"Abrir\",\"How accurate is it?\":\"¿Qué tan acertado es?\",\"Strength model picked the right result in \":\"El modelo de nivel acertó el resultado en \",\"Picking the team higher in the table: \":\"Eligiendo al equipo mejor clasificado: \",\"Using home/draw/away base rates: \":\"Usando las frecuencias local/empate/visitante: \",\"League Phase\":\"Fase de liga\",\"The bar under each match shows home win / draw / away win chances from team strength.\":\"La barra bajo cada partido muestra las probabilidades de victoria local / empate / victoria visitante según el nivel de los equipos.\",\"Preview\":\"Previa\",\"xG\":\"xG\",\"Roles\":\"Funciones\",\"Reports\":\"Crónicas\",\" (per 90)\":\" (por 90)\",\"Everything within his normal range (under 1 sd from his average).\":\"Todo dentro de su rango normal (a menos de 1 desviación de su media).\",\"Goal\":\"Gol\",\"Saved\":\"Parado\",\"Blocked\":\"Bloqueado\",\"Woodwork\":\"Palo\",\"Off target\":\"Fuera\",\" min\":\" min\",\"Stat\":\"Dato\",\"This game\":\"Este partido\",\"Season avg\":\"Media temporada\",\"Among his games\":\"Entre sus partidos\",\"Touches\":\"Toques\",\"Touches outside box\":\"Toques fuera del área\",\"Touches in box\":\"Toques en el área\",\"Share of team box touches\":\"Parte de los toques del equipo en el área\",\"Share of team xG\":\"Parte del xG del equipo\",\"Big chances missed\":\"Ocasiones claras falladas\",\"Team supply\":\"Lo que recibió del equipo\",\"Team touches in box\":\"Toques del equipo en el área\",\"Team entries into box\":\"Entradas del equipo en el área\",\"Team xG\":\"xG del equipo\",\"His shots\":\"Sus tiros\",\"xG: our location model\":\"xG: nuestro modelo por posición\",\"pen\":\"pen.\",\"By half\":\"Por partes\",\"1st half\":\"1.ª parte\",\"2nd half\":\"2.ª parte\",\"Minutes on\":\"Minutos en el campo\",\"Offside\":\"Fuera de juego\",\"Touches and passes only come as match totals; distance and sprints are not available. Stoppage time counts in its half.\":\"Los toques y pases solo vienen como totales del partido; no hay distancia ni sprints. El tiempo añadido cuenta en su parte.\",\"No minute-by-minute events yet for the half split.\":\"Aún no hay incidencias minuto a minuto para dividir por partes.\",\"Reports mentioning him\":\"Crónicas que le mencionan\",\"high\":\"alto\",\"low\":\"bajo\",\"normal\":\"normal\",\"Available after full time\":\"Disponible al final del partido\",\"Detailed player data for this match is still being filled, usually within 1-2 hours.\":\"Los datos detallados de jugadores de este partido aún se están completando, normalmente en 1-2 horas.\",\"No players to assess\":\"No hay jugadores que evaluar\",\"Compared with his other games this season (all competitions, 30+ min). Counts per 90; shares only from 60+ min games. High/low = over 1 sd from his average. Goalkeepers and players under 20 min are skipped.\":\"Comparado con sus otros partidos de esta temporada (todas las competiciones, 30+ min). Cifras por 90; las proporciones solo de partidos de 60+ min. Alto/bajo = a más de 1 desviación de su media. Se omiten porteros y jugadores con menos de 20 min.\",\"ESPN feeds only reach back about a week; reports for this match were not archived.\":\"Los datos de ESPN solo cubren una semana atrás; las crónicas de este partido no se archivaron.\",\"Too early; check back in the week before the match.\":\"Es pronto; vuelve la semana antes del partido.\",\"After the match\":\"Después del partido\",\"News unavailable, try later\":\"Noticias no disponibles, prueba más tarde\",\"No reports yet\":\"Aún no hay crónicas\",\"Before the match\":\"Antes del partido\",\"No previews found\":\"No se encontraron previas\",\"From ESPN, in English; headline and summary only, tap for the full article. Only articles tagged with both teams or this match.\":\"De ESPN, en inglés; solo titular y resumen, toca para leer el artículo completo. Solo artículos etiquetados con ambos equipos o con este partido.\",\"Pressing (PPDA)\":\"Presión (PPDA)\",\"Opponent passes per defensive action in their part of the pitch. Lower = harder press.\":\"Pases del rival por cada acción defensiva en su parte del campo. Más bajo = presión más intensa.\",\"Possession won high\":\"Recuperaciones altas\",\"Times possession was won in the final third.\":\"Veces que se recuperó el balón en el último tercio.\",\"Possession %\":\"% de posesión\",\"From the match stats.\":\"De las estadísticas del partido.\",\"Box entries\":\"Entradas al área\",\"Passes or carries into the opponent box.\":\"Pases o conducciones dentro del área rival.\",\"Team touches in the opponent box.\":\"Toques del equipo en el área rival.\",\"Shots in box\":\"Tiros en el área\",\"Shots taken inside the box.\":\"Tiros desde dentro del área.\",\"Team expected goals (ESPN).\":\"Goles esperados del equipo (ESPN).\",\"Opponent expected goals.\":\"Goles esperados del rival.\",\"Still being filled in; check back later\":\"Aún se está completando; vuelve más tarde\",\"Tactics over the season\":\"Táctica a lo largo de la temporada\",\"all comps\":\"todas las comp.\",\"5-game average\":\"Media de 5 partidos\",\"filled = league, hollow = Europe\":\"relleno = liga, hueco = Europa\",\"dashed = league avg \":\"discontinua = media de la liga \",\"season avg \":\"media de la temporada \",\" games\":\" partidos\",\"Before / after\":\"Antes / después\",\"Tap \\\"from here\\\" in the list below to compare before and after a match, e.g. a coaching or formation change.\":\"Toca \\\"desde aquí\\\" en la lista de abajo para comparar antes y después de un partido, por ejemplo tras un cambio de entrenador o de sistema.\",\"Before \":\"Antes \",\"after \":\"después \",\"Need at least 4 games on each side to judge.\":\"Hacen falta al menos 4 partidos a cada lado para valorarlo.\",\"Opponents, venue and game state also move these numbers; only changes beyond the noise band count.\":\"Los rivales, el campo y el marcador también mueven estas cifras; solo cuentan los cambios fuera de la banda de ruido.\",\"Clear\":\"Quitar\",\"Match by match\":\"Partido a partido\",\"Opp\":\"Rival\",\"EU\":\"EU\",\"from here\":\"desde aquí\",\"Tactical matchup\":\"Duelo táctico\",\"Tactical data for this match is still being filled in\":\"Los datos tácticos de este partido aún se están completando\",\"bold = this match, grey = season avg\":\"negrita = este partido, gris = media de la temporada\",\"Lower PPDA = harder press. Season averages exclude this match.\":\"PPDA más bajo = presión más intensa. Las medias de la temporada no incluyen este partido.\",\"Season trend\":\"Tendencia de la temporada\",\"Win / draw / loss\":\"Victoria / empate / derrota\",\"From team strength\":\"Según el nivel de los equipos\",\"win\":\"gana\",\"Draw\":\"Empate\",\"Based on both sides' attack and defence this season plus home advantage. Football is random: the likeliest result often doesn't happen.\":\"Basado en el ataque y la defensa de ambos equipos esta temporada más la ventaja de jugar en casa. El fútbol es aleatorio: el resultado más probable a menudo no ocurre.\",\"Head to head\":\"Cara a cara\",\"No meetings in the data we have\":\"No hay enfrentamientos en nuestros datos\",\"Style\":\"Estilo\",\"Tactics\":\"Táctica\",\"Goals per 90\":\"Goles por 90\",\"Assists per 90\":\"Asistencias por 90\",\"G+A per 90\":\"G+A por 90\",\"xG (expected goals)\":\"xG (goles esperados)\",\"xA (expected assists)\":\"xA (asistencias esperadas)\",\"xG per 90\":\"xG por 90\",\"xA per 90\":\"xA por 90\",\"Goals above xG\":\"Goles por encima del xG\",\"Goals below xG\":\"Goles por debajo del xG\",\"Min. minutes\":\"Minutos mín.\",\"xG/90\":\"xG/90\",\"xA/90\":\"xA/90\",\"G−xG\":\"G−xG\",\"No players match these filters in this period.\":\"Ningún jugador cumple estos filtros en este periodo.\",\"Well above what the chances were worth, beyond random swing: real skill or a hot streak. Gaps like this often shrink later.\":\"Muy por encima de lo que valían las ocasiones, más allá de la variación aleatoria: talento real o una racha. Diferencias así suelen reducirse después.\",\"A bit above the chances, but within normal swing.\":\"Algo por encima de las ocasiones, pero dentro de la variación normal.\",\"In line with the chances.\":\"Acorde con las ocasiones.\",\"A bit below the chances, still within normal swing.\":\"Algo por debajo de las ocasiones, aún dentro de la variación normal.\",\"Well below what the chances were worth, beyond random swing: good chances, not taken.\":\"Muy por debajo de lo que valían las ocasiones, más allá de la variación aleatoria: buenas ocasiones no aprovechadas.\",\"Finishing: goals vs xG\":\"Definición: goles vs xG\",\"xG includes penalties.\":\"El xG incluye penaltis.\",\"⚖ Add to compare\":\"⚖ Añadir a comparar\",\"System rating\":\"Valoración del sistema\",\"Similar players\":\"Jugadores similares\",\"came off the bench; H/A = home or away\":\"salió desde el banquillo; L/V = local o visitante\",\"Added ✓ Open another player and tap Compare\":\"Añadido ✓ Abre otro jugador y toca Comparar\",\"Not enough data to rate yet\":\"Aún no hay datos suficientes para valorarle\",\"forwards\":\"delanteros\",\"midfielders\":\"centrocampistas\",\"defenders\":\"defensas\",\"goalkeepers\":\"porteros\",\"Percentile radar\":\"Radar de percentiles\",\"Too few games\":\"Muy pocos partidos\",\"Hot\":\"En racha\",\"Normal\":\"Normal\",\"Below par\":\"Por debajo\",\"Slump\":\"Bache\",\"Elite\":\"Élite\",\"Very good\":\"Muy bueno\",\"Average\":\"Medio\",\"Below average\":\"Por debajo de la media\",\"Key player\":\"Jugador clave\",\"Good fit\":\"Encaja bien\",\"Loose fit\":\"Encaje flojo\",\"At his peak\":\"En su mejor momento\",\"Still rising\":\"Aún en progresión\",\"Past peak age, level holding\":\"Pasada su mejor edad, mantiene el nivel\",\"Past his peak, declining\":\"Pasada su mejor edad, en declive\",\"Below his best seasons\":\"Por debajo de sus mejores temporadas\",\"Past seasons loading\":\"Cargando temporadas anteriores\",\"No past top-5 league data\":\"Sin datos de temporadas anteriores en las 5 grandes ligas\",\"In great form\":\"En gran forma\",\"Form is normal\":\"Forma normal\",\"A temporary dip, should bounce back\":\"Un bajón pasajero, debería recuperarse\",\"More than a dip: possible decline\":\"Más que un bajón: posible declive\",\"Too few appearances to judge\":\"Muy pocos partidos para valorar\",\"Forward\":\"Delantero\",\"Midfielder\":\"Centrocampista\",\"Defender\":\"Defensa\",\"Goalkeeper\":\"Portero\",\"Shots held up but conversion fell. He still gets chances; this is usually temporary.\":\"Los tiros se mantienen pero la conversión bajó. Sigue teniendo ocasiones; suele ser pasajero.\",\"Fewer shots: fewer chances, which points to tactics or the team.\":\"Menos tiros: menos ocasiones, lo que apunta a la táctica o al equipo.\",\"Chance quality and finishing are fine; he is simply less involved (passes, chances created).\":\"La calidad de las ocasiones y la definición están bien; simplemente participa menos (pases, ocasiones creadas).\",\"This position depends a lot on the team; below is how his own numbers changed.\":\"Esta posición depende mucho del equipo; abajo se ve cómo cambiaron sus propias cifras.\",\"Rarely starts; mostly comes off the bench\":\"Rara vez es titular; suele salir desde el banquillo\",\"Starts almost every game, so with/without can't be compared\":\"Es titular casi siempre, así que no se puede comparar con/sin él\",\"Form\":\"Forma\",\"Level\":\"Nivel\",\"Team fit\":\"Encaje en el equipo\",\"Career\":\"Trayectoria\",\"Detailed stats (tackles, passes, xG) for this player are still loading; until then the rating leans on goals and shots.\":\"Las estadísticas detalladas (entradas, pases, xG) de este jugador aún se están cargando; mientras tanto la valoración se basa en goles y tiros.\",\"Recent changes\":\"Cambios recientes\",\"Vs players in his position\":\"Frente a jugadores de su posición\",\"Fit\":\"Encaje\",\"Recent\":\"Reciente\",\"Usual\":\"Habitual\",\"Position avg\":\"Media de la posición\",\"By season\":\"Por temporada\",\"Season\":\"Temporada\",\"Mins\":\"Min\",\"Save %\":\"% paradas\",\"Tkl+Int/90\":\"Ent+Int/90\",\"Acc. passes/90\":\"Pases precisos/90\",\"Past top-5 league seasons are loading in the background. 2024/25 only has goals and shots.\":\"Las temporadas anteriores en las 5 grandes ligas se cargan en segundo plano. 2024/25 solo tiene goles y tiros.\",\"Estimated from ESPN match data. “Position avg” is the average for players in the same position this season. Treat it as a guide.\":\"Estimado a partir de los datos de partidos de ESPN. \\\"Media de la posición\\\" es la media de los jugadores de la misma posición esta temporada. Tómalo como orientación.\",\"Compare players\":\"Comparar jugadores\",\"Tap “Add to compare” on a player page first\":\"Primero toca \\\"Añadir a comparar\\\" en la página de un jugador\",\"One of the players has no appearances in this period\":\"Uno de los jugadores no ha jugado en este periodo\",\"Goals / 90\":\"Goles / 90\",\"Assists / 90\":\"Asistencias / 90\",\"Shots / 90\":\"Tiros / 90\",\"Shot accuracy %\":\"% tiros a puerta\",\"Saves / 90\":\"Paradas / 90\",\"Conceded / 90\":\"Encajados / 90\",\"Only matches in the top 5 leagues and UEFA cups are counted.\":\"Solo cuentan los partidos de las 5 grandes ligas y las copas de la UEFA.\",\"Match ratings use this game only: goals, assists, xG/xA, chances created, dribbles, passing, tackles and interceptions, clearances and blocks, duels, saves, plus the result and clean sheets; cards and losses of possession cost points. 6.0 is a pass mark and starters average about 6.8. Under 10 minutes is not rated. Without detailed stats only goals, assists and shots count, so ratings sit closer together.\":\"La valoración del partido usa solo este partido: goles, asistencias, xG/xA, ocasiones creadas, regates, pases, entradas e intercepciones, despejes y bloqueos, duelos, paradas, además del resultado y la portería a cero; las tarjetas y las pérdidas de balón restan. 6,0 es el aprobado y los titulares rondan el 6,8 de media. Con menos de 10 minutos no se valora. Sin estadísticas detalladas solo cuentan goles, asistencias y tiros, así que las notas quedan más juntas.\",\"Player of the match\":\"Jugador del partido\",\"detailed stats\":\"estadísticas detalladas\",\"basic stats only\":\"solo estadísticas básicas\",\"Top five: \":\"Los cinco mejores: \",\"No shot-by-shot data for this match\":\"No hay datos tiro a tiro de este partido\",\"Cumulative xG\":\"xG acumulado\",\"The score matched the chances.\":\"El marcador reflejó las ocasiones.\",\"xG timeline\":\"Evolución del xG\",\"cumulative expected goals\":\"goles esperados acumulados\",\"goal\":\"gol\",\"If the same chances were replayed many times: \":\"Si las mismas ocasiones se repitieran muchas veces: \",\"draw\":\"empate\",\"Shot map\":\"Mapa de tiros\",\"Bigger circle = better chance; filled = goal.\":\"Círculo más grande = mejor ocasión; relleno = gol.\",\"Penalty\":\"Penalti\",\"Header\":\"Cabezazo\",\"Shot\":\"Tiro\",\" · set piece\":\" · balón parado\",\"Every shot\":\"Todos los tiros\",\"Type\":\"Tipo\",\"Result\":\"Resultado\",\"Each shot's xG comes from its location (distance, angle, header or not); penalties count 0.76. \":\"El xG de cada tiro sale de su posición (distancia, ángulo, de cabeza o no); los penaltis valen 0,76. \",\"ESPN has no match xG for this game yet, so these are our own estimates.\":\"ESPN aún no tiene el xG de este partido, así que son estimaciones propias.\",\"Match rating trend\":\"Evolución de la valoración\",\"Match ratings\":\"Valoraciones por partido\",\"avg \":\"media \",\"Best: \":\"Mejor: \",\"The dashed line is the average for this period.\":\"La línea discontinua es la media de este periodo.\",\"Could not load\":\"No se pudo cargar\",\"Same league\":\"Misma liga\",\"Other clubs\":\"Otros clubes\",\"Compare ›\":\"Comparar ›\",\"Biggest difference: \":\"Mayor diferencia: \",\" pct pts\":\" puntos pct.\",\"No comparable players in this group\":\"No hay jugadores comparables en este grupo\",\"Passes / game\":\"Pases / partido\",\"Pressing\":\"Presión\",\"Long-ball share\":\"Proporción de balones largos\",\"Crosses / game\":\"Centros / partido\",\"Shots / game\":\"Tiros / partido\",\"Shot quality (xG / shot)\":\"Calidad de tiro (xG / tiro)\",\"Shots inside the box\":\"Tiros dentro del área\",\"Average shot distance\":\"Distancia media de tiro\",\"Set-piece + penalty goals\":\"Goles a balón parado + penalti\",\"Shots conceded / game\":\"Tiros recibidos / partido\",\"Opponent xG / shot\":\"xG rival / tiro\",\"Possession side\":\"Equipo de posesión\",\"Cedes possession\":\"Cede la posesión\",\"Aggressive press\":\"Presión agresiva\",\"Sits deep\":\"Bloque bajo\",\"Direct, long balls\":\"Directo, balones largos\",\"Lots of crosses\":\"Muchos centros\",\"High-quality chances\":\"Ocasiones de calidad\",\"Shoots from range\":\"Tira desde lejos\",\"Set-piece reliant\":\"Depende del balón parado\",\"Limits opponent shots\":\"Concede pocos tiros\",\"Concedes big chances\":\"Concede ocasiones claras\",\"Team style\":\"Estilo del equipo\",\"league only\":\"solo liga\",\"Match stats are still being filled in; check back later\":\"Las estadísticas de los partidos aún se están completando; vuelve más tarde\",\"No league-phase fixtures yet\":\"Aún no hay partidos de la fase de liga\",\"Qualification odds\":\"Probabilidades de clasificación\",\"League phase finished\":\"Fase de liga terminada\",\"Top 8\":\"Top 8\",\"Play-off\":\"Play-off\",\"Out\":\"Fuera\",\"QF\":\"Cuartos\",\"SF\":\"Semis\",\"Win\":\"Campeón\",\"The remaining league-phase games are played out 10,000 times from team strength: the top 8 go straight to the round of 16, 9th–24th enter the knockout play-offs, the rest are out. Ties are split by goal difference, goals, away goals, wins and away wins.\":\"Los partidos restantes de la fase de liga se juegan 10.000 veces según el nivel de los equipos: los 8 primeros pasan directos a octavos, del 9.º al 24.º van al play-off de eliminatorias y el resto queda fuera. Los empates se deshacen por diferencia de goles, goles, goles fuera, victorias y victorias fuera.\",\"Knockouts follow the seeding (play-offs 9/10 v 23/24, 11/12 v 21/22…, then the top 8 meet the play-off winners); the bracket is simplified and draws within a seeding pair are random. Level aggregates go to extra time, then penalties at 50/50; the final is at a neutral venue.\":\"Las eliminatorias siguen los cabezas de serie (play-off 9/10 vs 23/24, 11/12 vs 21/22…, luego los 8 primeros contra los ganadores del play-off); el cuadro está simplificado y los sorteos dentro de cada pareja de cabezas de serie son aleatorios. Si la eliminatoria acaba igualada hay prórroga y luego penaltis al 50/50; la final es en campo neutral.\",\"The knockouts have started or been drawn, so only league-phase odds are shown.\":\"Las eliminatorias ya han empezado o se han sorteado, así que solo se muestran las probabilidades de la fase de liga.\",\"Prediction record\":\"Historial de predicciones\",\"All five\":\"Las cinco\",\"All (incl. backtest)\":\"Todas (incl. backtest)\",\"Saved before kickoff only\":\"Solo guardadas antes del inicio\",\"No finished matches match these filters yet\":\"Aún no hay partidos terminados con estos filtros\",\"Overall\":\"General\",\" matches\":\" partidos\",\"Hit rate\":\"Acierto\",\"Brier ↓\":\"Brier ↓\",\"Model · all\":\"Modelo · todos\",\"Model · games with odds\":\"Modelo · partidos con cuotas\",\"Closing odds\":\"Cuotas de cierre\",\"Cumulative Brier score\":\"Puntuación Brier acumulada\",\"lower is better\":\"más bajo es mejor\",\"Model (games with odds)\":\"Modelo (partidos con cuotas)\",\"Model (all)\":\"Modelo (todos)\",\"By week\":\"Por semana\",\"Week of\":\"Semana del\",\"Model hit\":\"Acierto modelo\",\"Odds hit\":\"Acierto cuotas\",\"Model Brier\":\"Brier modelo\",\"Odds Brier\":\"Brier cuotas\",\"The odds columns cover only games with odds, so they can cover fewer games.\":\"Las columnas de cuotas solo cubren partidos con cuotas, así que pueden ser menos partidos.\",\"Last 30 matches\":\"Últimos 30 partidos\",\"Odds W/D/L\":\"Cuotas G/E/P\",\" · backtest\":\" · backtest\",\"Bold is the probability given to what happened; ✓ means the model's favourite outcome came true.\":\"En negrita, la probabilidad que se dio a lo que pasó; ✓ significa que se cumplió el resultado favorito del modelo.\",\"Model probabilities: before recording began this season they come from walk-forward backtests using earlier matchdays only; after that, from forecasts saved before kickoff. Odds are the bookmaker (DraftKings) closing 1X2 prices via ESPN, with the margin removed. Brier = sum over the three outcomes of (probability − happened)², 0–2, lower is better.\":\"Probabilidades del modelo: antes de que empezara el registro esta temporada salen de backtests walk-forward que solo usan jornadas anteriores; después, de pronósticos guardados antes del inicio. Las cuotas son los precios de cierre 1X2 de la casa de apuestas (DraftKings) vía ESPN, sin el margen. Brier = suma en los tres resultados de (probabilidad − ocurrió)², de 0 a 2, más bajo es mejor.\",\" (the 16th-place playoff is not included)\":\" (no se incluye el play-off de permanencia del 16.º)\",\"the league conversion rate\":\"la tasa de conversión de la liga\",\"opponents' xG\":\"el xG de los rivales\",\"the league rate on shots on target faced\":\"la tasa de la liga en tiros a puerta recibidos\",\"goals + xG\":\"goles + xG\",\"goals only\":\"solo goles\",\" G−xG uses goals from those matches only. ⚑ = the gap is beyond normal random swing (about 2 standard deviations, judged once xG reaches 3); gaps without ⚑ can be luck alone.\":\" G−xG usa solo los goles de esos partidos. ⚑ = la diferencia supera la variación aleatoria normal (unas 2 desviaciones típicas, se valora cuando el xG llega a 3); las diferencias sin ⚑ pueden ser solo suerte.\",\" · Leg {0}\":\" · Partido {0}\",\"{0} fixtures left, 10,000 runs\":\"Quedan {0} partidos, 10.000 simulaciones\",\"Each remaining match is played out 10,000 times using its win/draw/loss chances; the table shows how often each team wins the title, finishes top 4 or is relegated. Ties are split by current goal difference. Relegation counts the bottom {0} direct places{1}. \\\"–\\\" means it never happened in 10,000 runs.\":\"Cada partido restante se juega 10.000 veces con sus probabilidades de victoria/empate/derrota; la tabla muestra con qué frecuencia cada equipo gana el título, acaba entre los 4 primeros o desciende. Los empates se deshacen por la diferencia de goles actual. El descenso cuenta los últimos {0} puestos de descenso directo{1}. \\\"–\\\" significa que no ocurrió nunca en 10.000 simulaciones.\",\"The {0} matches were replayed {1} times from the model's own chances (ratings refitted each time, exactly as for real), so all gaps there come from chance alone:\":\"Los {0} partidos se repitieron {1} veces con las propias probabilidades del modelo (recalculando las valoraciones cada vez, igual que en la realidad), así que todas las diferencias ahí vienen solo del azar:\",\"A typical gap stays within ±{0} points (90% of cases)\":\"Una diferencia típica se queda dentro de ±{0} puntos (90% de los casos)\",\"Teams with a gap of 5+ points: {0} per replay on average; this league has {1} now\":\"Equipos con una diferencia de 5+ puntos: {0} por simulación de media; esta liga tiene {1} ahora\",\"{0}{1}: chance alone gets this far in about {2} of replays\":\"{0}{1}: solo el azar llega hasta aquí en aproximadamente el {2} de las simulaciones\",\"Chance that at least one team reaches {0}: {1}\":\"Probabilidad de que al menos un equipo llegue a {0}: {1}\",\"Goals from {0}': {1}{2} pts\":\"Goles desde el {0}': {1}{2} pts\",\"Pen scored {0}\":\"Penalti marcado {0}\",\"Pen conceded {0}\":\"Penalti encajado {0}\",\"Opp. own goal {0}\":\"Gol en propia rival {0}\",\"On ratings, these {0} matches were worth <b>{1}</b> points; the team has <b>{2}</b> ({3}).\":\"Según las valoraciones, estos {0} partidos valían <b>{1}</b> puntos; el equipo tiene <b>{2}</b> ({3}).\",\" The first {0} had too little data to predict.\":\" Los primeros {0} tenían muy pocos datos para predecirlos.\",\"Predicting each match only from matches played <b>before</b> it: over {0} matches the pre-match expectation was <b>{1}</b>, actual <b>{2}</b> ({3}).{4}\":\"Prediciendo cada partido solo con los partidos jugados <b>antes</b>: en {0} partidos lo esperado antes del partido era <b>{1}</b>, lo real <b>{2}</b> ({3}).{4}\",\"Going only by the chances created and allowed in each match ({0}), the points due are <b>{1}</b>\":\"Mirando solo las ocasiones creadas y concedidas en cada partido ({0}), los puntos merecidos son <b>{1}</b>\",\", {0} above the rating: the team has played better than its rating says, so it may be underrated (this corrects as matches add up).\":\", {0} por encima de la valoración: el equipo ha jugado mejor de lo que dice su valoración, así que puede estar infravalorado (se corrige al sumar partidos).\",\", {0} below the rating: on chances the team has been worse than its rating.\":\", {0} por debajo de la valoración: por ocasiones el equipo ha sido peor que su valoración.\",\"About {0} of it comes from the model's caution: to predict more reliably it also weighs last season and pulls every team a little toward average.\":\"Unos {0} vienen de la prudencia del modelo: para predecir mejor también pondera la temporada pasada y acerca un poco a todos los equipos a la media.\",\"{0} matches within one goal: <b>W{1} D{2} L{3}</b>. These are closest to a coin flip and records in them tend to even out.\":\"{0} partidos decididos por un gol o menos: <b>G{1} E{2} P{3}</b>. Son lo más parecido a cara o cruz y los registros en ellos tienden a igualarse.\",\"Shooting: chances worth {0} xG, {1} scored ({2}). Keeper: shots on target faced worth {3} (xGOT), {4} conceded, so about <b>{5}</b> saved above average.\":\"Tiro: ocasiones por valor de {0} xG, {1} marcados ({2}). Portero: tiros a puerta recibidos por valor de {3} (xGOT), {4} encajados, así que unos <b>{5}</b> evitados por encima de la media.\",\"Finishing: <b>{0}</b> goals vs {1}; keeping: <b>{2}</b> goals saved vs {3}.\":\"Definición: <b>{0}</b> goles vs {1}; portería: <b>{2}</b> goles evitados vs {3}.\",\"The key: these ~{0} extra goals mostly landed in one-goal games, where a single goal is worth about 2 points, so a few goals bought many points.\":\"La clave: estos ~{0} goles extra cayeron sobre todo en partidos de un gol, donde un solo gol vale unos 2 puntos, así que pocos goles dieron muchos puntos.\",\"The key: the ~{0} goals missing mostly fell in one-goal games, where one goal is worth about 2 points.\":\"La clave: los ~{0} goles que faltan cayeron sobre todo en partidos de un gol, donde un gol vale unos 2 puntos.\",\"Set pieces: {0} set-play xG per game (league {1}), {2} against.\":\"Balón parado: {0} xG a balón parado por partido (liga {1}), {2} en contra.\",\"goals from {0}' on: {1}{2} pts\":\"goles desde el {0}': {1}{2} pts\",\"penalties {0} for / {1} against\":\"penaltis {0} a favor / {1} en contra\",\"opponents missed {0} pen(s)\":\"los rivales fallaron {0} penalti(s)\",\"red cards: opponents {0}, own {1}\":\"tarjetas rojas: rivales {0}, propias {1}\",\"opponents' own goals {0}\":\"goles en propia de los rivales {0}\",\"{0}{1} vs rating\":\"{0}{1} vs valoración\",\" (shots on target × league conversion {0})\":\" (tiros a puerta × conversión de la liga {0})\",\"Win %, xPts and +/- use only matches finished before that match (no later results); \\\"–\\\" means too little data then. \\\"saved\\\" is the prediction stored before kickoff (stored from now on). Chances are both sides' {0}{1}; the second figure is the points those chances were worth (the method sites like Understat use). Red tags went against the team.\":\"% victoria, xPts y +/- usan solo partidos terminados antes de ese partido (sin resultados posteriores); \\\"–\\\" significa que entonces había muy pocos datos. \\\"guardada\\\" es la predicción almacenada antes del inicio (se guarda a partir de ahora). Las ocasiones son el {0}{1} de ambos equipos; la segunda cifra son los puntos que valían esas ocasiones (el método que usan webs como Understat). Las etiquetas rojas fueron en contra del equipo.\",\"\\\"vs chances\\\" = points minus the points due on each match's xG / shots on target; higher means more from finishing and goalkeeping. PDO = conversion + save rate, league average 100; big deviations usually regress. \\\"{0}'+\\\" is points won (+) or lost (−) by goals from the {1}th minute on.\":\"\\\"vs ocasiones\\\" = puntos menos los puntos merecidos según el xG / tiros a puerta de cada partido; más alto significa más gracias a la definición y al portero. PDO = conversión + porcentaje de paradas, media de la liga 100; las desviaciones grandes suelen corregirse. \\\"{0}'+\\\" son los puntos ganados (+) o perdidos (−) por goles desde el minuto {1}.\",\"Small sample ({0} matches), for reference only\":\"Muestra pequeña ({0} partidos), solo como referencia\",\"Remaining fixtures: {0}\":\"Partidos restantes: {0}\",\" · {0} pts/game · #{1} hardest in league\":\" · {0} pts/partido · n.º {1} más difícil de la liga\",\"“Rating” is expected points per game against a league-average side (half home, half away). “Att” and “Def” are indexed to 100 = league average, higher is better, adjusted for opponents. “xPts” is the points the ratings say a team should have; a positive “+/-” means more points than the ratings expect; tap it to see which matches and what produced them. “Proj.” is current points plus the expected points from the remaining {0} fixtures.\":\"\\\"Valoración\\\" son los puntos esperados por partido contra un equipo medio de la liga (mitad en casa, mitad fuera). \\\"Atq.\\\" y \\\"Def.\\\" están indexados a 100 = media de la liga, más alto es mejor, ajustado por rivales. \\\"xPts\\\" son los puntos que las valoraciones dicen que debería tener un equipo; un \\\"+/-\\\" positivo significa más puntos de lo que esperan las valoraciones; tócalo para ver qué partidos y qué los produjo. \\\"Proy.\\\" son los puntos actuales más los puntos esperados de los {0} partidos restantes.\",\"Points check: projected league total {0} of at most {1} available (3 per decisive game, 2 per draw). Ratings are calibrated to this season's draw rate: {2} points per team per game on average.\":\"Comprobación de puntos: total proyectado de la liga {0} de un máximo de {1} posibles (3 por partido decidido, 2 por empate). Las valoraciones se calibran con el porcentaje de empates de esta temporada: {2} puntos por equipo y partido de media.\",\"Ratings built only from earlier matches were used to predict each round, {0} matches in total:\":\"Para predecir cada jornada se usaron valoraciones construidas solo con partidos anteriores, {0} partidos en total:\",\"Football is noisy, so around 50% is normal. Log loss (lower is better): model {0}, table {1}, base rates {2}.\":\"El fútbol tiene mucho ruido, así que en torno al 50% es normal. Log loss (más bajo es mejor): modelo {0}, tabla {1}, frecuencias base {2}.\",\" Both also weigh last season's {0} matches (weight {1}).\":\" Ambos también ponderan los {0} partidos de la temporada pasada (peso {1}).\",\"Also tried goals and xG half each: log loss {0} vs goals only {1}. In use: {2} (the more accurate one).{3}\":\"También se probó goles y xG mitad y mitad: log loss {0} vs solo goles {1}. En uso: {2} (el más preciso).{3}\",\"Touches outside the box {0}{1} vs usual {2}; in the box {3} vs {4}. He played further from goal and got less in the box.\":\"Toques fuera del área {0}{1} vs lo habitual {2}; en el área {3} vs {4}. Jugó más lejos de la portería y recibió menos en el área.\",\"Outside-box touches {0}{1} vs usual {2}, but box touches {3} vs {4} held up.\":\"Toques fuera del área {0}{1} vs lo habitual {2}, pero los toques en el área {3} vs {4} se mantuvieron.\",\"Team box touches {0} vs usual {1}; his {2} vs {3}. The supply dried up.\":\"Toques del equipo en el área {0} vs lo habitual {1}; los suyos {2} vs {3}. No le llegó el balón.\",\"Team reached the box as usual, but his box touches were {0} vs {1}.\":\"El equipo llegó al área como siempre, pero sus toques en el área fueron {0} vs {1}.\",\"xG {0} vs usual {1} per 90. He was well served.\":\"xG {0} vs lo habitual {1} por 90. Estuvo bien abastecido.\",\", {0} big chances missed\":\", {0} ocasiones claras falladas\",\"xG {0}, scored {1}{2}.\":\"xG {0}, marcó {1}{2}.\",\"Scored {0} from {1} xG.\":\"Marcó {0} con {1} de xG.\",\"Touches {0} vs {1}; xG {2} vs {3}.\":\"Toques {0} vs {1}; xG {2} vs {3}.\",\"Only {0} games with detailed data this season (need 5).\":\"Solo {0} partidos con datos detallados esta temporada (hacen falta 5).\",\"From {0} vs {1}:\":\"Desde {0} vs {1}:\",\"Change {0}{1} exceeds normal noise (±{2}).\":\"El cambio {0}{1} supera el ruido normal (±{2}).\",\"Change {0}{1} is within normal noise (±{2}).\":\"El cambio {0}{1} está dentro del ruido normal (±{2}).\",\"xG adds up the scoring chance of every shot (position, angle, type; penalties included); xA credits a teammate's shot xG to the passer. Only matches with detailed stats count.{0}\":\"El xG suma la probabilidad de gol de cada tiro (posición, ángulo, tipo; penaltis incluidos); el xA atribuye el xG del tiro de un compañero al pasador. Solo cuentan los partidos con estadísticas detalladas.{0}\",\"No player reached {0} minutes in this period. Lower the minimum or widen the dates.\":\"Ningún jugador llegó a {0} minutos en este periodo. Baja el mínimo o amplía las fechas.\",\"Players with at least {0} minutes.\":\"Jugadores con al menos {0} minutos.\",\"Too few chances so far (under 3 {0}); any gap is mostly luck.\":\"Muy pocas ocasiones hasta ahora (menos de 3 de {0}); cualquier diferencia es sobre todo suerte.\",\"Normal swing about ±{0}.\":\"Variación normal de unos ±{0}.\",\"xG per shot {0} (chance quality), {1}% on target, {2} shots.\":\"xG por tiro {0} (calidad de ocasión), {1}% a puerta, {2} tiros.\",\"Only matches with detailed stats ({0}/{1} min).\":\"Solo partidos con estadísticas detalladas ({0}/{1} min).\",\"⚖ Compare with {0}\":\"⚖ Comparar con {0}\",\"Percentile vs {0}\":\"Percentil vs {0}\",\"Share of the {0} {1} with 450+ minutes this season that he beats (per 90, incl. UEFA games). 50 is the median; 80+ is the top 20%.\":\"Parte de los {0} {1} con 450+ minutos esta temporada a los que supera (por 90, incl. partidos UEFA). 50 es la mediana; 80+ es el 20% mejor.\",\"Chance quality held up (xG at {0} of usual), but he scored {1} fewer than the {2} expected in the last {3}. He still gets chances; finishing slumps like this usually correct themselves.\":\"La calidad de sus ocasiones se mantuvo (xG al {0} de lo habitual), pero marcó {1} menos de los {2} esperados en los últimos {3}. Sigue teniendo ocasiones; las malas rachas de definición así suelen corregirse solas.\",\"His chance quality fell (xG at {0} of usual): more about tactics and service than his own finishing.\":\"La calidad de sus ocasiones bajó (xG al {0} de lo habitual): tiene más que ver con la táctica y el servicio que con su propia definición.\",\"{0} per 90: {1} vs {2} usually ({3}{4})\":\"{0} por 90: {1} vs {2} lo habitual ({3}{4})\",\"{0} of the last {1} games were off the bench.\":\"{0} de los últimos {1} partidos salió desde el banquillo.\",\"The team averages {0} pts in the last 5 vs {1} for the season: the whole team has dipped.\":\"El equipo promedia {0} pts en los últimos 5 vs {1} en la temporada: ha bajado todo el equipo.\",\"{0} {1} (position avg {2})\":\"{0} {1} (media de la posición {2})\",\"{0} {1} per 90, {2}× the position average\":\"{0} {1} por 90, {2}× la media de la posición\",\"Played {0} of the team's minutes\":\"Jugó el {0} de los minutos del equipo\",\"Involved in {0} of team goals while playing\":\"Participó en el {0} de los goles del equipo mientras jugaba\",\"With him starting: {0} pts and {1} conceded per game; without: {2} pts, {3} conceded ({4} games)\":\"Con él de titular: {0} pts y {1} encajados por partido; sin él: {2} pts, {3} encajados ({4} partidos)\",\"Age {0}; {1}s usually peak at {2}–{3}. \":\"Edad {0}; en su posición se suele rendir al máximo entre los {2} y los {3} años. \",\" ({0} done)\":\" ({0} hechas)\",\"Last {0} vs usual (per 90)\":\"Últimos {0} vs lo habitual (por 90)\",\"The score went against the chances: the likeliest result on chance quality was {0}.\":\"El marcador fue en contra de las ocasiones: el resultado más probable según la calidad de las ocasiones era {0}.\",\"Shots are then scaled so each side adds up to ESPN's match xG ({0} / {1}).\":\"Después los tiros se escalan para que cada equipo sume el xG del partido de ESPN ({0} / {1}).\",\"last {0} \":\"últimos {0} \",\"Needs {0}+ minutes this season\":\"Necesita {0}+ minutos esta temporada\",\"Among the {0} {1} with 450+ minutes this season, the five whose radar percentiles are closest. Similarity = 100 minus the root-mean-square gap in percentiles; 100 means identical on every metric. Style and output only; age, fee and opposition are not considered.\":\"Entre los {0} {1} con 450+ minutos esta temporada, los cinco cuyos percentiles de radar están más cerca. Similitud = 100 menos la diferencia cuadrática media de percentiles; 100 significa idénticos en todas las métricas. Solo estilo y producción; no se tienen en cuenta la edad, el precio ni los rivales.\",\"Longer bars rank higher in the league (for pressing, shot distance, shots conceded and opponent xG per shot, lower ranks higher). Pressing = opponent passes ÷ our tackles, interceptions and fouls, a whole-pitch PPDA; lower means a more aggressive press. Set pieces cover attacks after corners, free kicks and throw-ins; of {0} goals, {1} came from set pieces and {2} from penalties.\":\"Las barras más largas están más arriba en la liga (en presión, distancia de tiro, tiros recibidos y xG rival por tiro, más bajo está más arriba). Presión = pases del rival ÷ nuestras entradas, intercepciones y faltas, un PPDA de todo el campo; más bajo significa presión más agresiva. El balón parado incluye ataques tras córners, tiros libres y saques de banda; de {0} goles, {1} fueron a balón parado y {2} de penalti.\",\" (of {0}; the rest are being filled in)\":\" (de {0}; el resto se está completando)\",\"Based on {0} league matches with stats{1}; shot quality uses the {2} matches with xG.\":\"Basado en {0} partidos de liga con estadísticas{1}; la calidad de tiro usa los {2} partidos con xG.\",\"Strength uses UEFA games only: {0} matches across the three competitions (last season weighted 0.4), goals and xG half each, no domestic results, so sides with few European games are pulled toward average.\":\"El nivel usa solo partidos UEFA: {0} partidos en las tres competiciones (temporada pasada con peso 0,4), goles y xG mitad y mitad, sin resultados nacionales, así que los equipos con pocos partidos europeos se acercan a la media.\",\"On the same games the model's Brier score is lower (better) than closing odds by {0}.\":\"En los mismos partidos la puntuación Brier del modelo es más baja (mejor) que la de las cuotas de cierre por {0}.\",\"On the same games closing odds beat the model by {0} Brier. That is normal: closing lines price in line-ups, injuries and a lot of money.\":\"En los mismos partidos las cuotas de cierre superan al modelo por {0} de Brier. Es normal: las cuotas de cierre ya incluyen alineaciones, lesiones y mucho dinero.\",\"Odds are still being filled in: {0} / {1} league matches done.\":\"Las cuotas aún se están completando: {0} / {1} partidos de liga hechos.\",\"Shots on target\":\"Tiros a puerta\",\"Expected goals (xG)\":\"Goles esperados (xG)\",\"Expected assists (xA)\":\"Asistencias esperadas (xA)\",\"Chances created\":\"Ocasiones creadas\",\"Final-third passes\":\"Pases en el último tercio\",\"Progressive carries\":\"Conducciones progresivas\",\"Dribbles won\":\"Regates\",\"Tackles + interceptions\":\"Entradas + intercepciones\",\"Ball recoveries\":\"Recuperaciones\",\"Blocks\":\"Bloqueos\",\"Duels won\":\"Duelos ganados\",\"Aerials won\":\"Duelos aéreos ganados\",\"Goals prevented\":\"Goles evitados\",\"Goals conceded (fewer is better)\":\"Goles encajados (menos es mejor)\",\"Shot conversion\":\"Conversión de tiro\",\"Goals conceded\":\"Goles encajados\",\"Team points / game\":\"Puntos del equipo / partido\",\"Pulled out of the box\":\"Alejado del área\",\"Dropped deeper, box touches held up\":\"Bajó a recibir, mantuvo toques en el área\",\"Team rarely reached the box\":\"El equipo apenas llegó al área\",\"Team reached the box but not him\":\"El equipo llegó al área, él no\",\"More chances than usual\":\"Más ocasiones de lo habitual\",\"Got the chances, didn't finish\":\"Tuvo ocasiones, no las metió\",\"Finished above expectation\":\"Definió por encima de lo esperado\",\"Quiet game\":\"Partido discreto\",\"About his usual\":\"Como de costumbre\",\"Too few games to compare\":\"Muy pocos partidos para comparar\",\"Recap\":\"Crónica\",\"Video\":\"Vídeo\",\"News\":\"Noticia\",\"Story\":\"Reportaje\",\"W\":\"G\",\"D\":\"E\",\"L\":\"P\",\"P\":\"PJ\",\"Y\":\"A\",\"Y/R\":\"A/R\",\"H/A\":\"L/V\",\"H\":\"L\",\"R16\":\"Octavos\",\"{0} win\":\"victoria del {0}\",\"a draw\":\"un empate\",\"W-D-L\":\"G-E-P\",\"≈ ESPN gave no xG for this match; these are our own estimates from shot positions and commentary.\":\"≈ ESPN no dio xG para este partido; son estimaciones propias a partir de la posición de los tiros y la narración.\",\"≈ ESPN gave no xG for {0} of these matches; our own estimates from shot positions and commentary are used instead.\":\"≈ ESPN no dio xG en {0} de estos partidos; se usan estimaciones propias a partir de la posición de los tiros y la narración.\",\"estimated\":\"estimado\",\"Each shot's xG comes from its position and type (distance, angle, header, through ball, cross, fast break, free kick); penalties count 0.79. \":\"El xG de cada tiro sale de su posición y tipo (distancia, ángulo, cabeza, pase al hueco, centro, contraataque, tiro libre); los penaltis cuentan 0,79. \",\"≈ includes our own xG/xA estimates: ESPN gave none for some matches.\":\"≈ incluye estimaciones propias de xG/xA: ESPN no las dio en algunos partidos.\",\"Verdicts\":\"Conclusiones\",\"💡 Who will win?\":\"💡 ¿Quién ganará?\",\"The answer first, then why\":\"Primero la respuesta, luego el porqué\",\"Verdict\":\"Conclusión\",\"In short\":\"En pocas palabras\",\"{0} goals, including the winner\":\"{0} goles, incluido el de la victoria\",\"{0} goals\":\"{0} goles\",\"Scored the winner\":\"Marcó el gol de la victoria\",\"Scored once\":\"Marcó un gol\",\"{0} assists\":\"{0} asistencias\",\"1 assist\":\"1 asistencia\",\"{0} saves\":\"{0} paradas\",\", about {0} goals better than an average keeper\":\", unos {0} goles mejor que un portero medio\",\"Kept a clean sheet\":\"Portería a cero\",\"Set up {0} shots for team-mates\":\"Generó {0} tiros para sus compañeros\",\"Set up a shot for a team-mate\":\"Generó un tiro para un compañero\",\", {0} of them big chances\":\", {0} de ellos ocasiones claras\",\"{0} of {1} dribbles completed\":\"{0} de {1} regates completados\",\"Defensive work: \":\"Trabajo defensivo: \",\"tackles\":\"entradas\",\"interceptions\":\"intercepciones\",\"clearances\":\"despejes\",\"blocks\":\"bloqueos\",\"Won {0} of {1} duels\":\"Ganó {0} de {1} duelos\",\"Shots: {0}, on target: {1}\":\"Tiros: {0}, a puerta: {1}\",\"Only {0} of {1} passes found a team-mate\":\"Solo {0} de {1} pases llegaron a un compañero\",\"{0} of {1} passes completed\":\"{0} de {1} pases completados\",\"Sent off, leaving his side a man down\":\"Expulsado, dejó a su equipo con uno menos\",\"{0} own goals\":\"{0} goles en propia puerta\",\"Scored an own goal\":\"Marcó en propia puerta\",\"Missed a penalty\":\"Falló un penalti\",\"Conceded {0}, about {1} more than an average keeper would from those shots\":\"Encajó {0}, unos {1} más de los que encajaría un portero medio con esos tiros\",\"Had chances worth {0} goals, scored {1}\":\"Tuvo ocasiones por valor de {0} goles y marcó {1}\",\"Had chances worth {0} goals and scored none\":\"Tuvo ocasiones por valor de {0} goles y no marcó\",\"Missed a big chance\":\"Falló una ocasión clara\",\"Lost the ball {0} times\":\"Perdió el balón {0} veces\",\"Lost all {0} duels\":\"Perdió los {0} duelos\",\"Won only {0} of {1} duels\":\"Ganó solo {0} de {1} duelos\",\"Only {0} touches in {1} minutes\":\"Solo {0} toques en {1} minutos\",\"{0} won on penalties\":\"{0} ganó en los penaltis\",\"{0} beat {1}\":\"{0} ganó a {1}\",\"A draw\":\"Empate\",\"A draw, but {0} should have won it\":\"Empate, pero {0} mereció ganar\",\"A draw, and a fair one\":\"Empate, y justo\",\"{0} fully deserved the win\":\"{0} mereció claramente la victoria\",\"{0} deserved it, but it was close\":\"{0} lo mereció, pero fue ajustado\",\"An even game that {0} edged\":\"Partido igualado que se llevó {0}\",\"{0} were a little lucky: {1} had the better chances\":\"{0} tuvo algo de suerte: {1} tuvo mejores ocasiones\",\"On shot quality {0} were worth about {1} goals and {2} about {3}; it finished {4}\":\"Por calidad de tiros, a {0} le correspondían unos {1} goles y a {2} unos {3}; acabó {4}\",\"every shot\":\"todos los tiros\",\"Replay the same chances 100 times: {0} win {1}, {2} are drawn, {3} win {4}\":\"Si se repiten 100 veces las mismas ocasiones: {0} gana {1}, {2} empates, {3} gana {4}\",\"{0} had a man sent off ({1})\":\"{0} sufrió una expulsión ({1})\",\"Player data for this match has not arrived yet; check back soon\":\"Aún no han llegado los datos de los jugadores; vuelve más tarde\",\"The match\":\"El partido\",\"Who shone, who struggled\":\"Quién brilló y quién sufrió\",\"MVP · best on the pitch\":\"MVP · mejor del partido\",\"MVP · best of the winners\":\"MVP · mejor del ganador\",\"SVP · best of the other side\":\"SVP · mejor del otro equipo\",\"SVP · best of the losers\":\"SVP · mejor del perdedor\",\"Weakest link\":\"Eslabón débil\",\"Nobody clearly let the side down.\":\"Nadie perjudicó claramente a su equipo.\",\"Nobody stood out: the defeat was more of a team problem.\":\"Nadie destacó para mal: la derrota fue más bien cosa del equipo.\",\"MVP is the highest-rated player on the winning side, SVP the highest-rated on the losing side; after a draw, the best on the pitch and the best of the other team. The weakest link comes only from a side that did not win and is judged on his own mistakes: red cards, own goals, missed penalties, wasted chances, lost balls, duels and passes. Goals conceded and the defeat itself are not held against him. The data cannot see positioning, so treat it as a guide, not a final word.\":\"El MVP es el jugador mejor valorado del equipo ganador y el SVP el mejor valorado del perdedor; en caso de empate, el mejor del partido y el mejor del otro equipo. El eslabón débil sale solo de un equipo que no ganó y se juzga por sus propios errores: rojas, goles en propia puerta, penaltis fallados, ocasiones perdidas, balones perdidos, duelos y pases. Los goles encajados y la derrota no cuentan en su contra. Los datos no ven la colocación, así que tómalo como orientación, no como sentencia.\",\"Dig deeper\":\"Más detalles\",\"Role vs usual\":\"Rol frente a lo habitual\",\"Tactics and stats\":\"Táctica y estadísticas\",\"All ratings\":\"Todas las notas\",\"{0} are champions\":\"{0} es campeón\",\"{0} are clear favourites\":\"{0} es el gran favorito\",\"Wide open: {0} and {1} lead the pack\":\"Muy abierto: {0} y {1} van por delante\",\"{0} are favourites, but it is wide open\":\"{0} es favorito, pero está muy abierto\",\"{0} have all but won it\":\"{0} casi lo tiene ganado\",\"Too close to call between {0} and {1}\":\"Muy igualado entre {0} y {1}\",\"{0} lead the race, but it is not settled\":\"{0} va por delante, pero no está decidido\",\"about average\":\"en la media\",\"{0}% better than average\":\"{0}% mejor que la media\",\"{0}% worse than average\":\"{0}% peor que la media\",\"On {0} points, {1} clear of {2}\":\"Con {0} puntos, {1} más que {2}\",\"On {0} points, level with {1}\":\"Con {0} puntos, empatado con {1}\",\"On {0} points, {1} behind {2}, but stronger from here\":\"Con {0} puntos, a {1} de {2}, pero más fuerte de aquí al final\",\"table\":\"clasificación\",\"Rated #{0} in the league: attack {1}, defence {2}\":\"N.º {0} de la liga en nivel: ataque {1}, defensa {2}\",\"ratings\":\"niveles\",\"Over 10,000 simulations of the {0} games left they average {1} points; {2} average {3}\":\"En 10.000 simulaciones de los {0} partidos restantes promedia {1} puntos; {2} promedia {3}\",\"Risk: they have about {0} more points than their play deserved, and that luck may fade\":\"Riesgo: tiene unos {0} puntos más de lo que mereció su juego, y esa suerte puede acabarse\",\"why\":\"por qué\",\"Upside: they have about {0} fewer points than their play deserved\":\"A favor: tiene unos {0} puntos menos de lo que mereció su juego\",\"Risk: a harder run-in than average\":\"Riesgo: calendario final más difícil que la media\",\"In their favour: an easier run-in than average\":\"A favor: calendario final más fácil que la media\",\"In Europe: attack {0}, defence {1}\":\"En Europa: ataque {0}, defensa {1}\",\"{0} points from {1} league-phase games, placed #{2}\":\"{0} puntos en {1} partidos de la fase liga, puesto {2}\",\"; {0} to go straight to the last 16\":\"; {0} de pasar directo a octavos\",\"They reach the final in {0} of 10,000 simulations\":\"Llega a la final en el {0} de 10.000 simulaciones\",\"bracket\":\"cuadro\",\"round by round\":\"ronda a ronda\",\"Note: knockouts are short and upsets are common; strength here uses European games only, not domestic form\":\"Nota: las eliminatorias son cortas y hay muchas sorpresas; el nivel usa solo partidos europeos, no la liga nacional\",\"Too early to call a winner\":\"Demasiado pronto para decir quién ganará\",\"Who will win it\":\"Quién ganará el título\",\"Too early to call\":\"Demasiado pronto\",\"{0} should win\":\"{0} debería ganar\",\"{0} are favourites\":\"{0} es favorito\",\"{0} have a slight edge\":\"{0} tiene una ligera ventaja\",\"Too close to call\":\"Demasiado igualado\",\"Track record: of {0} past forecasts this confident, {1}% came true\":\"Historial: de {0} pronósticos con esta confianza, acertó el {1}%\",\"record\":\"historial\",\"Form and head to head\":\"Forma y enfrentamientos\",\"Team ratings\":\"Nivel de los equipos\",\"Not enough data to call this one\":\"Faltan datos para pronosticar este partido\",\"Who will win\":\"Quién ganará\",\"Strength: {0} are rated #{1} in the league, {2} #{3}\":\"Nivel: {0} es n.º {1} de la liga, {2} n.º {3}\",\"{0}'s attack is {1}; {2}'s defence is {3}\":\"Ataque de {0}: {1}; defensa de {2}: {3}\",\"Home edge: home sides in this league average {0} more goals than visitors\":\"Ventaja local: en esta liga el equipo de casa marca de media {0} goles más que el visitante\",\"{0} in Europe: attack {1}, defence {2}\":\"{0} en Europa: ataque {1}, defensa {2}\",\"Form: {0} took {1} points from their last {2}, {3} took {4} from {5} (for reference; not fed into the odds directly)\":\"Forma: {0} sumó {1} puntos en sus últimos {2}, {3} sumó {4} en {5} (orientativo; no entra directamente en las probabilidades)\",\"Injuries, suspensions, rotation and weather are not included.\":\"No incluye lesiones, sanciones, rotaciones ni el tiempo.\",\"tap for the reasons\":\"toca para ver las razones\",\"Recent matches\":\"Partidos recientes\",\"Showing the latest 30.\":\"Se muestran los últimos 30.\",\"Showing the latest 20; pick a competition above for more.\":\"Se muestran los últimos 20; elige arriba una competición para ver más.\",\"No matches in the last 7 days\":\"Sin partidos en los últimos 7 días\",\"Who will win next\":\"Quién ganará los próximos\",\"No matches to call in the next 10 days\":\"Sin partidos que pronosticar en los próximos 10 días\",\"Working it out…\":\"Calculando…\",\"Weakest\":\"Más flojo\",\"Flattered by the table: {0}, about {1} points above their play\":\"La tabla lo favorece: {0}, unos {1} puntos por encima de su juego\",\"Better than the table says: {0}, about {1} points below their play\":\"Mejor de lo que dice la tabla: {0}, unos {1} puntos por debajo de su juego\",\"Hardest run-in: {0}; easiest: {1}\":\"Calendario más difícil: {0}; más fácil: {1}\",\"Most likely to go down: \":\"Con más riesgo de descenso: \",\"{0} are top of the table and the strongest side\":\"{0} es líder y también el equipo más fuerte\",\"{0} are top, but {1} are the strongest side\":\"{0} es líder, pero {1} es el equipo más fuerte\",\"State of the league\":\"Cómo está la liga\",\"Too few league matches for a verdict yet\":\"Aún hay pocos partidos de liga para una conclusión\",\"{0}: season over\":\"{0}: temporada terminada\",\"{0}: in the title race\":\"{0}: en la lucha por el título\",\"{0}: on course for the top four\":\"{0}: camino del top 4\",\"{0}: an outside shot at the top four\":\"{0}: con alguna opción de top 4\",\"{0}: in serious relegation trouble\":\"{0}: en serio peligro de descenso\",\"{0}: not safe from relegation yet\":\"{0}: aún no está a salvo del descenso\",\"{0}: mid-table and fairly safe\":\"{0}: mitad de tabla y bastante tranquilo\",\"Title {0}, top four {1}, relegation {2}; projected {3} points\":\"Título {0}, top 4 {1}, descenso {2}; previsión de {3} puntos\",\"Rated #{0} of {1}: attack {2}, defence {3}\":\"N.º {0} de {1} en nivel: ataque {2}, defensa {3}\",\"trend\":\"tendencia\",\"Flattered: about {0} points more than their play deserved\":\"Favorecido: unos {0} puntos más de lo que mereció su juego\",\"Unlucky: about {0} points fewer than their play deserved\":\"Con mala suerte: unos {0} puntos menos de lo que mereció su juego\",\"Points match performances: no obvious luck either way\":\"Los puntos reflejan su juego: sin suerte evidente a favor ni en contra\",\"Improving: {0} points from the last 5 league games, usually about {1}\":\"Mejorando: {0} puntos en los últimos 5 partidos de liga, lo habitual es {1}\",\"Slipping: {0} points from the last 5 league games, usually about {1}\":\"A la baja: {0} puntos en los últimos 5 partidos de liga, lo habitual es {1}\",\"Steady: {0} points from the last 5 league games, about as usual\":\"Estable: {0} puntos en los últimos 5 partidos de liga, más o menos lo habitual\",\"The next 5 league games are tough (#{0} hardest)\":\"Los próximos 5 partidos de liga son difíciles (n.º {0} en dificultad)\",\"The next 5 league games are kind\":\"Los próximos 5 partidos de liga son asequibles\",\"The next 5 league games are about average\":\"Los próximos 5 partidos de liga tienen dificultad media\",\"fixtures\":\"calendario\",\"Style: \":\"Estilo: \",\"style\":\"estilo\",\"How are they doing?\":\"¿Cómo les va?\",\"Next league game\":\"Próximo partido de liga\",\"They do not press much\":\"Presionan poco\",\"They press hard\":\"Presionan mucho\",\"They often win the ball high up\":\"Recuperan a menudo el balón arriba\",\"They rarely win the ball high up\":\"Rara vez recuperan el balón arriba\",\"They keep the ball\":\"Tienen mucho el balón\",\"They see little of the ball\":\"Tienen poco el balón\",\"They get into the box a lot\":\"Pisan mucho el área rival\",\"They struggle to reach the box\":\"Les cuesta llegar al área rival\",\"They create a lot\":\"Crean mucho\",\"They create little\":\"Crean poco\",\"They give up chances\":\"Conceden ocasiones\",\"They give little away\":\"Conceden poco\",\" ({0} a game, league average {1})\":\" ({0} por partido, media de la liga {1})\",\"Changed in the last 5: {0} went from {1} to {2}\":\"Cambio en los últimos 5: {0} pasó de {1} a {2}\",\"Close to the league average across the board\":\"Cerca de la media de la liga en todo\",\"Possession {0}% to {1}%, touches in the opposition box {2} to {3}\":\"Posesión {0}% a {1}%, toques en el área rival {2} a {3}\",\"{0} did more of the attacking, but {1} had the better chances\":\"{0} apretó más, pero {1} tuvo mejores ocasiones\",\"Both sides were about equally dangerous\":\"Peligro parecido por ambos lados\",\"{0} had more of the ball, but {1} were more dangerous\":\"{0} tuvo más el balón, pero {1} fue más peligroso\",\"{0} were on top\":\"{0} dominó\",\"Chance quality (xG) {0} to {1}\":\"Calidad de ocasiones (xG): {0} a {1}\",\"Nobody played noticeably out of character\":\"Nadie jugó de forma claramente distinta a lo habitual\",\"{0} players were unlike their usual selves\":\"{0} jugadores no fueron los de siempre\",\"Right about {0} times in 10\":\"Acierta unas {0} de cada 10 veces\",\"A blind guess at win, draw or loss gets just over 3\":\"Adivinar al azar entre victoria, empate y derrota acierta algo más de 3\",\"On the same games the bookmakers got {0}%, we got {1}%\":\"En los mismos partidos, las casas de apuestas acertaron el {0}% y nosotros el {1}%\",\"So read the odds as odds: 60% still means wrong about 4 times in 10\":\"Así que son probabilidades: un 60% sigue fallando unas 4 de cada 10 veces\",\"How far to trust it\":\"Cuánto fiarse\",\"Provisional\":\"Provisional\",\"Detailed data is still coming in, usually within 1-2 hours; the MVP and SVP above may change too.\":\"Los datos detallados aún están llegando, normalmente en 1 o 2 horas; el MVP y el SVP de arriba también pueden cambiar.\",\"Provisional: may change once the detailed data arrives\":\"Provisional: puede cambiar cuando lleguen los datos detallados\",\"Hat-trick\":\"Hat-trick\",\"Brace\":\"Doblete\",\"Match-winner\":\"Gol de la victoria\",\"Last-gasp winner\":\"Gol agónico\",\"Late equaliser\":\"Empate agónico\",\"Assist king\":\"Rey de las asistencias\",\"Super sub\":\"Revulsivo\",\"Shot-stopper\":\"Porterazo\",\"Playmaker\":\"Creador de juego\",\"Dribble king\":\"Rey del regate\",\"Rock at the back\":\"Muro defensivo\",\"Ball-winner\":\"Recuperador\",\"Pass master\":\"Maestro del pase\",\"Duel winner\":\"Rey de los duelos\",\"Sent off\":\"Expulsado\",\"Missed penalty\":\"Penalti fallado\",\"Shaky keeper\":\"Portero inseguro\",\"Wasteful\":\"Perdonó\",\"Anonymous\":\"Desaparecido\",\"Careless on the ball\":\"Pierde balones\",\"Loose passing\":\"Impreciso\",\"Outmuscled\":\"Superado en los duelos\",\"lowest rating\":\"la valoración más baja\",\". \":\". \",\", D \":\", E \",\", L \":\", P \",\" ({0})\":\" ({0})\",\"Goal in minute {0}\":\"Gol en el minuto {0}\",\"{0} minutes off the bench: goals {1}, assists {2}\":\"{0} minutos desde el banquillo: goles {1}, asistencias {2}\",\"Missed {0} big chances\":\"Falló {0} ocasiones claras\",\"No glaring mistake, just the lowest rating on the pitch\":\"Sin un error grave: solo la valoración más baja del partido\",\"Best for {0}\":\"El mejor de {0}\",\"Best and worst\":\"El mejor y el peor\",\"Worst on the pitch\":\"El peor del partido\",\"Detailed data is still coming in, usually within 1-2 hours; the names above may change too.\":\"Los datos detallados aún están llegando, normalmente en 1 o 2 horas; los nombres de arriba también pueden cambiar.\",\"Too few players with enough minutes to pick one.\":\"Muy pocos jugadores con minutos suficientes para elegir uno.\",\"Player of the match is the highest rating on the pitch, win or lose; the next name is the best of the other side. The worst is judged on his own mistakes first: red cards, own goals, missed penalties, wasted chances, lost balls, duels and passes. Goals conceded and the defeat itself are not held against him; if nobody made a clear mistake it is the lowest rating. The data cannot see positioning, so treat it as a guide, not a final word.\":\"El jugador del partido es la valoración más alta, gane o pierda; el siguiente nombre es el mejor del otro equipo. El peor se juzga primero por sus propios errores: rojas, goles en propia, penaltis fallados, ocasiones desperdiciadas, balones perdidos, duelos y pases. No se le culpa de los goles encajados ni de la derrota; si nadie cometió un error claro, es la valoración más baja. Los datos no ven la colocación, así que es orientativo, no definitivo.\",\"Others worth a mention\":\"Otros a destacar\",\"confident\":\"confianza alta\",\"fairly confident\":\"confianza media\",\"low confidence\":\"confianza baja\",\"{0} to win it: all but done\":\"{0} gana el título: casi hecho\",\"{0} to win it · {1}\":\"{0} gana el título · {1}\",\"{0} and {1} to draw\":\"{0} y {1} empatan\",\"{0} to win\":\"Gana {0}\",\"{0} winning\":\"que gane {0}\",\"Why low confidence: the next likeliest result, {0}, is only {1} points behind\":\"Por qué la confianza es baja: el siguiente resultado más probable, {0}, está a solo {1} puntos\",\"Who {0}'s attack depends on\":\"De quién depende el ataque de {0}\",\"{0}'s attack is {1}\":\"El ataque de {0} es {1}\",\". About {0}% of that edge comes from {1}\":\". Cerca del {0}% de esa ventaja viene de {1}\",\"Tap a player to see what happens if he does not start.\":\"Toca un jugador para ver qué pasa si no es titular.\",\"In on {0}% of the chances · {1} goals, {2} assists · started {3} of {4}\":\"Participa en el {0}% de las ocasiones · {1} goles, {2} asistencias · titular en {3} de {4}\",\" · no starts in the last 5\":\" · ninguna titularidad en los últimos 5\",\"Not starting today\":\"Hoy no es titular\",\"Starting today\":\"Hoy es titular\",\"Without him: {0}\":\"Sin él: {0}\",\"Without him: little change, as the stand-ins are similar or he is often rotated\":\"Sin él: poco cambio, porque los suplentes son parecidos o rota a menudo\",\"Involvement = xG of his own shots plus xA of his passes, European games included. Checked on 808 team performances in the five leagues this season: a line-up 10% weaker on paper created only about 4% less, because team-mates fill in, but the uncertainty is large, hence the range. This covers attack only, not the effect of missing defenders or goalkeepers.\":\"Participación = xG de sus tiros más xA de sus pases, incluidos los partidos europeos. Comprobado en 808 actuaciones de equipos de las cinco ligas esta temporada: un once un 10% más débil sobre el papel creó solo un 4% menos, porque los compañeros lo compensan, pero la incertidumbre es grande y por eso se da un rango. Solo cubre el ataque, no el efecto de las bajas de defensas o porteros.\",\"If someone does not start\":\"Si alguien no es titular\",\"Untick players above and the odds are worked out again here. Once the line-ups are out, about an hour before kick-off, the real ones are used automatically.\":\"Desmarca jugadores arriba y las probabilidades se recalculan aquí. Cuando salgan las alineaciones, una hora antes del inicio, se usarán las reales automáticamente.\",\"With the announced line-ups\":\"Con las alineaciones anunciadas\",\"If they do not start\":\"Si no son titulares\",\"{0}'s attack: from {1} to about {2}\":\"Ataque de {0}: de {1} a cerca de {2}\",\"(range {0} to {1})\":\"(rango de {0} a {1})\",\"Same call: \":\"Mismo pronóstico: \",\"The call changes: \":\"El pronóstico cambia: \",\"Before: W \":\"Antes: G \",\"Worked out with the announced line-ups\":\"Calculado con las alineaciones anunciadas\",\"Injuries and suspensions are not included automatically; untick players below to see the difference.\":\"Las lesiones y sanciones no se incluyen automáticamente; desmarca jugadores abajo para ver la diferencia.\",\"the draw\":\"el empate\",\"The bar shows win / draw / loss chances from team strength, adjusted for bans and regulars who have been missing. Open a match to see why.\":\"La barra muestra las opciones de victoria, empate y derrota según el nivel de los equipos, ajustadas por sanciones y titulares que llevan tiempo sin jugar. Abre un partido para ver por qué.\",\"Sent off last time, banned for this one\":\"Expulsado en el último partido, sancionado para este\",\"{0} yellow cards, ban coming (in Ligue 1 it usually starts a match later)\":\"{0} amarillas, sanción inminente (en la Ligue 1 suele empezar un partido después)\",\"{0} yellow cards, very likely banned for this one\":\"{0} amarillas, muy probablemente sancionado para este partido\",\"{0} yellow cards, banned for this one\":\"{0} amarillas, sancionado para este partido\",\"Regular starter who missed the last {0} matches; no reason published, may be injured\":\"Titular habitual que no jugó los últimos {0} partidos; no hay motivo publicado, puede estar lesionado\",\"On {0} yellow cards; one more means a ban\":\"Tiene {0} amarillas; una más y será sancionado\",\"Our free data has no injury list, so players who have just been injured will not show here. Bans are worked out from the card records and league rules; the official list decides.\":\"Nuestros datos gratuitos no incluyen lista de lesionados, así que los lesionados recientes no aparecen aquí. Las sanciones se calculan con el registro de tarjetas y las reglas de cada liga; manda la lista oficial.\",\"Without him the attack is about {0}% weaker\":\"Sin él, el ataque es un {0}% más débil aproximadamente\",\"A defensive player; the effect on defence is not in the odds\":\"Jugador defensivo; el efecto en la defensa no está en las probabilidades\",\"Little effect on the attack\":\"Poco efecto en el ataque\",\"No starter is one yellow card from a ban\":\"Ningún titular está a una amarilla de la sanción\",\"Not their next match in this competition; bans and absences are worked out once the earlier ones are played\":\"No es su próximo partido en esta competición; las sanciones y ausencias se calculan cuando se jueguen los anteriores\",\"No bans or missing regulars found (injuries unknown)\":\"No se detectan sancionados ni titulares ausentes (lesiones desconocidas)\",\"Who is one yellow card from a ban\":\"Quién está a una amarilla de la sanción\",\"Who may be missing\":\"Quién puede faltar\",\"A tick means playing; unticked players are already taken out of the prediction, tap to change. Checked on this season: after a red card, 132 of 134 missed the next match; for yellow-card bans, 21 of 21 in the Premier League, Bundesliga and Serie A and 18 of 23 in LaLiga; regulars absent for two matches started the next one only 21% of the time.\":\"La marca significa que juega; los desmarcados ya están descontados del pronóstico, toca para cambiarlo. Comprobado esta temporada: tras una roja, 132 de 134 se perdieron el siguiente partido; por acumulación de amarillas, 21 de 21 en Premier League, Bundesliga y Serie A y 18 de 23 en LaLiga; los titulares ausentes dos partidos seguidos solo fueron titulares en el siguiente el 21% de las veces.\",\"Without him the team goes from {0} to {1}\":\"Sin él, el equipo pasa de {0} a {1}\",\"Without them\":\"Sin ellos\",\"{0}'s attack: almost no change\":\"El ataque de {0}: casi sin cambios\",\"missed the last {0}\":\"no jugó los últimos {0}\",\"banned\":\"sancionado\",\" and {0} more\":\" y {0} más\",\"{0} may be without {1}; already in the odds\":\"{0} puede no contar con {1}; ya incluido en las probabilidades\",\"Bans and regulars who have been missing are included; fresh injuries are not visible, so untick players below yourself. Only the effect on attack is counted.\":\"Se incluyen las sanciones y los titulares que llevan tiempo ausentes; las lesiones recientes no se ven, así que desmarca tú a los jugadores abajo. Solo se cuenta el efecto en el ataque.\",\"May miss out: \":\"Pueden faltar: \",\" and others\":\" y otros\",\": together in on {0}% of the chances\":\": juntos participan en el {0}% de las ocasiones\",\"Hardest to replace: {0}. Without him the attack is about {1}% weaker\":\"El más difícil de sustituir: {0}. Sin él, el ataque es un {1}% más débil aproximadamente\",\"The attack is spread out; losing any one player changes little\":\"El ataque está repartido; perder a uno solo cambia poco\",\"May miss the next {0} match: \":\"Pueden perderse el próximo partido de {0}: \",\"One yellow card from a ban: \":\"A una amarilla de la sanción: \",\"{0}'s attack leans on {1}\":\"El ataque de {0} depende sobre todo de {1}\",\"{0} share the attack around; {1} does most\":\"{0} reparte el ataque; el que más aporta es {1}\",\"Key players\":\"Jugadores clave\",\"Who creates the chances: \":\"Quién crea las ocasiones: \",\"Who gets into the box most: \":\"Quién pisa más el área: \",\"Who wins it back high up most: \":\"Quién recupera más balones arriba: \",\"Who tackles and intercepts most: \":\"Quién roba e intercepta más: \",\" ({0}% of the team)\":\" ({0}% del equipo)\",\"May miss the next match: \":\"Pueden perderse el próximo partido: \",\"{0} have no stand-out style\":\"{0} no tiene un estilo muy marcado\",\"Weak spots: \":\"Puntos débiles: \",\"attack\":\"ataque\",\"defence\":\"defensa\",\"getting stronger\":\"va a más\",\"getting weaker\":\"va a menos\",\"holding steady\":\"se mantiene estable\",\"{0} are rated #{1} of {2}, {3}\":\"{0} es el n.º {1} de {2} por nivel y {3}\",\"Over the last 4 rounds: \":\"En las últimas 4 jornadas: \",\" up \":\" sube \",\" down \":\" baja \",\"The attack leans on: \":\"El ataque depende de: \",\"Best finisher: {0} ({1}), {3} goals from chances worth {2}\":\"Mejor definidor: {0} ({1}), {3} goles con ocasiones que valían {2}\",\"Most wasteful: {0} ({1}), {2} shots worth {3} goals, scored {4}\":\"El que más falló: {0} ({1}), {2} tiros que valían {3} goles, marcó {4}\",\"Best chance missed: {0}, minute {1}, about a {2}% chance\":\"Mejor ocasión fallada: {0}, minuto {1}, alrededor del {2}% de opciones\",\"Getting into scoring positions\":\"Llegar a posiciones de gol\",\"Setting up good chances\":\"Generar buenas ocasiones\",\"Creating shots\":\"Crear tiros\",\"in great form lately\":\"en gran forma\",\"form is normal\":\"forma normal\",\"out of form, probably for a short spell\":\"en mala racha, probablemente pasajera\",\"possibly in decline\":\"posiblemente en declive\",\"too few games to judge his form\":\"muy pocos partidos para juzgar su forma\",\"{0}: better than {2}% of {3} for {1}, {4}\":\"{0}: supera al {2}% de los {3} en {1}, {4}\",\"Strong at: \":\"Fuerte en: \",\"Weak at: \":\"Débil en: \",\"without him the attack is about {0}% weaker\":\"sin él, el ataque es un {0}% más débil aproximadamente\",\"little change without him\":\"sin él, casi no cambia\",\"How much {0} need him: in on {1}% of the chances, #{2} in the team; {3}\":\"Cuánto lo necesita {0}: participa en el {1}% de las ocasiones, n.º {2} del equipo; {3}\",\"Next {0} match: \":\"Próximo partido de {0}: \",\"Next {0} match: no ban and no yellow-card risk (injuries unknown)\":\"Próximo partido de {0}: sin sanción ni riesgo por amarillas (lesiones desconocidas)\",\"Different strengths, level overall\":\"Distintas virtudes, nivel general parejo\",\"{0} is the better all-round: clearly ahead in {1} areas, behind in none\":\"{0} es el más completo: claramente por delante en {1} aspectos y por detrás en ninguno\",\"{0} is the better all-round: ahead in {1} areas, {2} in {3}\":\"{0} es el más completo: por delante en {1} aspectos, {2} en {3}\",\" is better at: \":\" es mejor en: \",\"Compared by this season's ranking among players in the same position; gaps under 8 percentiles do not count\":\"Comparado por el puesto de esta temporada entre jugadores de la misma posición; las diferencias de menos de 8 percentiles no cuentan\",\"Similar output of goals plus assists\":\"Producción parecida de goles más asistencias\",\"{0} produces more going forward\":\"{0} produce más en ataque\",\"They play different positions, so only goals and assists are compared; it does not say who is better\":\"Juegan en posiciones distintas, así que solo se comparan goles y asistencias; eso no dice quién es mejor\",\"Goals plus assists per 90: {0} {1}, {2} {3}\":\"Goles más asistencias por 90: {0} {1}, {2} {3}\",\"Someone played under 270 minutes in this period, so per-90 figures are shaky\":\"Alguno jugó menos de 270 minutos en este periodo, así que las cifras por 90 son poco fiables\",\"Second: {0} with {1}, {2} behind\":\"Segundo: {0} con {1}, a {2}\",\"Best at setting up team-mates: {0}, {1} assists\":\"El que mejor asiste: {0}, {1} asistencias\",\"Best finisher: {0}, about {1} goals more than the chances were worth\":\"Mejor definidor: {0}, unos {1} goles más de lo que valían sus ocasiones\",\"Most wasteful: {0}, about {1} goals fewer than the chances were worth\":\"El que más falla: {0}, unos {1} goles menos de lo que valían sus ocasiones\",\"{0} and {1} share the lead with {2} goals\":\"{0} y {1} comparten el liderato con {2} goles\",\"{0} leads the scorers with {1} goals\":\"{0} lidera la tabla de goleadores con {1} goles\",\"Best player: \":\"Mejor jugador: \",\"; worst: \":\"; el peor: \",\"Ill\":\"Enfermo\",\"Lacking fitness\":\"Falta de ritmo\",\"Injured\":\"Lesionado\",\", expected back in time, not certain\":\", se espera que llegue a tiempo, sin confirmar\",\", expected back around {0}\":\", regreso previsto hacia el {0}\",\", {0}% chance of playing\":\", {0}% de opciones de jugar\",\", no return date\":\", sin fecha de regreso\",\"Suspended until {0}\":\"Sancionado hasta el {0}\",\"Suspended\":\"Sancionado\",\"Regular starter who missed the last {0} matches; not on the injury list, so probably rested or dropped\":\"Titular habitual que no jugó los últimos {0} partidos; no está en la lista de lesionados, así que probablemente descansó o se quedó fuera\",\"Premier League injuries and bans come from the official Fantasy Premier League list, refreshed every few hours; late changes may be missed.\":\"Las lesiones y sanciones de la Premier League vienen de la lista oficial de Fantasy Premier League, actualizada cada pocas horas; los cambios de última hora pueden no aparecer.\",\"The Premier League side's injuries come from the official Fantasy Premier League list; there is no free injury list for the other side, so fresh injuries will not show.\":\"Las lesiones del equipo de la Premier League vienen de la lista oficial de Fantasy Premier League; del otro equipo no hay lista gratuita, así que las lesiones recientes no aparecen.\",\"No regulars injured or banned\":\"Ningún titular lesionado ni sancionado\",\"ill\":\"enfermo\",\"injured\":\"lesionado\",\"Injuries, bans and missing regulars are included; you can change them below. Only the effect on attack is counted.\":\"Se incluyen lesiones, sanciones y titulares ausentes; puedes cambiarlo abajo. Solo se cuenta el efecto en el ataque.\",\"Doubtful: \":\"En duda: \",\"Next {0} match: no injury, ban or yellow-card risk\":\"Próximo partido de {0}: sin lesión, sanción ni riesgo por amarillas\",\"Knock\":\"Golpe\",\", expected back in {0}\":\", vuelve previsiblemente {0}\",\", out for the season\":\", baja hasta final de temporada\",\", missed the last round and still doubtful\":\", no jugó la última jornada y sigue siendo duda\",\", doubtful\":\", es duda\",\"the official Fantasy Premier League game\":\"el juego oficial Fantasy Premier League\",\"the Biwenger fantasy game\":\"el juego fantasy Biwenger\",\"Injuries and bans come from {0}, refreshed every few hours; late changes may be missed.\":\"Las lesiones y sanciones vienen de {0}, se actualizan cada pocas horas; los cambios de última hora pueden no aparecer.\",\"Injuries and bans come from {0} and {1}, refreshed every few hours; late changes may be missed.\":\"Las lesiones y sanciones vienen de {0} y {1}, se actualizan cada pocas horas; los cambios de última hora pueden no aparecer.\",\"{0}: injuries come from {1}. {2}: no free injury list, so fresh injuries will not show.\":\"{0}: las lesiones vienen de {1}. {2}: no hay lista gratuita de lesiones, así que las recientes no aparecen aquí.\",\"There is no free injury list for these two teams (only Premier League, LaLiga and Champions League clubs have one), so players who have just been injured will not show here. Bans are worked out from the card records and league rules; the official list decides.\":\"No hay lista gratuita de lesiones para estos dos equipos (solo la tienen los de Premier League, LaLiga y Champions League), así que los recién lesionados no aparecen aquí. Las sanciones se calculan con las tarjetas y las reglas de cada liga; manda la lista oficial.\",\"early {0}\":\"a principios de {0}\",\"mid {0}\":\"a mediados de {0}\",\"late {0}\":\"a finales de {0}\",\"Bans and missing regulars are included; only one side has an injury list, so untick fresh injuries on the other side yourself. Only the effect on attack is counted.\":\"Las sanciones y los titulares ausentes ya están incluidos; solo un equipo tiene lista de lesionados, así que desmarca tú mismo a los recién lesionados del otro. Solo se cuenta el efecto en el ataque.\"};\nconst TEAMZH={\"AFC Bournemouth\": \"伯恩茅斯\", \"Arsenal\": \"阿森纳\", \"Aston Villa\": \"阿斯顿维拉\", \"Brentford\": \"布伦特福德\", \"Brighton & Hove Albion\": \"布莱顿\", \"Chelsea\": \"切尔西\", \"Coventry City\": \"考文垂\", \"Crystal Palace\": \"水晶宫\", \"Everton\": \"埃弗顿\", \"Fulham\": \"富勒姆\", \"Hull City\": \"赫尔城\", \"Ipswich Town\": \"伊普斯维奇\", \"Leeds United\": \"利兹联\", \"Liverpool\": \"利物浦\", \"Manchester City\": \"曼城\", \"Manchester United\": \"曼联\", \"Newcastle United\": \"纽卡斯尔\", \"Nottingham Forest\": \"诺丁汉森林\", \"Sunderland\": \"桑德兰\", \"Tottenham Hotspur\": \"热刺\", \"Alavés\": \"阿拉维斯\", \"Athletic Club\": \"毕尔巴鄂竞技\", \"Atlético Madrid\": \"马德里竞技\", \"Barcelona\": \"巴塞罗那\", \"Celta Vigo\": \"塞尔塔\", \"Deportivo\": \"拉科鲁尼亚\", \"Elche\": \"埃尔切\", \"Espanyol\": \"西班牙人\", \"Getafe\": \"赫塔费\", \"Levante\": \"莱万特\", \"Málaga\": \"马拉加\", \"Osasuna\": \"奥萨苏纳\", \"Racing Santander\": \"桑坦德竞技\", \"Rayo Vallecano\": \"巴列卡诺\", \"Real Betis\": \"皇家贝蒂斯\", \"Real Madrid\": \"皇家马德里\", \"Real Sociedad\": \"皇家社会\", \"Sevilla\": \"塞维利亚\", \"Valencia\": \"瓦伦西亚\", \"Villarreal\": \"比利亚雷亚尔\", \"1. FC Union Berlin\": \"柏林联合\", \"Bayer Leverkusen\": \"勒沃库森\", \"Bayern Munich\": \"拜仁慕尼黑\", \"Borussia Dortmund\": \"多特蒙德\", \"Borussia Mönchengladbach\": \"门兴格拉德巴赫\", \"Eintracht Frankfurt\": \"法兰克福\", \"FC Augsburg\": \"奥格斯堡\", \"FC Cologne\": \"科隆\", \"Hamburg SV\": \"汉堡\", \"Mainz\": \"美因茨\", \"RB Leipzig\": \"莱比锡红牛\", \"SC Freiburg\": \"弗赖堡\", \"SC Paderborn 07\": \"帕德博恩\", \"SV Elversberg\": \"埃尔弗斯贝格\", \"Schalke 04\": \"沙尔克04\", \"TSG Hoffenheim\": \"霍芬海姆\", \"VfB Stuttgart\": \"斯图加特\", \"Werder Bremen\": \"云达不莱梅\", \"VfL Wolfsburg\": \"沃尔夫斯堡\", \"FC Heidenheim\": \"海登海姆\", \"St. Pauli\": \"圣保利\", \"AC Milan\": \"AC米兰\", \"AS Roma\": \"罗马\", \"Atalanta\": \"亚特兰大\", \"Bologna\": \"博洛尼亚\", \"Cagliari\": \"卡利亚里\", \"Como\": \"科莫\", \"Fiorentina\": \"佛罗伦萨\", \"Frosinone\": \"弗罗西诺内\", \"Genoa\": \"热那亚\", \"Internazionale\": \"国际米兰\", \"Juventus\": \"尤文图斯\", \"Lazio\": \"拉齐奥\", \"Lecce\": \"莱切\", \"Monza\": \"蒙扎\", \"Napoli\": \"那不勒斯\", \"Parma\": \"帕尔马\", \"Sassuolo\": \"萨索洛\", \"Torino\": \"都灵\", \"Udinese\": \"乌迪内斯\", \"Venezia\": \"威尼斯\", \"Hellas Verona\": \"维罗纳\", \"Pisa\": \"比萨\", \"Cremonese\": \"克雷莫纳\", \"AJ Auxerre\": \"欧塞尔\", \"AS Monaco\": \"摩纳哥\", \"Angers\": \"昂热\", \"Brest\": \"布雷斯特\", \"Le Havre AC\": \"勒阿弗尔\", \"Le Mans\": \"勒芒\", \"Lens\": \"朗斯\", \"Lille\": \"里尔\", \"Lorient\": \"洛里昂\", \"Lyon\": \"里昂\", \"Marseille\": \"马赛\", \"Nice\": \"尼斯\", \"Paris FC\": \"巴黎FC\", \"Paris Saint-Germain\": \"巴黎圣日耳曼\", \"Stade Rennais\": \"雷恩\", \"Strasbourg\": \"斯特拉斯堡\", \"Toulouse\": \"图卢兹\", \"Troyes\": \"特鲁瓦\", \"Nantes\": \"南特\", \"Metz\": \"梅斯\", \"AEK Athens\": \"雅典AEK\", \"Bodo/Glimt\": \"博德闪耀\", \"Club Brugge\": \"布鲁日\", \"FC Porto\": \"波尔图\", \"Fenerbahce\": \"费内巴切\", \"Feyenoord Rotterdam\": \"费耶诺德\", \"Galatasaray\": \"加拉塔萨雷\", \"LASK Linz\": \"林茨\", \"PSV Eindhoven\": \"埃因霍温\", \"Sabah FK\": \"萨巴\", \"Shakhtar Donetsk\": \"顿涅茨克矿工\", \"Slavia Prague\": \"布拉格斯拉维亚\", \"Slovan Bratislava\": \"布拉迪斯拉发斯洛万\", \"Sporting CP\": \"葡萄牙体育\", \"Viking FK\": \"维京\", \"Benfica\": \"本菲卡\", \"Olympiacos\": \"奥林匹亚科斯\", \"FK Qarabag\": \"卡拉巴赫\", \"AZ Alkmaar\": \"阿尔克马尔\", \"Anderlecht\": \"安德莱赫特\", \"Ararat-Armenia\": \"阿拉拉特-亚美尼亚\", \"Besiktas\": \"贝西克塔斯\", \"Celtic\": \"凯尔特人\", \"Dinamo Zagreb\": \"萨格勒布迪纳摩\", \"Ferencvaros\": \"费伦茨瓦罗斯\", \"Hapoel Be'er\": \"贝尔谢巴夏普尔\", \"Jagiellonia Bialystok\": \"比亚韦斯托克\", \"Lech Poznan\": \"波兹南莱赫\", \"Levski Sofia\": \"索非亚列夫斯基\", \"Lillestrom\": \"利勒斯特罗姆\", \"NEC Nijmegen\": \"奈梅亨\", \"NK Celje\": \"采列\", \"OFI Crete\": \"克里特OFI\", \"Omonia Nicosia\": \"尼科西亚奥莫尼亚\", \"RB Salzburg\": \"萨尔茨堡红牛\", \"SK Sturm Graz\": \"格拉茨风暴\", \"Sparta Prague\": \"布拉格斯巴达\", \"Torreense\": \"托雷斯\", \"Union St.-Gilloise\": \"圣吉罗斯联合\", \"Viktoria Plzen\": \"比尔森胜利\", \"AGF\": \"奥胡斯\", \"Ajax Amsterdam\": \"阿贾克斯\", \"Borac Banja Luka\": \"巴尼亚卢卡\", \"Braga\": \"布拉加\", \"CSKA Sofia\": \"索非亚中央陆军\", \"CSU Craiova\": \"克拉约瓦大学\", \"Egnatia\": \"埃格纳蒂亚\", \"F.C. København\": \"哥本哈根\", \"FC Lugano\": \"卢加诺\", \"FC Midtjylland\": \"中日德兰\", \"FC Nordsjælland\": \"北西兰\", \"FC Thun\": \"图恩\", \"FC Twente\": \"特温特\", \"Hajduk Split\": \"斯普利特海杜克\", \"Heart of Midlothian\": \"哈茨\", \"Iberia 1999\": \"伊比利亚1999\", \"Inter D'Escaldes\": \"埃斯卡尔德斯国际\", \"Jablonec\": \"亚布洛内茨\", \"KAA Gent\": \"根特\", \"Kairat Almaty\": \"阿拉木图凯拉特\", \"Kauno Zalgiris\": \"考纳斯萨尔基里斯\", \"KuPS Kuopio\": \"库奥皮奥\", \"Lincoln Red Imps\": \"林肯红魔\", \"Mjällby AIF\": \"米亚尔比\", \"Pafos\": \"帕福斯\", \"Panathinaikos\": \"帕纳辛纳科斯\", \"Red Star Belgrade\": \"贝尔格莱德红星\", \"Riga FC\": \"里加\", \"SK Brann\": \"布兰\", \"Sint-Truidense\": \"圣特鲁伊登\", \"Trabzonspor\": \"特拉布宗体育\"};\n// zh is the source text; EN maps it to English; ES maps English to Spanish. LF fills {0}… into a translated template.\nconst T=z=>LANG==='zh'?z:LANG==='es'?(ES[EN[z]??z]??EN[z]??z):(EN[z]??z);\nconst L=(z,e)=>LANG==='zh'?z:LANG==='es'&&typeof e==='string'?(ES[e]??e):e;\nconst E=s=>LANG==='es'&&typeof s==='string'?(ES[s]??s):s;\nconst LF=(t,a)=>(LANG==='es'?(ES[t]??t):t).replace(/\\{(\\d+)\\}|\\{\\{/g,(m,i)=>i==null?'{':String(a[+i]));\nconst TN=n=>LANG==='zh'&&n&&TEAMZH[n]?TEAMZH[n]:n;\nfunction setLang(l){try{localStorage.setItem('lang',l)}catch(e){}location.reload()}\nconst LG=[['eng.1',(T('英超'))],['esp.1',(T('西甲'))],['ger.1',(T('德甲'))],['ita.1',(T('意甲'))],['fra.1',(T('法甲'))],['uefa.champions',(T('欧冠'))],['uefa.europa',(T('欧联'))],['uefa.europa.conf',(T('欧协联'))]];\nconst LZ=Object.fromEntries(LG);const CUP=k=>k.startsWith('uefa.');\nconst STAGE={'league-phase':(T('联赛阶段')),'knockout-round-playoffs':(T('淘汰赛附加赛')),'round-of-32':L('32强','Round of 32'),'round-of-16':L('16强','Round of 16'),'quarterfinals':L('8强','Quarter-finals'),'semifinals':(T('半决赛')),'final':(T('决赛'))};\nconst KO=['knockout-round-playoffs','round-of-32','round-of-16','quarterfinals','semifinals','final'];\nconst STATZH={possessionPct:(T('控球率')),totalShots:(T('射门')),shotsOnTarget:(T('射正')),blockedShots:(T('被封堵射门')),wonCorners:(T('角球')),offsides:(T('越位')),foulsCommitted:(T('犯规')),yellowCards:(T('黄牌')),redCards:(T('红牌')),saves:(T('扑救')),totalPasses:(T('传球')),accuratePasses:(T('成功传球')),passPct:(T('传球成功率')),totalCrosses:(T('传中')),accurateCrosses:(T('成功传中')),totalLongBalls:(T('长传')),accurateLongBalls:(T('成功长传')),totalTackles:(T('抢断')),effectiveTackles:(T('成功抢断')),interceptions:(T('拦截')),totalClearance:(T('解围')),effectiveClearance:(T('有效解围')),penaltyKickGoals:(T('点球进球')),penaltyKickShots:(T('点球'))};\nconst STATORDER=['possessionPct','totalShots','shotsOnTarget','blockedShots','wonCorners','totalPasses','passPct','totalCrosses','totalTackles','interceptions','totalClearance','saves','foulsCommitted','offsides','yellowCards','redCards'];\nconst POSZH={G:(T('门将')),GK:(T('门将')),D:(T('后卫')),M:(T('中场')),F:(T('前锋'))};\nconst $=s=>document.querySelector(s);const app=$('#app');\ndocument.documentElement.lang=LANG==='zh'?'zh-CN':LANG;\n$('#lang').innerHTML=[['zh','中'],['en','EN'],['es','ES']].map(([k,t])=>'<span data-l=\"'+k+'\">'+(k===LANG?'<b>'+t+'</b>':t)+'</span>').join(' / ');\n$('#lang').onclick=e=>{const k=e.target.closest('[data-l]')?.dataset.l;setLang(k&&k!==LANG?k:({zh:'en',en:'es',es:'zh'})[LANG])};\ndocument.querySelectorAll('nav.bottom a span').forEach((x,i)=>x.textContent=[L('比赛','Matches'),L('结论','Verdicts'),L('赛事','Comps'),L('数据','Stats')][i]);\nconst esc=s=>String(s??'').replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));\nconst logo=(id,big)=>id?'<img class=\"lg'+(big?' big':'')+'\" loading=\"lazy\" alt=\"\" src=\"https://a.espncdn.com/combiner/i?img=/i/teamlogos/soccer/500/'+id+'.png&h='+(big?104:44)+'&w='+(big?104:44)+'\" onerror=\"this.style.visibility=\\'hidden\\'\">':'';\nconst cache=new Map();\nasync function api(p,ttl=60e3){const c=cache.get(p);if(c&&Date.now()-c.t<ttl)return c.v;const r=await fetch(p);const v=await r.json();if(!r.ok)throw new Error(v.error||r.status);cache.set(p,{t:Date.now(),v});return v}\nconst pad=n=>String(n).padStart(2,'0');\nconst ymd=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());\nconst parseYmd=s=>{const[a,b,c]=s.split('-').map(Number);return new Date(a,b-1,c)};\nconst addDays=(d,n)=>{const x=new Date(d);x.setDate(x.getDate()+n);return x};\nconst WK=LANG==='en'?['Sun','Mon','Tue','Wed','Thu','Fri','Sat']:LANG==='es'?['dom','lun','mar','mié','jue','vie','sáb']:'日一二三四五六'.split('');const MON=LANG==='es'?['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic']:['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];const wk=d=>LANG==='zh'?'周'+WK[d.getDay()]:WK[d.getDay()];\nconst hm=s=>{const d=new Date(s);return pad(d.getHours())+':'+pad(d.getMinutes())};\nconst md=s=>{const d=new Date(s);return LANG!=='zh'?d.getDate()+'/'+(d.getMonth()+1):(d.getMonth()+1)+'/'+d.getDate()};\nconst dayTitle=d=>LANG!=='zh'?WK[d.getDay()]+' '+d.getDate()+' '+MON[d.getMonth()]:(d.getMonth()+1)+'月'+d.getDate()+'日 '+wk(d);\n// ---------- followed teams (stored on this device only) ----------\nlet FAV=[];try{FAV=JSON.parse(localStorage.getItem('fav')||'[]')}catch(e){}\nconst isFav=id=>FAV.some(f=>f.id===String(id));\nfunction toggleFav(id,name){id=String(id);FAV=isFav(id)?FAV.filter(f=>f.id!==id):FAV.concat([{id,name}]);try{localStorage.setItem('fav',JSON.stringify(FAV))}catch(e){}let sid=null;try{sid=localStorage.getItem('calid')}catch(e){}if(sid)syncSub()}\nfunction subId(){let i=null;try{i=localStorage.getItem('calid')}catch(e){}if(!i||!/^[a-z0-9]{16,32}$/.test(i)){const a='abcdefghijklmnopqrstuvwxyz0123456789',r=crypto.getRandomValues(new Uint8Array(20));i=[...r].map(x=>a[x%36]).join('');try{localStorage.setItem('calid',i)}catch(e){}}return i}\nfunction syncSub(force){const ids=FAV.map(f=>f.id).sort().join(',');let last=null;try{last=localStorage.getItem('calsynced')}catch(e){}if(!force&&last===ids)return Promise.resolve();return fetch('/api/sub',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:subId(),teams:FAV.map(f=>f.id)}),keepalive:true}).then(r=>{if(r.ok)try{localStorage.setItem('calsynced',ids)}catch(e){}}).catch(()=>{})}\nfunction calPath(){return location.host+'/cal.ics?sub='+subId()+'&lang='+LANG}\nfunction calBar(){return '<div class=\"cal-bar\"><a href=\"webcal://'+calPath()+'\">'+L('📅 订阅到日历','📅 Add to calendar')+'</a><button id=\"calcopy\">'+L('复制订阅链接','Copy link')+'</button><span class=\"muted\">'+L('订阅一次就行：之后加减关注球队，日历会自动跟着变。开赛前 30 分钟提醒。','Subscribe once: the calendar follows your followed teams automatically. Alerts 30 min before kickoff.')+'</span></div>'}\nfunction bindCal(){syncSub();const a=$('.cal-bar a');if(a)a.addEventListener('click',()=>syncSub(true));const b=$('#calcopy');if(!b)return;b.onclick=()=>{const u='https://'+calPath();const ta=document.createElement('textarea');ta.value=u;ta.style.cssText='position:fixed;top:0;left:0;opacity:0';document.body.appendChild(ta);ta.select();let ok=false;try{ok=document.execCommand('copy')}catch(e){}ta.remove();const done=()=>{b.textContent=L('已复制 ✓','Copied ✓')};if(ok)done();else if(navigator.clipboard)navigator.clipboard.writeText(u).then(done,()=>prompt('',u));else prompt('',u)}}\nfunction starBtn(id){return '<button class=\"star'+(isFav(id)?' on':'')+'\" id=\"favbtn\">'+(isFav(id)?L('★ 已关注','★ Following'):L('☆ 关注','☆ Follow'))+'</button>'}\nfunction bindStar(id,name){const b=$('#favbtn');if(b)b.onclick=()=>{toggleFav(id,name);b.outerHTML=starBtn(id);bindStar(id,name)}}\nfunction resPill(m,tid){const me=m.home_id===tid?m.home_score:m.away_score,op=m.home_id===tid?m.away_score:m.home_score;const r=me>op?'W':me<op?'L':(m.home_so!=null&&m.away_so!=null?((m.home_id===tid?m.home_so>m.away_so:m.away_so>m.home_so)?'W':'L'):'D');return '<span class=\"res '+r+'\">'+(r==='W'?L('胜','W'):r==='L'?L('负','L'):L('平','D'))+'</span>'}\nfunction seasonStart(){const n=new Date();const y=n.getMonth()>=6?n.getFullYear():n.getFullYear()-1;return new Date(y,6,1)}\nfunction setHead(t,back){$('#title').textContent=t;document.title=t===(T('纯净球讯'))?t:t+(' · '+T('纯净球讯'));$('#back').hidden=!back}\n$('#back').onclick=()=>history.length>1?history.back():(location.hash='#/');\nfunction navOn(n){document.querySelectorAll('nav.bottom a').forEach(a=>a.classList.toggle('on',a.dataset.n===n))}\nfunction err(e){app.innerHTML=('<div class=\"empty\">'+T('加载失败：'))+esc(e.message||e)+('<br><br><a href=\"javascript:location.reload()\" style=\"color:var(--acc)\">'+T('重试')+'</a></div>')}\n\nfunction statusText(m){\n  if(m.state==='pre')return hm(m.kickoff);\n  if(m.state==='in')return ('<span style=\"color:var(--lose)\">'+T('进行中')+'</span>');\n  if(m.completed)return (T('完场'));\n  return esc(m.status||'');\n}\nfunction scoreCell(m){\n  if(m.state==='pre'||m.home_score==null)return '<div class=\"sc\"><small>'+(m.state==='pre'?(T('未开始')):esc(m.status))+'</small>vs</div>';\n  let so=(m.home_so!=null&&m.away_so!=null)?('<small>'+T('点球')+' ')+m.home_so+'-'+m.away_so+'</small>':'';\n  return '<div class=\"sc\">'+m.home_score+' - '+m.away_score+so+'</div>';\n}\nfunction matchRow(m,showDate){\n  const hw=m.completed&&(m.home_score>m.away_score||(m.home_score===m.away_score&&m.home_so>m.away_so));\n  const aw=m.completed&&(m.away_score>m.home_score||(m.home_score===m.away_score&&m.away_so>m.home_so));\n  const t=showDate?md(m.kickoff)+'<br>'+(m.state==='pre'?hm(m.kickoff):statusText(m)):statusText(m)+(m.state==='pre'?'':'<br>'+hm(m.kickoff));\n  return '<a class=\"m\" href=\"#/m/'+m.id+'\"><div class=\"t\">'+t+'</div><div class=\"tm h'+(hw?' w':'')+'\"><span>'+esc(TN(m.home_name))+'</span>'+logo(m.home_id)+'</div>'+scoreCell(m)+'<div class=\"tm'+(aw?' w':'')+'\">'+logo(m.away_id)+'<span>'+esc(TN(m.away_name))+'</span></div></a>';\n}\nfunction stageLabel(m){const s=STAGE[m.stage]||'';const leg=m.leg?(L(' · 第'+m.leg+'回合',LF(' · Leg {0}',[m.leg]))):'';return s?(s+leg):''}\n\n// ---------- views ----------\nasync function vHome(dstr){\n  navOn('home');setHead((T('纯净球讯')));\n  const today=new Date();today.setHours(0,0,0,0);\n  const d=dstr?parseYmd(dstr):today;\n  let strip='<div class=\"dates\">';\n  for(let i=-7;i<=7;i++){const x=addDays(today,i);const on=ymd(x)===ymd(d);strip+='<a href=\"#/d/'+ymd(x)+'\" class=\"'+(on?'on':'')+'\">'+(i===0?(T('今天')):wk(x))+'<b>'+x.getDate()+'</b></a>'}\n  strip+='</div>';\n  app.innerHTML=strip+('<div class=\"loading\">'+T('加载中')+'…</div>');\n  const on=app.querySelector('.dates .on');if(on)on.scrollIntoView({inline:'center',block:'nearest'});\n  try{\n    const r=await api('/api/matches?from='+encodeURIComponent(d.toISOString())+'&to='+encodeURIComponent(addDays(d,1).toISOString()));\n    let html='';\n    if(FAV.length){const fm=r.matches.filter(m=>isFav(m.home_id)||isFav(m.away_id));\n      if(fm.length)html+='<div class=\"card\"><h3>'+L('★ 我关注的球队','★ My teams')+'</h3>'+fm.map(m=>matchRow(m)).join('')+'</div>';\n      if(ymd(d)===ymd(today))html+='<div class=\"card\" id=\"myteams\"><h3>'+L('我的球队 · 上一场 / 下一场','My teams · last / next')+'</h3><div class=\"loading\">'+T('加载中')+'…</div></div>';\n    }\n    for(const[k,zh]of LG){const ms=r.matches.filter(m=>m.league===k);if(!ms.length)continue;\n      html+='<div class=\"card\"><h3><a href=\"#/l/'+k+'/table\">'+zh+(ms[0].stage&&STAGE[ms[0].stage]?' · '+STAGE[ms[0].stage]:'')+'</a><a href=\"#/l/'+k+('/table\" class=\"muted\">'+T('积分榜')+' ›</a></h3>')+ms.map(m=>matchRow(m)).join('')+'</div>'}\n    app.innerHTML=strip+(html||'<div class=\"empty\">'+dayTitle(d)+(' '+T('没有比赛')+'</div>'));\n    const on2=app.querySelector('.dates .on');if(on2)on2.scrollIntoView({inline:'center',block:'nearest'});\n    if($('#myteams')){const fr=await api('/api/follow?teams='+FAV.map(f=>f.id).join(','),120e3).catch(()=>({teams:[]}));const box=$('#myteams');if(box)box.innerHTML=box.firstChild.outerHTML+fr.teams.map(t=>{const f=FAV.find(x=>x.id===t.id)||{};\n      const opp=m=>m.home_id===t.id?m.away_name:m.home_name;\n      const last=t.last?resPill(t.last,t.id)+' '+(t.last.home_id===t.id?t.last.home_score+'-'+t.last.away_score:t.last.away_score+'-'+t.last.home_score)+' '+L('对 ','vs ')+esc(TN(opp(t.last))):'';\n      const next=t.next?md(t.next.kickoff)+' '+hm(t.next.kickoff)+' '+L('对 ','vs ')+esc(TN(opp(t.next))):L('暂无赛程','No fixture');\n      return '<a class=\"fav-row\" href=\"#/t/'+t.id+'\"><span class=\"nm\">'+logo(t.id)+'<span>'+esc(TN(f.name||''))+'</span></span><span class=\"nx\">'+last+'<br>'+next+'</span></a>'}).join('')+calBar();bindCal()}\n  }catch(e){err(e)}\n}\nfunction vComps(){\n  navOn('comps');setHead((T('赛事')));\n  app.innerHTML='<div class=\"grid\">'+LG.map(([k,zh])=>'<a href=\"#/l/'+k+'/table\">'+zh+'<small>'+(CUP(k)?(T('积分榜 · 赛程 · 对阵')):(T('积分榜 · 赛程 · 球员')))+'</small></a>').join('')+'<a href=\"#/record\">'+L('📈 预测战绩','📈 Prediction record')+'<small>'+L('模型 vs 博彩赔率','Model vs bookmaker odds')+'</small></a><a href=\"#/v\">'+L('💡 谁会夺冠','💡 Who will win?')+'<small>'+L('先看结论，再看为什么','The answer first, then why')+'</small></a></div>';\n}\nfunction leagueTabs(k,tab){\n  const t=[['table',(T('积分榜'))],['fixtures',(T('赛程'))],...(CUP(k)?[['sim',LANG==='es'?'Probabilidades':L('出线模拟','Odds')],['bracket',(T('淘汰赛'))]]:[['power',L('实力','Strength')]]),['players',(T('球员数据'))]];\n  return '<div class=\"tabs\">'+t.map(([id,zh])=>'<a class=\"'+(id===tab?'on':'')+'\" href=\"#/l/'+k+'/'+id+'\">'+zh+'</a>').join('')+'</div>';\n}\nasync function vLeague(k,tab,q){\n  navOn('comps');setHead(LZ[k]||k,true);\n  const tabs=leagueTabs(k,tab);\n  app.innerHTML=tabs+('<div class=\"loading\">'+T('加载中')+'…</div>');\n  try{\n    if(tab==='table')app.innerHTML=tabs+await standingsHTML(k);\n    else if(tab==='fixtures')await vFixtures(k,tabs,q);\n    else if(tab==='bracket')await vBracket(k,tabs,q);\n    else if(tab==='sim'&&CUP(k)){const hash=location.hash;const D=await api('/api/cupsim?league='+k,300e3);if(location.hash!==hash)return;app.innerHTML=tabs+(D.teams.length?champCard(k,D):'')+cupSimHTML(D,k)}\n    else if(tab==='players')await vStats(q,k,tabs);\n    else if(tab==='power'&&!CUP(k)){const hash=location.hash;const content=await powerHTML(k,q);if(location.hash!==hash)return;app.innerHTML=tabs+content;document.getElementById('prediction-audit')?.scrollIntoView({block:'nearest'});gapRun()}\n  }catch(e){err(e)}\n}\n// Monte Carlo of the remaining fixtures (seeded, so the page shows the same numbers on every load)\nconst RELEG={'eng.1':3,'esp.1':3,'ita.1':3,'ger.1':2,'fra.1':2};\nfunction simSeason(r,k,N){\n  const ids=r.teams.map(t=>t.id);const ix={};ids.forEach((id,i)=>ix[id]=i);\n  for(const f of r.fix)for(const id of [f[1],f[2]])if(!(id in ix)){ix[id]=ids.length;ids.push(id)}\n  const n=ids.length,base=new Float64Array(n),gd=new Float64Array(n);\n  r.teams.forEach(t=>{base[ix[t.id]]=t.pts;gd[ix[t.id]]=t.gf-t.ga});\n  const m=r.fix.length,FH=new Int32Array(m),FA=new Int32Array(m),FW=new Float64Array(m),FD=new Float64Array(m);\n  r.fix.forEach((f,i)=>{FH[i]=ix[f[1]];FA[i]=ix[f[2]];FW[i]=f[3];FD[i]=f[3]+f[4]});\n  let s=12345;const rnd=()=>{s=(s+0x6D2B79F5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296};\n  const R=RELEG[k]||3,top=Math.min(4,n),first=new Float64Array(n),t4=new Float64Array(n),rel=new Float64Array(n),sum=new Float64Array(n),pts=new Float64Array(n),key=new Float64Array(n),ord=[...Array(n).keys()];\n  for(let it=0;it<N;it++){\n    pts.set(base);\n    for(let i=0;i<m;i++){const u=rnd();if(u<FW[i])pts[FH[i]]+=3;else if(u<FD[i]){pts[FH[i]]++;pts[FA[i]]++}else pts[FA[i]]+=3}\n    for(let i=0;i<n;i++){key[i]=pts[i]*1e4+gd[i]+rnd()*0.5;sum[i]+=pts[i]}\n    for(let i=1;i<n;i++){const v=ord[i],kv=key[v];let j=i-1;while(j>=0&&key[ord[j]]<kv){ord[j+1]=ord[j];j--}ord[j+1]=v}\n    first[ord[0]]++;for(let j=0;j<top;j++)t4[ord[j]]++;for(let j=n-R;j<n;j++)rel[ord[j]]++;\n  }\n  const names={};r.teams.forEach(t=>names[t.id]=t.name);\n  return ids.map((id,i)=>({id,name:names[id]||'',pts:sum[i]/N,first:first[i]/N,top4:t4[i]/N,rel:rel[i]/N})).sort((a,b)=>b.pts-a.pts);\n}\nfunction simHTML(r,k){\n  const N=10000,rows=simSeason(r,k,N),R=RELEG[k]||3;\n  const pc=x=>x===0?'<span class=\"muted\">–</span>':x<0.005?'<1%':x>0.995&&x<1?'>99%':Math.round(x*100)+'%';\n  const hl=(x,c)=>'<td style=\"'+(x>=0.5?'font-weight:700;color:'+c:'')+'\">'+pc(x)+'</td>';\n  let h='<div class=\"card\"><h3>'+L('赛季模拟','Season simulation')+' <span>'+L('剩余 '+r.fix.length+' 场模拟 1 万次',LF('{0} fixtures left, 10,000 runs',[r.fix.length]))+'</span></h3><div class=\"scroll\"><table><tr><th>#</th><th class=\"l\">'+T('球队')+'</th><th>'+L('预计积分','Avg pts')+'</th><th>'+L('夺冠','Title')+'</th><th>'+L('前四','Top 4')+'</th><th>'+L('降级','Releg.')+'</th></tr>'+\n    rows.map((t,i)=>'<tr><td class=\"rk\">'+(i+1)+'</td><td class=\"tn\"><a href=\"#/t/'+t.id+'?league='+k+'&tab=power\">'+logo(t.id)+'<span>'+esc(TN(t.name))+'</span></a></td><td><b>'+Math.round(t.pts)+'</b></td>'+hl(t.first,'#16a34a')+hl(t.top4,'#16a34a')+hl(t.rel,'#dc2626')+'</tr>').join('')+'</table></div>';\n  h+='<div class=\"legend\">'+L('按每场的胜平负概率把剩下的比赛随机踢 1 万遍，统计每队拿冠军、进前四、降级的次数占比。积分相同时先比现有净胜球。「降级」只算直接降级的后 '+R+' 名'+(R===2?'，第 16 名的保级附加赛没有算进去':'')+'。「–」表示 1 万次里一次都没发生。',LF('Each remaining match is played out 10,000 times using its win/draw/loss chances; the table shows how often each team wins the title, finishes top 4 or is relegated. Ties are split by current goal difference. Relegation counts the bottom {0} direct places{1}. \"–\" means it never happened in 10,000 runs.',[R,R===2?E(' (the 16th-place playoff is not included)'):'']))+'</div></div>';\n  return h;\n}\n// ---------- why points differ from the rating ----------\n// Replays the played matches from the model itself many times, refits it each time exactly like the server does,\n// and records each team's points minus rating points: how big a gap chance alone produces.\nfunction gapFit(ms,k){const T={};const t=id=>T[id]??={n:0,gf:0,ga:0,att:1,def:1};let H=0,A=0;\n  let W=0;for(const m of ms){const q=m[4]??1;H+=q*m[2];A+=q*m[3];W+=q;const h=t(m[0]),a=t(m[1]);h.gf+=q*m[2];h.ga+=q*m[3];a.gf+=q*m[3];a.ga+=q*m[2]}\n  W=W||1;H=Math.max(.3,H/W);A=Math.max(.3,A/W);const L=Object.values(T);\n  for(let i=0;i<40;i++){for(const x of L)x.ea=x.ed=0;for(const m of ms){const q=m[4]??1,h=T[m[0]],a=T[m[1]];h.ea+=q*H*a.def;a.ea+=q*A*h.def;h.ed+=q*A*a.att;a.ed+=q*H*h.att}\n    for(const x of L){x.att=(x.gf+k)/(x.ea+k);x.def=(x.ga+k)/(x.ed+k)}const ma=L.reduce((s,x)=>s+x.att,0)/L.length,md=L.reduce((s,x)=>s+x.def,0)/L.length;for(const x of L){x.att/=ma;x.def/=md}}\n  return{H,A,T}}\nfunction gapPois(l){const p=[];let f=Math.exp(-l);for(let i=0;i<=10;i++){p.push(f);f*=l/(i+1)}return p}\nfunction gapWDL(lh,la){const ph=gapPois(lh),pa=gapPois(la);let w=0,d=0,l=0;for(let i=0;i<11;i++)for(let j=0;j<11;j++){const p=ph[i]*pa[j];if(i>j)w+=p;else if(i===j)d+=p;else l+=p}const s=w+d+l;return[w/s,d/s,l/s]}\nfunction gapSim(D,N){\n  const mo=D.model,fx=D.matches.map(m=>[m.h,m.a]),lam=fx.map(([h,a])=>{const x=mo.T[h]||[1,1],y=mo.T[a]||[1,1];return[mo.H*x[0]*y[1],mo.A*y[0]*x[1]]});\n  let s=4242;const rnd=()=>{s=(s+0x6D2B79F5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296};\n  const pois=l=>{const L0=Math.exp(-l);let k=0,p=rnd();while(p>L0){k++;p*=rnd()}return k};\n  // with an xG blend the fit also sees xG: draw each side's chances around its expected goals, then goals from the chances\n  const gam=l=>{let g=0;for(let i=0;i<4;i++)g-=Math.log(1-rnd());return l*g/4};\n  const out={};const ids=Object.keys(mo.T);ids.forEach(id=>out[id]=[]);const mx=[];\n  for(let it=0;it<N;it++){\n    const ms=fx.map(([h,a],i)=>{let[lh,la]=lam[i];let xh=lh,xa=la;if(mo.w){xh=gam(lh);xa=gam(la)}const hg=pois(mo.w?xh:lh),ag=pois(mo.w?xa:la);return[h,a,hg,ag,(1-mo.w)*hg+mo.w*xh,(1-mo.w)*ag+mo.w*xa]});\n    const M=gapFit(ms.map(m=>[m[0],m[1],m[4],m[5]]).concat((mo.pm||[]).map(p=>[p[0],p[1],p[2],p[3],mo.wp])),mo.k),g={};\n    for(const m of ms){const x=M.T[m[0]],y=M.T[m[1]],p=gapWDL(M.H*x.att*y.def,M.A*y.att*x.def),r=m[2]>m[3]?0:m[2]===m[3]?1:2;\n      (g[m[0]]??=[0])[0]+=[3,1,0][r]-(3*p[0]+p[1]);(g[m[1]]??=[0])[0]+=[0,1,3][r]-(3*p[2]+p[1])}\n    let big=0;for(const id of ids){const v=g[id]?g[id][0]:0;out[id].push(v);big=Math.max(big,Math.abs(v))}mx.push(big)}\n  const all=[].concat(...Object.values(out)),sd=Math.sqrt(all.reduce((a,x)=>a+x*x,0)/(all.length||1));\n  return{N,sd,out,mx,all}}\nfunction gapRare(S,id,d){const v=S.out[id]||[];if(!v.length)return null;return v.filter(x=>d>=0?x>=d-1e-9:x<=d+1e-9).length/v.length}\nconst gapPc=x=>x==null?'–':x===0?'<0.3%':x<0.01?'<1%':Math.round(x*100)+'%';\nfunction gapSimHTML(D,S,t){\n  const n=D.teams.length,d=t?t.diff:null,thr=Math.max(3,Math.abs(D.teams[0].diff),Math.abs(D.teams[n-1].diff));\n  const actual=D.teams.filter(x=>Math.abs(x.diff)>=5).length,exp5=S.all.filter(x=>Math.abs(x)>=5).length/S.N;\n  const anyBig=S.mx.filter(x=>x>=thr-1e-9).length/S.N;\n  let h=L('把这 '+D.n+' 场比赛按模型自己的概率重踢 '+S.N+' 遍（每遍都重新算实力，和真实计算方式一样），只靠运气产生的差值：',LF('The {0} matches were replayed {1} times from the model\\'s own chances (ratings refitted each time, exactly as for real), so all gaps there come from chance alone:',[D.n,S.N]))+\n    '<br>· '+L('一般球队的差值在 ±'+(1.645*S.sd).toFixed(1)+' 分以内（九成的情况）',LF('A typical gap stays within ±{0} points (90% of cases)',[(1.645*S.sd).toFixed(1)]))+\n    '<br>· '+L('|差值| ≥ 5 分的球队，平均每次 '+exp5.toFixed(1)+' 支；这个联赛现在实际有 '+actual+' 支',LF('Teams with a gap of 5+ points: {0} per replay on average; this league has {1} now',[exp5.toFixed(1),actual]));\n  if(t){const p=gapRare(S,t.id,d);h+='<br>· <b>'+esc(TN(t.name||''))+'</b> '+L((d>=0?'多拿':'少拿')+' '+Math.abs(d).toFixed(1)+' 分：只靠运气达到这个程度的概率约 '+gapPc(p),LF('{0}{1}: chance alone gets this far in about {2} of replays',[d>=0?'+':'',d.toFixed(1),gapPc(p)]))+\n    (p!=null&&p<0.05?L('，很少见。这说明不能只说「运气」：下面列出了具体是哪些比赛、哪些因素换来的这些分。',' — rare, so \"luck\" alone is not an answer; the matches and factors are listed below.'):L('，在正常的运气范围内。',' — within normal luck.'))}\n  h+='<br>· '+L('全联赛至少一支球队差值达到 '+thr.toFixed(1)+' 分的概率：'+gapPc(anyBig),LF('Chance that at least one team reaches {0}: {1}',[thr.toFixed(1),gapPc(anyBig)]));\n  return h}\nfunction gapMatchRow(D,m,id,nm){\n  const h=m.h===id,i=h?0:1,o=1-i,gf=h?m.hg:m.ag,ga=h?m.ag:m.hg,P=gf>ga?3:gf===ga?1:0;\n  const q=m.wf,pw=q?(h?q[0]:q[2]):null,e=q?3*pw+q[1]:null,x=q?P-e:null;\n  const ch=[],c=(t,bad)=>ch.push('<span class=\"pill\" style=\"'+(bad?'background:#fdecea;color:#c2412d':'')+'\">'+t+'</span>');\n  if(gf>ga&&gf-ga===1)c(L('一球小胜','Won by 1'));if(ga>gf&&ga-gf===1)c(L('一球惜败','Lost by 1'),1);\n  if(m.late){const P0=m.late[i]>m.late[o]?3:m.late[i]===m.late[o]?1:0;if(P!==P0)c(L(D.late+\"' 后进球 \"+(P>P0?'+':'')+(P-P0)+' 分',LF('Goals from {0}\\': {1}{2} pts',[D.late,P>P0?'+':'',P-P0])),P<P0)}\n  if(m.pen[i])c(L('点球进 '+m.pen[i],LF('Pen scored {0}',[m.pen[i]])));if(m.pen[o])c(L('被罚进点球 '+m.pen[o],LF('Pen conceded {0}',[m.pen[o]])),1);\n  if(m.pm[o])c(L('对手罚丢点球','Opp. missed pen'));if(m.pm[i])c(L('罚丢点球','Missed pen'),1);\n  for(const r of m.red){const mn=r[1]==null?'':' '+Math.floor(r[1])+(r[1]%1?\"+\"+Math.round(r[1]%1*100):'')+\"'\";if(r[0]===o)c(L('对手红牌','Opp. red')+mn);else c(L('本队红牌','Own red')+mn,1)}\n  if(m.og[i])c(L('对手乌龙 '+m.og[i],LF('Opp. own goal {0}',[m.og[i]])));\n  if(m.cp){const cw=h?m.cp[0]:m.cp[2],cl=h?m.cp[2]:m.cp[0];if(P===3&&cw<0.4)c(L('机会不占优仍赢','Won without the better chances'));if(P===0&&cl<0.4)c(L('机会占优却输','Lost despite better chances'),1)}\n  const so=m.sot[0]!=null?m.sot[i]+'-'+m.sot[o]:'–',sh=m.s[0]!=null?m.s[i]+'-'+m.s[o]:'–',cx=m.cx?(m.cx[i].toFixed(1)+'-'+m.cx[o].toFixed(1)):'–';\n  const ce=m.cp?(3*(h?m.cp[0]:m.cp[2])+m.cp[1]):null;\n  return '<tr><td class=\"l\" style=\"white-space:normal;min-width:120px;max-width:160px;line-height:1.6\"><a href=\"#/m/'+m.id+'\">'+md(m.d)+' '+(h?L('主','H'):(LANG==='es'?'V':L('客','A')))+' '+esc(TN(nm))+'</a><div>'+ch.join('')+'</div></td><td><a href=\"#/m/'+m.id+'\"><b style=\"color:'+(P===3?'var(--win)':P===0?'var(--lose)':'var(--draw)')+'\">'+gf+'-'+ga+'</b></a></td><td style=\"'+(x==null?'':x>=0.5?'color:#16a34a;font-weight:700':x<=-0.5?'color:#dc2626;font-weight:700':'')+'\">'+(x==null?'–':(x>0?'+':'')+x.toFixed(1))+'</td><td>'+(q?Math.round(pw*100)+'%':'–')+(m.pre?'<br><span class=\"muted\">'+L('记录 ','saved ')+Math.round((h?m.pre[0]:m.pre[2])*100)+'%</span>':'')+'</td><td>'+(q?e.toFixed(1):'–')+'</td><td>'+sh+'<br><span class=\"muted\">'+so+'</span></td><td>'+cx+(ce!=null?'<br><span class=\"muted\">'+ce.toFixed(1)+'</span>':'')+'</td></tr>'}\nfunction gapTeamHTML(D,t,k,q){\n  const N=D.norms;\n  const names={};for(const x of D.teams)names[x.id]=x.name;\n  const ms=D.matches.filter(m=>m.h===t.id||m.a===t.id);\n  const sg=x=>(x>0?'+':'')+(+x).toFixed(1),pc=x=>x==null?'–':Math.round(x*100)+'%',pg=(x,n)=>n?(x/n).toFixed(1):'–';\n  const xgAll=t.nX>=t.gp*0.8&&t.nX>0,src=xgAll?'xG':L('射正','shots on target');\n  const lines=[];\n  lines.push(L('按实力，这 '+t.gp+' 场应得 <b>'+t.xpts.toFixed(1)+'</b> 分，实际 <b>'+t.pts+'</b> 分（'+sg(t.diff)+'）。',LF('On ratings, these {0} matches were worth <b>{1}</b> points; the team has <b>{2}</b> ({3}).',[t.gp,t.xpts.toFixed(1),t.pts,sg(t.diff)])));\n  if(t.wf&&t.wf.n)lines.push(L('只用每场比赛<b>之前</b>的数据来预测（不看这场和之后的结果）：其中 '+t.wf.n+' 场赛前应得 <b>'+t.wf.xpts.toFixed(1)+'</b> 分，实际 <b>'+t.wf.pts+'</b> 分（'+sg(t.wf.diff)+'）。'+(t.wf.n<t.gp?'前 '+(t.gp-t.wf.n)+' 场之前比赛太少，没有预测。':''),LF('Predicting each match only from matches played <b>before</b> it: over {0} matches the pre-match expectation was <b>{1}</b>, actual <b>{2}</b> ({3}).{4}',[t.wf.n,t.wf.xpts.toFixed(1),t.wf.pts,sg(t.wf.diff),t.wf.n<t.gp?LF(' The first {0} had too little data to predict.',[t.gp-t.wf.n]):''])));\n  if(t.xc!=null){const dd=t.xc-t.xpts;lines.push(L('只看每场创造和放出的机会（'+src+'），应得 <b>'+t.xc.toFixed(1)+'</b> 分',LF('Going only by the chances created and allowed in each match ({0}), the points due are <b>{1}</b>',[src,t.xc.toFixed(1)]))+\n    (Math.abs(dd)<1.5?L('，和实力分基本一致：评分并没有漏看这队踢得好的地方，多出的分不是靠多创造机会换来的。','. That matches the rating, so the rating is not missing how well the team plays; the extra points did not come from creating more.'):\n     dd>0?L('，比实力分高 '+dd.toFixed(1)+'：这队实际踢得比评分认为的更好，评分可能低估了它（比赛越多会越准）。',LF(', {0} above the rating: the team has played better than its rating says, so it may be underrated (this corrects as matches add up).',[dd.toFixed(1)])):\n     L('，比实力分低 '+(-dd).toFixed(1)+'：按机会算，这队的表现其实还不如实力分。',LF(', {0} below the rating: on chances the team has been worse than its rating.',[(-dd).toFixed(1)]))))}\n  if(Math.abs(t.shrink)>=0.5)lines.push(L('其中约 '+sg(t.shrink)+' 分来自模型的谨慎：为了让预测更稳，模型会参考上赛季的表现，并把每队实力往联赛平均拉一点。',LF('About {0} of it comes from the model\\'s caution: to predict more reliably it also weighs last season and pulls every team a little toward average.',[sg(t.shrink)])));\n  const w1=t.one[0],d1=t.one[1],l1=t.one[2],close=w1+d1+l1;\n  if(close)lines.push(L('相差一球以内的比赛 '+close+' 场：<b>'+w1+' 胜 '+d1+' 平 '+l1+' 负</b>。这类比赛结果最接近抛硬币，长期战绩通常会回到五五开附近。',LF('{0} matches within one goal: <b>W{1} D{2} L{3}</b>. These are closest to a coin flip and records in them tend to even out.',[close,w1,d1,l1])));\n  const fa=xgAll?t.gAboveX:t.gAbove,sv=xgAll?(t.nOT>=t.gp*0.8?t.keepOT:t.gSavedX):t.gSaved;\n  if(xgAll&&t.nOT>=t.gp*0.8)lines.push(L('射门：机会值 '+t.xgf.toFixed(1)+' 球（xG），实际进 '+(t.gf-t.ogf)+' 球（'+sg(fa)+'）。门将：对手射正的质量值 '+t.ota.toFixed(1)+' 球（xGOT），实际只丢 '+(t.ga-t.oga)+' 球，门将多扑出约 <b>'+sg(sv)+'</b> 球。',LF('Shooting: chances worth {0} xG, {1} scored ({2}). Keeper: shots on target faced worth {3} (xGOT), {4} conceded, so about <b>{5}</b> saved above average.',[t.xgf.toFixed(1),t.gf-t.ogf,sg(fa),t.ota.toFixed(1),t.ga-t.oga,sg(sv)])));\n  else if(fa!=null)lines.push(L('射门转化：比'+(xgAll?' xG ':'联赛平均转化率')+'多进 <b>'+sg(fa)+'</b> 球；门将和防守：比'+(xgAll?'对手 xG':'按对手射正的联赛平均')+'少丢 <b>'+sg(sv)+'</b> 球。',LF('Finishing: <b>{0}</b> goals vs {1}; keeping: <b>{2}</b> goals saved vs {3}.',[sg(fa),xgAll?E('xG'):E('the league conversion rate'),sg(sv),xgAll?E('opponents\\' xG'):E('the league rate on shots on target faced')])));\n  if(fa!=null&&close){const tot=fa+sv;if(tot>=1.5&&w1>=l1+3)lines.push(L('关键在于这多出来的约 '+tot.toFixed(1)+' 球大多落在一球比赛里：1-0、2-1 这种比赛，多进一球或少丢一球就是 2 分左右的差别，所以几个球就能换来很多分。',LF('The key: these ~{0} extra goals mostly landed in one-goal games, where a single goal is worth about 2 points, so a few goals bought many points.',[tot.toFixed(1)])));\n    else if(tot<=-1.5&&l1>=w1+3)lines.push(L('关键在于少进 / 多丢的约 '+(-tot).toFixed(1)+' 球大多落在一球比赛里，一个球就是 2 分左右的差别。',LF('The key: the ~{0} goals missing mostly fell in one-goal games, where one goal is worth about 2 points.',[(-tot).toFixed(1)])))}\n  if(xgAll&&N.spPg!=null)lines.push(L('定位球：场均定位球 xG '+pg(t.spf,t.nX)+'（联赛平均 '+N.spPg+'），被定位球 xG '+pg(t.spa,t.nX)+'。',LF('Set pieces: {0} set-play xG per game (league {1}), {2} against.',[pg(t.spf,t.nX),N.spPg,pg(t.spa,t.nX)])));\n  const ex=[];if(t.late)ex.push(L(D.late+\"' 后的进球净\"+(t.late>0?'多拿':'少拿')+' '+Math.abs(t.late)+' 分',LF('goals from {0}\\' on: {1}{2} pts',[D.late,t.late>0?'+':'',t.late])));\n  if(t.pen[0]||t.pen[1])ex.push(L('点球 进 '+t.pen[0]+' / 被进 '+t.pen[1],LF('penalties {0} for / {1} against',[t.pen[0],t.pen[1]])));\n  if(t.pm[1])ex.push(L('对手罚丢点球 '+t.pm[1]+' 次',LF('opponents missed {0} pen(s)',[t.pm[1]])));\n  if(t.red[0]||t.red[1])ex.push(L('对手红牌 '+t.red[0]+' 张 / 本队 '+t.red[1]+' 张',LF('red cards: opponents {0}, own {1}',[t.red[0],t.red[1]])));\n  if(t.ogf)ex.push(L('对手乌龙 '+t.ogf+' 个',LF('opponents\\' own goals {0}',[t.ogf])));\n  if(ex.length)lines.push(L('其他：','Other: ')+ex.join(L('；','; '))+L('。','.'));\n  // evidence vs league norms\n  const row=(a,b,c,note)=>'<tr><td class=\"l\" style=\"white-space:normal\">'+a+(note?'<div class=\"muted\">'+note+'</div>':'')+'</td><td><b>'+b+'</b></td><td>'+c+'</td></tr>';\n  let ev='<div class=\"scroll\"><table class=\"pv gapev\"><tr><td class=\"l\">'+L('指标','Measure')+'</td><td>'+esc(TN(t.name||''))+'</td><td>'+L('联赛平均','League')+'</td></tr>'+\n    row(L('场均射门 / 被射门','Shots for / against pg'),pg(t.sh,t.nS)+' / '+pg(t.sha,t.nS),N.shPg??'–',L('机会多少','Volume'))+\n    row(L('场均射正 / 被射正','On target for / against pg'),pg(t.sot,t.nS)+' / '+pg(t.sota,t.nS),N.sotPg??'–','')+\n    (t.nX?row('xG / '+L('被 xG','xG against')+L('（场均）',' pg'),pg(t.xgf,t.nX)+' / '+pg(t.xga,t.nX),N.xgPg??'–',L('机会质量，公认的「应进球数」','Chance quality (expected goals)'))+\n      row(L('定位球 xG / 被定位球 xG（场均）','Set-play xG for / against pg'),pg(t.spf,t.nX)+' / '+pg(t.spa,t.nX),N.spPg??'–',L('角球、任意球等定位球创造的机会','Chances from corners, free kicks etc.')):'')+\n    (t.nOT?row(L('门将多扑出（对手 xGOT − 失球）','Keeper: goals saved vs xGOT'),sg(t.keepOT),'0',L('正数说明门将扑出了比平均更多的球','Positive = keeper saved more than average')):'')+\n    row(L('射正转化率','Goals per shot on target'),pc(t.conv),pc(N.conv),L('明显高于平均多半难持续','Far above average rarely lasts'))+\n    row(L('门将扑救率','Save rate'),pc(t.save),pc(N.conv==null?null:1-N.conv),L('同上，常随时间回落','Same; usually drifts back'))+\n    row('PDO',t.conv!=null&&t.save!=null?Math.round((t.conv+t.save)*100):'–',100,L('转化率 + 扑救率，常用的运气指标，长期会回到 100','Conversion + save rate, a common luck gauge; tends to 100'))+\n    row(L('一球以内 胜-平-负','Within 1 goal W-D-L'),w1+'-'+d1+'-'+l1,pc(N.one)+L(' 的比赛',' of games'),L('接近抛硬币','Close to coin flips'))+\n    '</table></div>';\n  // matches, most extra points first\n  const pts=m=>{if(!m.wf)return -99;const h=m.h===t.id,gf=h?m.hg:m.ag,ga=h?m.ag:m.hg;return(gf>ga?3:gf===ga?1:0)-(3*(h?m.wf[0]:m.wf[2])+m.wf[1])};\n  const list=ms.slice().sort((a,b)=>pts(b)-pts(a));\n  const tb='<div class=\"scroll\"><table class=\"pv gapms\"><tr><td class=\"l\">'+L('比赛（按多拿的分排序）','Match (most extra points first)')+'</td><td>'+L('比分','Score')+'</td><td>'+L('多拿','+/-')+'</td><td>'+L('赛前<br>胜率','Win %')+'</td><td>'+L('应得','xPts')+'</td><td>'+L('射门<br>射正','Shots<br>on tgt')+'</td><td>'+(xgAll?'xG':L('机会','Chances'))+'<br>'+L('机会应得','xPts')+'</td></tr>'+\n    list.map(m=>gapMatchRow(D,m,t.id,names[m.h===t.id?m.a:m.h]||'')).join('')+'</table></div>';\n  return '<div class=\"card\" id=\"gap\"><h3>'+L('为什么','Why')+' '+esc(TN(t.name||''))+' '+L(t.diff>=0?'比实力多拿 '+t.diff.toFixed(1)+' 分':'比实力少拿 '+(-t.diff).toFixed(1)+' 分',LF('{0}{1} vs rating',[t.diff>=0?'+':'',t.diff.toFixed(1)]))+' <span><a href=\"'+esc(powerLink('#/l/'+k+'/power',q,'t',null))+'\">'+L('关闭','Close')+' ✕</a></span></h3>'+\n    '<div style=\"padding:8px 12px;line-height:1.7\">'+lines.map(x=>'· '+x).join('<br>')+'<div id=\"gapsimT\" class=\"muted\" style=\"margin-top:6px\">'+L('正在模拟运气范围…','Simulating the range of luck…')+'</div></div>'+ev+tb+\n    '<div class=\"legend\">'+L('「赛前胜率」「应得」「多拿」只用这场比赛之前已经踢完的比赛来算，不包含这场和之后的结果；开季时参考上赛季；「–」表示之前的比赛太少。「记录」是当时开赛前保存下来的预测（从现在起开始保存）。「机会」是双方的 '+src+(xgAll?'':'（射正 × 联赛平均转化率 '+pc(N.conv)+'）')+'，「机会应得」是按这些机会算的应得分（Understat 等网站用的同一方法）。红色标签是对本队不利的情况。',LF('Win %, xPts and +/- use only matches finished before that match (no later results); \"–\" means too little data then. \"saved\" is the prediction stored before kickoff (stored from now on). Chances are both sides\\' {0}{1}; the second figure is the points those chances were worth (the method sites like Understat use). Red tags went against the team.',[src,xgAll?'':LF(' (shots on target × league conversion {0})',[pc(N.conv)])]))+'</div></div>'}\nfunction gapLeagueHTML(D,k,q){\n  const sg=x=>(x>0?'+':'')+(+x).toFixed(1),dc=x=>x>=2?'color:#16a34a':x<=-2?'color:#dc2626':'';\n  return '<div class=\"card\"><h3>'+L('差值从哪来（全联赛）','Where the gaps come from')+'<span>'+L('点球队看逐场','Tap a team')+'</span></h3><div class=\"scroll\"><table><tr><th class=\"l\">'+T('球队')+'</th><th>'+L('差值','+/-')+'</th><th>'+L('比机会<br>多拿','vs<br>chances')+'</th><th>'+L('一球内<br>胜-平-负','≤1 goal<br>W-D-L')+'</th><th>PDO</th><th>'+L(D.late+\"'后\",LF('{0}\\'+',[D.late]))+'</th><th>'+L('点球<br>进-被进','Pens<br>F-A')+'</th><th>'+L('红牌<br>对手-本队','Reds<br>opp-own')+'</th></tr>'+\n    D.teams.map(t=>'<tr><td class=\"tn\"><a href=\"'+esc(powerLink('#/l/'+k+'/power',q,'t',t.id))+'\">'+logo(t.id)+'<span>'+esc(TN(t.name||''))+'</span></a></td><td style=\"'+dc(t.diff)+'\"><a href=\"'+esc(powerLink('#/l/'+k+'/power',q,'t',t.id))+'\"><b>'+sg(t.diff)+'</b></a></td><td style=\"'+(t.xc==null?'':dc(t.pts-t.xc))+'\">'+(t.xc==null?'–':sg(t.pts-t.xc))+'</td><td>'+t.one.join('-')+'</td><td>'+(t.conv!=null&&t.save!=null?Math.round((t.conv+t.save)*100):'–')+'</td><td>'+(t.late?sg(t.late).replace('.0',''):'0')+'</td><td>'+t.pen[0]+'-'+t.pen[1]+'</td><td>'+t.red[0]+'-'+t.red[1]+'</td></tr>').join('')+'</table></div>'+\n    '<div class=\"legend\">'+L('「比机会多拿」= 实际积分 − 按每场 xG / 射正算的应得分，越大说明越靠把握机会和门将。PDO = 射正转化率 + 扑救率，联赛平均 100，明显偏离通常会回归。「'+D.late+\"'后」是第 \"+D.late+' 分钟以后的进球让本队多拿（+）或丢掉（−）的分数。',LF('\"vs chances\" = points minus the points due on each match\\'s xG / shots on target; higher means more from finishing and goalkeeping. PDO = conversion + save rate, league average 100; big deviations usually regress. \"{0}\\'+\" is points won (+) or lost (−) by goals from the {1}th minute on.',[D.late,D.late]))+'</div>'+\n    xeNote(D.xgE)+'<div id=\"gapsim\" style=\"padding:8px 12px 12px;line-height:1.7;border-top:1px solid var(--line)\" class=\"muted\">'+L('正在模拟运气范围…','Simulating the range of luck…')+'</div></div>'}\nconst GAPS={};let GAPNOW=null;\n// the replay takes a moment, so it runs after the page is drawn and fills in its two placeholders\nfunction gapRun(){const g=GAPNOW;if(!g)return;setTimeout(()=>{try{const key=g.D.league+':'+g.D.n;const S=GAPS[key]||(GAPS[key]=gapSim(g.D,300));\n  const a=document.getElementById('gapsim');if(a)a.innerHTML=gapSimHTML(g.D,S,null);const b=document.getElementById('gapsimT');if(b&&g.t)b.innerHTML=gapSimHTML(g.D,S,g.t)}catch(e){}},30)}\nfunction predictionSampleNote(n) {\n  return n < 30 ? L('样本不足（'+n+' 场），仅供参考',LF('Small sample ({0} matches), for reference only',[n])) : '';\n}\n\nfunction predictionAccuracyHTML(audit) {\n  const caption = L('历史预测命中率','Historical prediction accuracy');\n  if (!audit) return '<div class=\"card\"><h3>'+caption+'</h3><div class=\"empty\">'+L('预测对账暂时无法加载','Prediction audit is temporarily unavailable')+'</div></div>';\n  const total = {n:0,model:0,table:0,modelBrierSum:0,tableBrierSum:0,baseBrierSum:0};\n  const score = (sum,n) => n && Number.isFinite(sum) ? (sum/n).toFixed(4) : '—';\n  const rate = (hits,n) => n ? (100*hits/n).toFixed(1)+'%' : '—';\n  const row = (label,s,showNote=true) => '<tr><th scope=\"row\" class=\"l\">'+esc(label)+'</th><td>'+s.n+'</td><td>'+rate(s.model,s.n)+'</td><td>'+rate(s.table,s.n)+'</td>'+\n    '<td>'+score(s.modelBrierSum,s.n)+'</td><td>'+score(s.tableBrierSum,s.n)+'</td><td>'+score(s.baseBrierSum,s.n)+'</td><td class=\"l\">'+(showNote?predictionSampleNote(s.n):'')+'</td></tr>';\n  const leagues = Object.entries(audit.leagues).map(([key,s]) => {\n    for (const field of Object.keys(total)) total[field]+=s[field];\n    return row(LZ[key]||key,s);\n  });\n  return '<div class=\"card\"><h3>'+caption+' <span><a href=\"#/record\">'+L('完整战绩 · 对比赔率 ›','Full record vs odds ›')+'</a></span></h3><div class=\"scroll\"><table><thead><tr><th rowspan=\"2\" class=\"l\">'+L('联赛','League')+'</th><th rowspan=\"2\">'+T('比赛')+'</th><th colspan=\"2\">'+L('命中率','Accuracy')+'</th><th colspan=\"3\">'+L('Brier 分数 ↓','Brier score ↓')+'</th><th rowspan=\"2\" class=\"l\">'+L('样本说明','Sample note')+'</th></tr><tr><th>'+L('模型胜平负','Model W/D/L')+'</th><th>'+L('按积分榜猜','Table pick')+'</th><th>'+L('模型','Model')+'</th><th>'+L('积分榜','Table')+'</th><th>'+L('基准线','Baseline')+'</th></tr></thead><tbody>'+\n    row(L('五大联赛合计','Top five leagues combined'),total,false)+leagues.join('')+'</tbody></table></div><div class=\"legend\">'+\n    L('Brier 分数衡量概率给得准不准，比命中率更稳定。取值 0–2，越低越好。积分榜猜法把选中的赛果赋为 100%。基准线按该联赛更早 UTC 比赛日的主胜、平、客胜比例计算，含往季；没有历史比赛时各取三分之一。','The Brier score measures how accurate the probabilities are and is more stable than hit rate. It ranges from 0 to 2. Lower is better. The table assigns 100% to its pick. The baseline uses this league’s home win, draw and away win frequencies on earlier UTC matchdays, including prior seasons. With no history, each gets one third.')+\n    '<br>'+L('回测参数用本赛季数据选定，命中率可能略偏高。','Backtest parameters were selected using this season’s data, so the hit rate may be slightly optimistic.')+\n    '<br>'+L('两种猜法统计同一批已完赛比赛，包括实时保存的预测，以及本赛季开始保存前的回测。英超、德甲、意甲、法甲的回测把进球和 xG 各计 50%，某场缺任一方 xG 时，该场只计进球；西甲只计进球。每次预测只用更早 UTC 比赛日的赛果，并按 0.4 权重计入上赛季进球。模型取概率最高的赛果，并列时按主胜、平、客胜的顺序取第一项。积分榜猜法按当季比赛日前的场均积分选胜方，未出赛按 1.35 分计算，同分选主队。平局计入命中率。','Both rates cover the same finished matches, combining live snapshots with walk-forward backtests from before recording began this season. England, Germany, Italy and France weight goals and xG equally, using goals alone for any match missing either xG value. Spain uses goals only. Each forecast uses results from earlier UTC matchdays and gives last season’s goals a weight of 0.4. The model picks the most likely outcome, breaking ties in home win, draw, away win order. The table picks the team with more points per game before that UTC matchday in the same season, using 1.35 for teams yet to play and picking the home side on ties. Draws count in the accuracy calculation.')+'</div></div>';\n}\n\nfunction predictionTeamHTML(matches,id) {\n  const pc = p => (p/10).toFixed(1)+'%';\n  const points = p => (p/1000).toFixed(3);\n  const signed = p => (p>0?'+':'')+points(p);\n  let actual=0, expected=0;\n  const rows=[];\n  for (const [match,kickoff,home,away,hn,an,hg,ag,[hw,d,aw],source] of matches) {\n    if (home!==id&&away!==id) continue;\n    const h=home===id, w=h?hw:aw, l=h?aw:hw, gf=h?hg:ag, ga=h?ag:hg;\n    const x=3*w+d, p=gf>ga?3:gf===ga?1:0;\n    actual+=p; expected+=x;\n    rows.push('<tr><td class=\"l\"><a href=\"#/m/'+encodeURIComponent(match)+'\">'+new Date(Date.parse(kickoff)+8*3600000).toISOString().slice(0,10)+'</a></td><td class=\"l\">'+esc(TN(h?an:hn))+' · '+(h?L('主','H'):(LANG==='es'?'V':L('客','A')))+'</td><td>'+pc(w)+'</td><td>'+pc(d)+'</td><td>'+pc(l)+'</td><td>'+points(x)+'</td><td>'+gf+':'+ga+'</td><td>'+p+'</td><td>'+signed(1000*p-x)+'</td><td>'+(source==='live'?L('实时保存','Saved live'):L('回测','Backtest'))+'</td></tr>');\n  }\n  if (!rows.length) return '<div class=\"empty\">'+L('暂无已完赛的赛前预测记录','No saved predictions for finished matches')+'</div>';\n  const headers=[L('日期（北京时间）','Date (UTC+8)'),T('对手'),T('胜'),T('平'),T('负'),L('应得分','Expected pts'),T('比分'),L('实得分','Actual pts'),L('差值','Difference'),L('来源','Source')];\n  const count=L('共 '+rows.length+' 场',rows.length+(rows.length===1?' match':' matches'));\n  return ('<div class=\"legend\">'+count+'</div>')+'<div class=\"scroll\"><table><thead><tr>'+headers.map((label,i)=>'<th scope=\"col\"'+(i<2?' class=\"l\"':'')+'>'+label+'</th>').join('')+'</tr></thead><tbody>'+rows.reverse().join('')+\n    '</tbody><tfoot><tr><th colspan=\"5\" class=\"l\">'+L('合计','Total')+' · '+rows.length+'</th><td><b>'+points(expected)+'</b></td><td></td><td><b>'+actual+'</b></td><td><b>'+signed(1000*actual-expected)+'</b></td><td></td></tr></tfoot></table></div>';\n}\n\nfunction powerLink(base,q,key,value){\n  const next=new URLSearchParams(q);\n  if(value)next.set(key,value);else next.delete(key);\n  const s=next.toString(); return base+(s?'?'+s:'');\n}\nfunction sosOrder(teams,key){\n  const field=({left:'sosLeft',next5:'sosNext5',played:'sosPlayed',opp:'oppLeft'})[key];\n  return teams.slice().sort((a,b)=>(field?((b[field]??-Infinity)-(a[field]??-Infinity)):0)||a.rank-b.rank);\n}\nconst sosNumber=x=>x==null?'—':(x>=0?'+':'')+x.toFixed(2);\nfunction sosChip(value,label){\n  const color=value>=0.30?'var(--lose)':value>0.05?'color-mix(in srgb,var(--lose) 55%,var(--draw))':value<=-0.30?'var(--win)':value< -0.05?'color-mix(in srgb,var(--win) 55%,var(--draw))':'var(--draw)';\n  return '<span class=\"sos-chip\" style=\"border-color:'+color+';background:color-mix(in srgb,'+color+' 15%,transparent)\" title=\"'+sosNumber(value)+'\">'+esc(label)+'</span>';\n}\nconst sosSmall=()=>L('比赛太少，暂不计算','Too few matches to calculate');\nfunction sosHTML(r,k,q){\n  const base='#/l/'+k+'/power', options=[['left',L('剩余难度','Remaining difficulty')],['next5',L('未来 5 场难度','Next five difficulty')],['played',L('已赛难度','Played difficulty')],['opp',L('对手平均实力','Opponent rating')],['rank',L('实力排名','Strength rank')]];\n  const key=options.some(o=>o[0]===q.get('sos'))?q.get('sos'):'left';\n  const title='<h3>'+L('剩余赛程难度','Remaining schedule difficulty')+'</h3>';\n  const note='<div class=\"legend\">'+L('用当前实力，在相同主客场下，对联赛平均队的预期积分减去对实际对手的预期积分。正数代表比平均难，单位为分/场。只算联赛，不考虑欧战赛程密度和伤病。','Using current ratings at the same venue, subtract expected points against the actual opponent from expected points against an average side. Positive means harder, in points per game. League only. European fixture congestion and injuries are excluded.')+'</div>';\n  if(r.matches<40)return '<div class=\"card\">'+title+'<div class=\"empty\">'+sosSmall()+'</div>'+note+'</div>';\n  const schedule=new Map(r.sosFixtures.map(f=>[f[0],f]));\n  const field={left:'sosLeft',next5:'sosNext5',played:'sosPlayed',opp:'oppLeft',rank:'ppg'}[key];\n  const label=key==='rank'?L('实力（分/场）','Rating (PPG)'):options.find(o=>o[0]===key)[1];\n  const heads=['#',T('球队'),label+' ▼',L('剩余场数','Left')];\n  if(key!=='opp')heads.push(options[3][1]);\n  if(key!=='left')heads.push(L('剩余难度（分/场）','Difficulty (pts/game)'));\n  heads.push(L('未来 5 场','Next five'),L('预测积分','Proj. points'));\n  const difficulty=x=>'<td style=\"color:var('+(x>0?'--lose':x<0?'--win':'--ink')+')\">'+sosNumber(x)+'</td>';\n  const rows=sosOrder(r.teams,key).map(t=>{\n    const chips=t.next5.map(([id,opp,home])=>sosChip(schedule.get(id)[home?7:8],Array.from(r.abbr[opp]||opp).slice(0,3).join('')+' '+(home?L('主','H'):(LANG==='es'?'V':L('客','A'))))).join('');\n    const link='#/t/'+t.id+'?league='+k+'&tab=power';\n    const opp='<td>'+(t.oppLeft?.toFixed(2)??'—')+'</td>';\n    const current=key==='rank'?'<td>'+t.ppg.toFixed(2)+'</td>':key==='opp'?opp:difficulty(t[field]);\n    return '<tr><td>'+t.rank+'</td><td class=\"tn\"><a href=\"'+link+'\">'+logo(t.id)+esc(TN(t.name))+'</a></td>'+current+'<td>'+t.left+'</td>'+(key==='opp'?'':opp)+(key==='left'?'':difficulty(t.sosLeft))+'<td>'+(chips||'—')+'</td><td>'+t.proj.toFixed(1)+'</td></tr>';\n  }).join('');\n  return '<div class=\"card\">'+title+'<label class=\"legend sos-control\">'+L('排序','Sort')+' <select onchange=\"location.hash=this.value\">'+options.map(([v,name])=>'<option value=\"'+esc(powerLink(base,q,'sos',v))+'\" '+(key===v?'selected':'')+'>'+name+'</option>').join('')+'</select></label><div class=\"scroll\"><table><tr>'+heads.map(x=>'<th>'+x+'</th>').join('')+'</tr>'+rows+'</table></div>'+note+'</div>';\n}\nfunction trendHTML(data,id,q){\n  const t=data.teams[id], metrics=['ppg','att','def'], labels=[L('实力','Rating'),L('进攻','Attack'),L('防守','Defence')];\n  if(!t)return '<div class=\"card empty\">'+L('暂无实力数据','No ratings yet')+'</div>';\n  const base='#/t/'+id, idx=Math.max(0,metrics.indexOf(q.get('m'))), vs=q.get('vs'), other=vs!==id&&Object.hasOwn(data.teams,vs)?data.teams[vs]:null;\n  const mean=idx?100:data.per,n=data.pts.length, series=[t,...(other?[other]:[])];\n  const vals=series.flatMap(s=>s.r.map(row=>row[idx])).concat(mean);\n  const pad=Math.max(idx?1:0.04,(Math.max(...vals)-Math.min(...vals))*0.14),lo=Math.min(...vals)-pad,hi=Math.max(...vals)+pad;\n  const x=i=>42+268*i/Math.max(1,n-1), y=v=>140-114*(v-lo)/(hi-lo), fmt=v=>idx?String(v):v.toFixed(2);\n  const date=i=>i?data.pts[i].d.slice(5).split('-').map(Number).join('/'):L('赛季前','Preseason');\n  const caption=i=>date(i)+' · '+series.map(s=>TN(s.name)+' '+fmt(s.r[i][idx])+' (#'+s.r[i][3]+')').join(' · ');\n  const colors=['var(--acc)','var(--lose)'];\n  const options=Object.entries(data.teams).filter(([k])=>k!==id).sort((a,b)=>TN(a[1].name).localeCompare(TN(b[1].name)));\n  const params=new URLSearchParams(q);params.set('league',data.league);params.set('m',metrics[idx]);\n  let svg='<svg viewBox=\"0 0 350 170\" style=\"width:100%;height:180px;color:var(--sub)\" aria-label=\"'+L('实力走势','Strength trend')+'\"><g font-size=\"10\" fill=\"currentColor\">';\n  svg+='<path d=\"M40 '+y(mean)+' H312\" fill=\"none\" stroke=\"currentColor\" stroke-dasharray=\"4 3\"/><text x=\"42\" y=\"'+(y(mean)-4)+'\">'+L('联赛平均','League average')+' '+fmt(mean)+'</text>';\n  for(const value of [hi,lo])svg+='<text x=\"36\" text-anchor=\"end\" y=\"'+y(value)+'\">'+(idx?Math.round(value):fmt(value))+'</text>';\n  for(const i of new Set([0,Math.round((n-1)/3),Math.round(2*(n-1)/3),n-1]))svg+='<text text-anchor=\"middle\" x=\"'+x(i)+'\" y=\"162\">'+date(i)+'</text>';\n  series.forEach((s,j)=>{svg+='<polyline fill=\"none\" stroke=\"'+colors[j]+'\" stroke-width=\"2\" points=\"'+s.r.map((row,i)=>x(i)+','+y(row[idx])).join(' ')+'\"/>'+s.r.map((row,i)=>'<circle cx=\"'+x(i)+'\" cy=\"'+y(row[idx])+'\" r=\"2\" fill=\"'+colors[j]+'\"/>').join('')});\n  for(let i=0;i<n;i++){\n    const a=i?(x(i-1)+x(i))/2:0,b=i===n-1?350:(x(i)+x(i+1))/2;\n    svg+='<rect x=\"'+a+'\" width=\"'+(b-a)+'\" height=\"170\" fill=\"transparent\" data-trend=\"'+esc(caption(i))+'\"><title>'+esc(caption(i))+'</title></rect>';\n  }\n  svg+='</g></svg>';\n  return '<div class=\"card\"><h3>'+L('实力走势 · 只算联赛','Strength trend · league only')+'</h3><div class=\"tabs\">'+metrics.map((m,i)=>'<a class=\"'+(idx===i?'on':'')+'\" href=\"'+esc(powerLink(base,params,'m',m))+'\">'+labels[i]+'</a>').join('')+'</div><label class=\"legend sos-control\">'+L('对比','Compare')+' <select onchange=\"location.hash=this.value\"><option value=\"'+esc(powerLink(base,params,'vs',null))+'\">'+L('无','None')+'</option>'+options.map(([k,s])=>'<option value=\"'+esc(powerLink(base,params,'vs',k))+'\" '+(other===s?'selected':'')+'>'+esc(TN(s.name))+'</option>').join('')+'</select></label><div class=\"legend\">'+series.map((s,j)=>'<b style=\"color:'+colors[j]+'\">━━</b> '+esc(TN(s.name))).join('　')+'</div>'+svg+'<div class=\"legend\" id=\"trend-readout\" aria-live=\"polite\">'+esc(caption(n-1))+'</div><div class=\"legend\">'+L('每个点只用到当时为止的比赛计算，不含之后的结果。展示的实力分统一按本赛季场均积分缩放。','Each point uses only matches played by that date. Displayed ratings share the current season’s points-per-game scale.')+'</div></div>';\n}\nfunction teamScheduleHTML(r,id){\n  const t=r.teams.find(t=>t.id===id), title='<div class=\"card\"><h3>'+L('剩余赛程 · 只算联赛','Remaining fixtures · league only')+'</h3>';\n  if(!t||r.matches<40)return title+'<div class=\"empty\">'+(r.matches<40?sosSmall():L('暂无数据','No data yet'))+'</div></div>';\n  const rank=sosOrder(r.teams,'left').findIndex(t=>t.id===id)+1,names=new Map(r.teams.map(t=>[t.id,t.name]));\n  const summary=L('剩余 '+t.left+' 场',LF('Remaining fixtures: {0}',[t.left]))+(t.left?L('，难度 '+sosNumber(t.sosLeft)+' 分/场，联赛第 '+rank+' 难',LF(' · {0} pts/game · #{1} hardest in league',[sosNumber(t.sosLeft),rank])):'');\n  const rows=r.sosFixtures.filter(f=>f[1]===id||f[2]===id).map(([,h,a,date,w,d,l,hd,ad])=>{\n    const home=h===id,opp=home?a:h,prob=(home?[w,d,l]:[l,d,w]).map(p=>Math.round(100*p)).join(' / ');\n    return '<tr><td>'+new Date(Date.parse(date)+8*3600000).toISOString().slice(0,10)+'</td><td>'+(home?L('主','H'):(LANG==='es'?'V':L('客','A')))+'</td><td>'+esc(TN(names.get(opp)||r.abbr[opp]||opp))+'</td><td>'+sosChip(home?hd:ad,sosNumber(home?hd:ad))+'</td><td>'+prob+'</td></tr>';\n  }).join('');\n  return title+'<div class=\"legend\">'+summary+'</div>'+(rows?'<div class=\"scroll\"><table><tr>'+[L('日期（北京时间）','Date (UTC+8)'),L('主/客','H/A'),L('对手','Opponent'),L('难度','Difficulty'),L('胜 / 平 / 负 (%)','Win / draw / loss (%)')].map(x=>'<th>'+x+'</th>').join('')+'</tr>'+rows+'</table></div>':'')+'</div>';\n}\n\n// the summary steps aside when the reader opened one team's detail\nconst sel0=q=>!!(q&&(q.get('t')||q.get('audit')));\nasync function powerHTML(k,q){\n  const [r,G,audit]=await Promise.all([api('/api/teamrating?league='+k,300e3),api('/api/teamluck?league='+k,300e3).catch(()=>null),api('/api/predictionaudit?league='+k,300e3).catch(()=>null)]);\n  const accuracy=(sel0(q)?'':leagueInsight(r,k))+predictionAccuracyHTML(audit);\n  const auditId=q&&q.get('audit');\n  const recordedTeams=new Set();\n  for(const m of audit?.matches||[]){recordedTeams.add(m[2]);recordedTeams.add(m[3])}\n  const auditTeam=recordedTeams.has(auditId)?r.teams.find(t=>t.id===auditId):null;\n  const sel=q&&q.get('t'),gt=G&&sel?G.teams.find(x=>x.id===sel):null;GAPNOW=G&&G.teams.length&&G.n>=20?{D:G,t:gt}:null;\n  if(!r.teams.length)return accuracy+sosHTML(r,k,q)+'<div class=\"card\"><div class=\"empty\">'+L('还没有已完赛的比赛','No finished matches yet')+'</div></div>';\n  const sg=x=>(x>0?'+':'')+x.toFixed(1);\n  const dc=x=>x>=2?'color:#16a34a':x<=-2?'color:#dc2626':'';\n  const ix=x=>'<span style=\"color:'+(x>=115?'#16a34a':x<=85?'#dc2626':'inherit')+'\">'+x+'</span>';\n  const powerURL='#/l/'+k+'/power';\n  let h=accuracy+(gt?gapTeamHTML(G,gt,k,q):'')+'<div class=\"card\"><h3>'+L('球队实力','Team strength')+' <span>'+(r.source==='blend'?L('按进球和 xG 各半估算','from goals and xG, half each'):L('按进球和失球估算','from goals scored and conceded'))+(r.prior?L('，参考上赛季',', with last season'):'')+'</span></h3><div class=\"scroll\"><table><tr><th>#</th><th class=\"l\">'+T('球队')+'</th><th>'+L('实力','Rating')+'</th><th>'+L('进攻','Att')+'</th><th>'+L('防守','Def')+'</th><th>'+T('分')+'</th><th>'+L('应得','xPts')+'</th><th>'+L('差值','+/-')+'</th><th>'+L('预测','Proj.')+'</th><th>'+L('预测对账','Prediction audit')+'</th></tr>'+\n    r.teams.map(t=>'<tr><td class=\"rk\">'+t.rank+'</td><td class=\"tn\"><a href=\"#/t/'+t.id+'?league='+k+'&tab=power\">'+logo(t.id)+'<span>'+esc(TN(t.name||''))+'</span></a></td><td><b>'+t.ppg.toFixed(2)+'</b></td><td>'+ix(t.att)+'</td><td>'+ix(t.def)+'</td><td>'+t.pts+'</td><td>'+t.xpts.toFixed(1)+'</td><td style=\"'+dc(t.diff)+'\">'+(G?'<a style=\"text-decoration:underline dotted\" href=\"'+esc(powerLink('#/l/'+k+'/power',q,'t',t.id))+'\">'+sg(t.diff)+'</a>':sg(t.diff))+'</td><td><b>'+Math.round(t.proj)+'</b></td><td>'+\n      (recordedTeams.has(t.id)?'<a style=\"text-decoration:underline dotted\" href=\"'+esc(powerLink(powerURL,q,'audit',t===auditTeam?null:t.id))+'\" aria-label=\"'+esc((t===auditTeam?L('收起','Close'):L('展开','Open'))+' '+TN(t.name||''))+'\" aria-expanded=\"'+(t===auditTeam)+'\"'+(t===auditTeam?' aria-controls=\"prediction-audit\"':'')+'>'+\n        (t===auditTeam?L('收起','Close'):L('展开','Open'))+'</a>':'—')+'</td></tr>'+\n      (audit&&t===auditTeam?'<tr><td colspan=\"10\" id=\"prediction-audit\">'+predictionTeamHTML(audit.matches,t.id)+'</td></tr>':'')).join('')+'</table></div>';\n  h+='<div class=\"legend\">'+L('「实力」是和一支联赛平均水平的球队交手时，预计每场能拿的分数（主客场各一半）。「进攻」「防守」以 100 为联赛平均，越高越好，已考虑对手强弱。「应得」是按实力算出的本赛季应得积分，「差值」为正表示比实力多拿了分，点「差值」可以看具体是哪几场、靠什么多拿的。「预测」是现有积分加上剩余 '+r.left+' 场比赛按实力算出的预计得分。',LF('“Rating” is expected points per game against a league-average side (half home, half away). “Att” and “Def” are indexed to 100 = league average, higher is better, adjusted for opponents. “xPts” is the points the ratings say a team should have; a positive “+/-” means more points than the ratings expect; tap it to see which matches and what produced them. “Proj.” is current points plus the expected points from the remaining {0} fixtures.',[r.left]))+'</div>'+(r.totals?'<div class=\"legend\">'+L('积分总量校验：全联赛预测总分 '+r.totals.proj+'，赛季最多可分配 '+r.totals.max+' 分（每场胜者 3 分，平局双方共 2 分）。实力已按本赛季实际平局率校准，全联赛平均每队每场 '+r.perGame.toFixed(2)+' 分。',LF('Points check: projected league total {0} of at most {1} available (3 per decisive game, 2 per draw). Ratings are calibrated to this season\\'s draw rate: {2} points per team per game on average.',[r.totals.proj,r.totals.max,r.perGame.toFixed(2)]))+'</div>':'')+(r.source==='blend'?xeNote(r.xgE):'')+'</div>';\n  h+=sosHTML(r,k,q);\n  if(r.fix&&r.fix.length)h+=simHTML(r,k);\n  if(GAPNOW)h+=gapLeagueHTML(G,k,q);\n  const b=r.backtest;\n  if(b){const pc=x=>Math.round(x*100)+'%';\n    h+='<div class=\"card\"><h3>'+L('准不准？','How accurate is it?')+'</h3><div style=\"padding:4px 12px 12px;line-height:1.7\">'+\n    L('用每一轮之前的比赛算实力，再预测这一轮，一共检验了 '+b.n+' 场：',LF('Ratings built only from earlier matches were used to predict each round, {0} matches in total:',[b.n]))+\n    '<br>· '+L('按实力预测，猜中胜平负 ','Strength model picked the right result in ')+'<b>'+pc(b.model.hit)+'</b>'+\n    '<br>· '+L('按积分榜高的球队赢来猜：','Picking the team higher in the table: ')+pc(b.table.hit)+\n    '<br>· '+L('只按主场胜率来猜：','Using home/draw/away base rates: ')+pc(b.base.hit)+\n    '<br><span class=\"muted\">'+L('足球本身随机性很大，五成左右的命中率已属正常。概率误差（对数损失）：实力 '+b.model.ll.toFixed(3)+'，积分榜 '+b.table.ll.toFixed(3)+'，主场胜率 '+b.base.ll.toFixed(3)+'，越低越好。',LF('Football is noisy, so around 50% is normal. Log loss (lower is better): model {0}, table {1}, base rates {2}.',[b.model.ll.toFixed(3),b.table.ll.toFixed(3),b.base.ll.toFixed(3)]))+'</span>'+(r.bt2&&r.bt2.blend?'<br><span class=\"muted\">'+L('另试了把 xG（射门质量）和进球各算一半：对数损失 '+r.bt2.blend.ll.toFixed(3)+'，只用进球 '+r.bt2.goals.ll.toFixed(3)+'。现在用的是'+(r.source==='blend'?'进球 + xG':'只用进球')+'（更准的那个）。'+(r.prior?'两种都参考了上赛季的 '+r.prior+' 场比赛（权重 '+r.priorW+'）。':''),LF('Also tried goals and xG half each: log loss {0} vs goals only {1}. In use: {2} (the more accurate one).{3}',[r.bt2.blend.ll.toFixed(3),r.bt2.goals.ll.toFixed(3),r.source==='blend'?E('goals + xG'):E('goals only'),r.prior?LF(' Both also weigh last season\\'s {0} matches (weight {1}).',[r.prior,r.priorW]):'']))+'</span>':'')+'</div></div>';}\n  return h;\n}\nasync function standingsHTML(k){\n  const s=await api('/api/standings?league='+k,300e3);\n  if(!s.groups.length||!s.groups.some(g=>g.rows.length))return ('<div class=\"card\"><div class=\"empty\">'+T('暂无积分榜')+'</div></div>');\n  return s.groups.map(g=>{\n    const notes={};g.rows.forEach(r=>{if(r.note)notes[r.note]=r.color});\n    return '<div class=\"card\">'+(s.groups.length>1||CUP(k)?'<h3>'+esc(g.name==='League Phase'?L('联赛阶段','League Phase'):g.name)+'</h3>':'')+('<div class=\"scroll\"><table><tr><th>#</th><th class=\"l\">'+T('球队')+'</th><th>'+T('赛')+'</th><th>'+T('胜')+'</th><th>'+T('平')+'</th><th>'+T('负')+'</th><th>'+T('进/失')+'</th><th>'+T('净')+'</th><th>'+T('分')+'</th></tr>')+\n    g.rows.map(r=>'<tr><td class=\"rk\"><i style=\"background:'+(r.color||'transparent')+'\"></i>'+(r.rank??'')+'</td><td class=\"tn\"><a href=\"#/t/'+r.id+'?league='+k+'\">'+logo(r.id)+'<span>'+esc(TN(r.name))+'</span></a></td><td>'+r.gp+'</td><td>'+r.w+'</td><td>'+r.d+'</td><td>'+r.l+'</td><td>'+r.gf+':'+r.ga+'</td><td>'+(r.gd>0?'+':'')+r.gd+'</td><td><b>'+r.pts+'</b></td></tr>').join('')+\n    '</table></div>'+(Object.keys(notes).length?'<div class=\"legend\">'+Object.entries(notes).map(([n,c])=>'<span><i style=\"background:'+c+'\"></i>'+esc(noteZh(n))+'</span>').join('')+'</div>':'')+'</div>'}).join('');\n}\nfunction noteZh(n){const m={'Champions League':(T('欧冠')),'Champions League qualifying':(T('欧冠资格赛')),'Europa League':(T('欧联')),'Europa League qualifying':(T('欧联资格赛')),'Conference League':(T('欧协联')),'Conference League qualifying':(T('欧协联资格赛')),'Relegation':(T('降级')),'Relegation playoff':(T('保级附加赛')),'Promotion':(T('升级')),'Round of 16':(T('直接进16强')),'Knockout Round Playoffs':(T('淘汰赛附加赛'))};return m[n]||n}\nfunction weekStart(d){const x=new Date(d);x.setHours(0,0,0,0);const w=(x.getDay()+6)%7;return addDays(x,-w)}\nasync function vFixtures(k,tabs,q){\n  const ws=q.get('w')?parseYmd(q.get('w')):weekStart(new Date());\n  const we=addDays(ws,7);\n  const [r,tr]=await Promise.all([api('/api/matches?league='+k+'&from='+encodeURIComponent(ws.toISOString())+'&to='+encodeURIComponent(we.toISOString())),CUP(k)?null:api('/api/teamrating?league='+k,300e3).catch(()=>null)]);\n  const fp={};if(tr&&tr.fix)for(const f of tr.fix)fp[f[0]]=f;const hash=location.hash;let AV=null;\n  const row=m=>{const f=!m.completed&&m.state==='pre'&&fp[String(m.id)];return matchRow(m)+(f?'<div class=\"mp\">'+(p=>'<b>'+zs(pickHead(m,p))+'</b>'+probBar(p[0],p[1],p[2],1)+availLine(m,AV))(vdAdj(m,tr,[f[3],f[4],Math.max(0,1-f[3]-f[4])],AV))+'</div>':'')};\n  const draw=()=>{\n  const pager='<div class=\"pager\"><button onclick=\"location.hash=\\'#/l/'+k+'/fixtures?w='+ymd(addDays(ws,-7))+('\\'\">‹ '+T('上周')+'</button><span>')+md(ws)+' – '+md(addDays(we,-1))+'</span><button onclick=\"location.hash=\\'#/l/'+k+'/fixtures?w='+ymd(we)+('\\'\">'+T('下周')+' ›</button></div>');\n  const days={};r.matches.forEach(m=>{const d=ymd(new Date(m.kickoff));(days[d]=days[d]||[]).push(m)});\n  const html=Object.keys(days).sort().map(d=>'<div class=\"card\"><h3>'+dayTitle(parseYmd(d))+(days[d][0]&&stageLabel(days[d][0])?'<span>'+stageLabel(days[d][0])+'</span>':'')+'</h3>'+days[d].map(row).join('')+'</div>').join('');\n  const any=Object.values(days).some(a=>a.some(m=>!m.completed&&m.state==='pre'&&fp[String(m.id)]));\n  app.innerHTML=tabs+pager+(html||('<div class=\"card\"><div class=\"empty\">'+T('这一周没有比赛')+'</div></div>'))+(any?'<div class=\"muted\" style=\"padding:0 4px 10px;font-size:12px\">'+L('色条是胜 / 平 / 负的概率，按两队实力估算，再扣掉停赛和连续缺阵的主力。点开比赛看为什么。','The bar shows win / draw / loss chances from team strength, adjusted for bans and regulars who have been missing. Open a match to see why.')+'</div>':'')};\n  draw();const pre=r.matches.filter(m=>!m.completed&&m.state==='pre'&&fp[String(m.id)]);if(pre.length)availOf(pre).then(A=>{if(location.hash===hash){AV=A;const y=scrollY;draw();window.scrollTo(0,y)}});\n}\nfunction buildTies(ms){\n  const by={};\n  for(const m of ms){const key=m.stage+'|'+[m.home_id,m.away_id].sort().join('-');(by[key]=by[key]||[]).push(m)}\n  const ties=Object.values(by).map(legs=>{\n    legs.sort((a,b)=>a.kickoff.localeCompare(b.kickoff));\n    const A={id:legs[0].home_id,name:legs[0].home_name},B={id:legs[0].away_id,name:legs[0].away_name};\n    let ga=0,gb=0,done=legs.every(l=>l.completed),so=null;\n    for(const l of legs){if(l.home_score==null)continue;const aHome=l.home_id===A.id;ga+=aHome?l.home_score:l.away_score;gb+=aHome?l.away_score:l.home_score;if(l.home_so!=null)so=aHome?[l.home_so,l.away_so]:[l.away_so,l.home_so]}\n    const need=legs[0].stage==='final'?1:2;let win=null;\n    if(done&&legs.length>=need){win=ga>gb?A.id:gb>ga?B.id:(so?(so[0]>so[1]?A.id:B.id):null)}\n    return{stage:legs[0].stage,A,B,ga,gb,so,win,legs,started:legs.some(l=>l.home_score!=null)};\n  });\n  return ties;\n}\nasync function vBracket(k,tabs,q){\n  const cur=seasonStart().getFullYear();const season=+(q.get('s')||cur);\n  const r=await api('/api/bracket?league='+k+'&season='+season,300e3);\n  const sel='<div class=\"tabs\">'+[cur,cur-1].map(s=>'<a class=\"'+(s===season?'on':'')+'\" href=\"#/l/'+k+'/bracket?s='+s+'\">'+s+'/'+String(s+1).slice(2)+(s===cur?(' '+T('本赛季')):'')+'</a>').join('')+'</div>';\n  const ties=buildTies(r.matches);\n  if(!ties.length){app.innerHTML=tabs+sel+'<div class=\"card\"><div class=\"empty\">'+(season===cur?(T('淘汰赛还没开始，联赛阶段结束后这里会生成对阵图。')+'<br>'+T('可以先看上赛季的对阵。')):(T('暂无数据')))+'</div></div>';return}\n  const stages=KO.filter(s=>ties.some(t=>t.stage===s));\n  const cols={};stages.forEach(s=>cols[s]=ties.filter(t=>t.stage===s));\n  for(let i=stages.length-2;i>=0;i--){const nxt=cols[stages[i+1]];const order=[];nxt.forEach(t=>order.push(t.A.id,t.B.id));\n    cols[stages[i]].sort((x,y)=>{const f=t=>{let a=order.indexOf(t.win||'');if(a<0)a=Math.min(...[order.indexOf(t.A.id),order.indexOf(t.B.id)].map(v=>v<0?999:v));return a};return f(x)-f(y)})}\n  const tieHTML=t=>{const row=(TM,g,s)=>'<div class=\"tr'+(t.win===TM.id?' win':'')+'\">'+logo(TM.id)+'<span><a href=\"#/t/'+TM.id+'?league='+k+'\">'+esc(TN(TM.name))+'</a></span><b>'+(t.started?g:'')+(t.so&&s!=null?' ('+s+')':'')+'</b></div>';\n    const legs=t.legs.map(l=>'<a href=\"#/m/'+l.id+'\">'+md(l.kickoff)+(l.home_score!=null?' '+esc(l.home_abbr)+' '+l.home_score+'-'+l.away_score+' '+esc(l.away_abbr):' '+hm(l.kickoff))+'</a>').join(' · ');\n    return '<div class=\"tie\">'+row(t.A,t.ga,t.so?t.so[0]:null)+row(t.B,t.gb,t.so?t.so[1]:null)+'<div class=\"legs\">'+legs+'</div></div>'};\n  app.innerHTML=tabs+sel+'<div class=\"card\"><div class=\"br\">'+stages.map(s=>'<div class=\"col\"><h4>'+STAGE[s]+'</h4><div class=\"ties\">'+cols[s].map(tieHTML).join('')+'</div></div>').join('')+('</div><div class=\"legend\">'+T('两回合比分为总比分，括号内为点球大战比分。点日期查看单场。')+'</div></div>');\n}\nasync function vMatch(id,q){\n  navOn('');setHead((T('比赛')),true);\n  app.innerHTML=('<div class=\"loading\">'+T('加载中')+'…</div>');\n  try{\n    const m=await api('/api/match/'+id,20e3);\n    setHead(m.home_abbr+' vs '+m.away_abbr,true);\n    const d=m.detail;const tab=q.get('tab')||(m.state==='pre'||m.completed?'verdict':'events');\n    const st=m.state==='pre'?dayTitle(new Date(m.kickoff))+' '+hm(m.kickoff):(m.completed?(T('完场')):esc(m.status));\n    const big=m.home_score!=null&&m.state!=='pre'?m.home_score+' - '+m.away_score:'vs';\n    const so=m.home_so!=null&&m.away_so!=null?('<div class=\"st\">'+T('点球大战')+' ')+m.home_so+' - '+m.away_so+'</div>':'';\n    let h='<div class=\"card mh\"><div class=\"lgname\"><a href=\"#/l/'+m.league+'/table\">'+(LZ[m.league]||'')+'</a>'+(stageLabel(m)?' · '+stageLabel(m):'')+(m.note&&!m.leg?' · '+esc(m.note):'')+'</div><div class=\"row\"><a class=\"tmb\" href=\"#/t/'+m.home_id+'?league='+m.league+'\">'+logo(m.home_id,1)+esc(TN(m.home_name))+'</a><div><div class=\"big\">'+big+'</div><div class=\"st\">'+st+'</div>'+so+'</div><a class=\"tmb\" href=\"#/t/'+m.away_id+'?league='+m.league+'\">'+logo(m.away_id,1)+esc(TN(m.away_name))+'</a></div>'+((d&&d.venue)||m.venue?'<div class=\"st\" style=\"margin-top:10px\">'+esc((d&&d.venue)||m.venue)+(m.state!=='pre'?' · '+dayTitle(new Date(m.kickoff))+' '+hm(m.kickoff):'')+'</div>':'')+'</div>';\n    const tabs=[...(m.state==='pre'||m.completed?[['verdict',L('结论','Verdict')]]:[]),['preview',L('赛前','Preview')],['events',(T('事件'))],...(m.completed&&m.xgt?[['xg',L('xG 走势','xG')]]:[]),...(m.completed?[['role',L('定位评估','Roles')]]:[]),['news',L('报道','Reports')],['lineup',(T('阵容'))],['stats',(T('技术统计'))],['players',(T('球员数据'))]];\n    h+='<div class=\"tabs\">'+tabs.map(([t,zh])=>'<a class=\"'+(t===tab?'on':'')+'\" href=\"#/m/'+id+'?tab='+t+'\">'+zh+'</a>').join('')+'</div>';\n    if(tab==='verdict'){const hash=location.hash;app.innerHTML=h+'<div class=\"loading\">'+T('加载中')+'…</div>';let c,PV=null;\n      if(m.completed)c=verdictHTML(m,await api('/api/verdict/'+id,30e3));\n      else{const [pv,D,rec]=await Promise.all([api('/api/preview/'+id,300e3),lgData(m.league),CUP(m.league)?null:api('/api/record',300e3).catch(()=>null)]);PV=pv;c=preVerdictHTML(m,pv,D,rec)}\n      if(location.hash===hash){app.innerHTML=h+c;if(PV)bindAtk(m,PV)}return}\n    if(tab==='preview'){app.innerHTML=h+'<div class=\"loading\">'+T('加载中')+'…</div>';const pv=await api('/api/preview/'+id,300e3);app.innerHTML=h+previewHTML(m,pv);return}\n    if(tab==='news'||tab==='role'){const hash=location.hash;app.innerHTML=h+'<div class=\"loading\">'+T('加载中')+'…</div>';\n      const [N,R]=await Promise.all([api('/api/news/'+id,300e3).catch(()=>({items:[],err:1})),tab==='role'?api('/api/role/'+id,60e3):null]);\n      if(tab==='news'){if(location.hash!==hash)return;app.innerHTML=h+newsHTML(m,N);return}if(location.hash!==hash)return;app.innerHTML=h+(q.get('p')?'':roleVerdictLine(m,R))+roleHTML(m,R,q,N);if(q.get('p'))document.getElementById('role-p')?.scrollIntoView({block:'start'});return}\n    if(!d||!d.teams||!d.teams.home){h+='<div class=\"card\"><div class=\"empty\">'+(m.state==='pre'?(T('首发名单通常在开赛前约 1 小时公布')):(T('暂无详细数据，稍后再来看看')))+'</div></div>';app.innerHTML=h;return}\n    if(tab==='events')h+=motmHTML(m,d)+eventsHTML(m,d);\n    else if(tab==='xg')h+=(m.xgt&&m.xgt.pts.length&&m.home_score!=null?vdCard(vdResult(m,{xg:m.xgt.tot,wdl:m.xgt.wdl},m.home_score>m.away_score?m.home_id:m.home_score<m.away_score?m.away_id:null,0),xgWho(m)):'')+xgHTML(m,m.xgt);\n    else if(tab==='lineup')h+=motmHTML(m,d)+lineupHTML(m,d)+(m.ratings?'<div class=\"legend\">'+RATE_NOTE()+'</div>':'');\n    else if(tab==='stats'){const hash=location.hash;const [A,B,vd]=m.completed?await Promise.all([api('/api/tactics/'+m.home_id,300e3).catch(()=>null),api('/api/tactics/'+m.away_id,300e3).catch(()=>null),api('/api/verdict/'+id,30e3).catch(()=>null)]):[null,null];if(location.hash!==hash)return;h+=statsVerdict(m,A,B,vd)+tacMatchHTML(m,A,B)+statsHTML(d)}\n    else h+=pstatsHTML(m,d);\n    app.innerHTML=h;\n  }catch(e){err(e)}\n}\nconst ROLE_V={\n  pulled:['warn','被拉离禁区','Pulled out of the box'],\n  deepok:['info','回撤更多，但禁区内拿球没少','Dropped deeper, box touches held up'],\n  teamstarved:['warn','全队很少进禁区，没球可接','Team rarely reached the box'],\n  notfound:['warn','球队进了禁区，但很少找他','Team reached the box but not him'],\n  chances:['good','机会明显多于平时','More chances than usual'],\n  wasteful:['bad','机会够，没把握住','Got the chances, didn\\'t finish'],\n  clinical:['good','把握超出预期','Finished above expectation'],\n  quiet:['info','整场参与少','Quiet game'],\n  normal:['mute','和平时差不多','About his usual'],\n  few:['mute','样本太少','Too few games to compare']};\nconst rchip=k=>{const v=ROLE_V[k];return v?'<span class=\"rlc '+v[0]+'\">'+L(v[1],v[2])+'</span>':''};\nconst f1=v=>v==null?'–':(+v).toFixed(1),f2=v=>v==null?'–':(+v).toFixed(2),pc=v=>v==null?'–':Math.round(v*100)+'%';\nfunction roleWhy(p,team){\n  const c=p.c,b=p.b,per=c.mins<88?L('（按 90 分钟折算）',' (per 90)'):'';const avg=(k,f)=>b[k]&&b[k].m!=null?f(b[k].m):'–';\n  const s=[];\n  for(const k of p.v){\n    if(k==='pulled')s.push(L('禁区外触球 '+f1(c.out*90/c.mins)+' 次'+per+'，平时 '+avg('out',f1)+'；禁区内触球 '+f1(c.tib*90/c.mins)+' 次，平时 '+avg('tib',f1)+(c.tibS!=null&&b.tibS&&b.tibS.m!=null?'；占全队禁区触球 '+pc(c.tibS)+'，平时 '+pc(b.tibS.m):'')+'。他被安排得离球门更远，禁区里的球也跟着少了。',LF('Touches outside the box {0}{1} vs usual {2}; in the box {3} vs {4}. He played further from goal and got less in the box.',[f1(c.out*90/c.mins),per,avg('out',f1),f1(c.tib*90/c.mins),avg('tib',f1)])));\n    else if(k==='deepok')s.push(L('禁区外触球 '+f1(c.out*90/c.mins)+' 次'+per+'，平时 '+avg('out',f1)+'，确实回撤更多；但禁区内触球 '+f1(c.tib*90/c.mins)+' 次，平时 '+avg('tib',f1)+'，没有因此少拿球。',LF('Outside-box touches {0}{1} vs usual {2}, but box touches {3} vs {4} held up.',[f1(c.out*90/c.mins),per,avg('out',f1),f1(c.tib*90/c.mins),avg('tib',f1)])));\n    else if(k==='teamstarved'){const t=team&&team.ttib;s.push(L('全队禁区内触球 '+(team?team.cur.ttib:'–')+' 次，平时 '+(t?f1(t.m):'–')+'；他禁区内触球 '+f1(c.tib*90/c.mins)+' 次'+per+'，平时 '+avg('tib',f1)+'。问题更多在球队没把球送进去。',LF('Team box touches {0} vs usual {1}; his {2} vs {3}. The supply dried up.',[team?team.cur.ttib:'–',t?f1(t.m):'–',f1(c.tib*90/c.mins),avg('tib',f1)])))}\n    else if(k==='notfound')s.push(L('全队进禁区次数正常，但他禁区内触球 '+f1(c.tib*90/c.mins)+' 次'+per+'，平时 '+avg('tib',f1)+(c.tibS!=null&&b.tibS&&b.tibS.m!=null?'，占全队 '+pc(c.tibS)+'（平时 '+pc(b.tibS.m)+'）':'')+'。',LF('Team reached the box as usual, but his box touches were {0} vs {1}.',[f1(c.tib*90/c.mins),avg('tib',f1)])));\n    else if(k==='chances')s.push(L('xG '+f2(c.xg)+'，平时每 90 分钟 '+avg('xg',f2)+(c.xgS!=null&&b.xgS&&b.xgS.m!=null?'；占全队 xG '+pc(c.xgS)+'，平时 '+pc(b.xgS.m):'')+'。球队给他的机会比平时多。',LF('xG {0} vs usual {1} per 90. He was well served.',[f2(c.xg),avg('xg',f2)])));\n    else if(k==='wasteful')s.push(L('xG '+f2(c.xg)+'，进 '+c.g+' 球'+(c.bcm?'，错失绝佳机会 '+c.bcm+' 次':'')+'。单场波动很大，但这场的机会本来够进 '+Math.round(c.xg)+' 球左右。',LF('xG {0}, scored {1}{2}.',[f2(c.xg),c.g,c.bcm?LF(', {0} big chances missed',[c.bcm]):''])));\n    else if(k==='clinical')s.push(L('xG 只有 '+f2(c.xg)+'，却进了 '+c.g+' 球。',LF('Scored {0} from {1} xG.',[c.g,f2(c.xg)])));\n    else if(k==='quiet')s.push(L('总触球 '+f1(c.tch*90/c.mins)+' 次'+per+'，平时 '+avg('tch',f1)+'；xG '+f2(c.xg)+'，平时 '+avg('xg',f2)+'。',LF('Touches {0} vs {1}; xG {2} vs {3}.',[f1(c.tch*90/c.mins),avg('tch',f1),f2(c.xg),avg('xg',f2)])));\n    else if(k==='few')s.push(L('他本赛季有详细数据（触球位置）的比赛只有 '+p.n+' 场，少于 5 场，不和\"平时\"比较。',LF('Only {0} games with detailed data this season (need 5).',[p.n])));\n    else if(k==='normal')s.push(L('各项都在他本赛季的正常范围内（和平均相差不到 1 个标准差）。','Everything within his normal range (under 1 sd from his average).'));\n  }\n  return s;\n}\nfunction shotRes(f){return f&1?L('进球','Goal'):f&32?L('射正被扑','Saved'):f&64?L('被封堵','Blocked'):f&128?L('中框','Woodwork'):L('射偏','Off target')}\nfunction roleDetail(m,R,p,N){\n  const c=p.c,b=p.b,team=R.team[p.team],nine=c.mins<88;\n  const row=(lab,cur,k,fmt,per)=>{const s=b[k];const v=cur==null?'–':fmt(per&&nine?cur*90/c.mins:cur);return '<tr><td class=\"l\">'+lab+'</td><td><b>'+v+'</b></td><td>'+(s&&s.m!=null?fmt(s.m):'–')+'</td><td>'+(s&&s.pct!=null?zbar(s):'–')+'</td></tr>'};\n  let h='<div class=\"card\" id=\"role-p\"><h3><span><a href=\"#/p/'+p.pid+'\">'+esc(p.name)+'</a> <span class=\"muted\">'+esc(p.pos||'')+' · '+c.mins+L(' 分钟',' min')+'</span></span><span>'+p.v.map(rchip).join('')+'</span></h3>';\n  h+='<div class=\"rlwhy\">'+roleWhy(p,team).map(x=>'<p>'+esc(x)+'</p>').join('')+'</div>';\n  h+='<div class=\"scroll\"><table class=\"rlt\"><tr><td class=\"l\">'+L('指标','Stat')+(nine?L('（按 90 分钟）',' (per 90)'):'')+'</td><td>'+L('本场','This game')+'</td><td>'+L('赛季平均','Season avg')+'</td><td>'+L('在他各场中的位置','Among his games')+'</td></tr>'+\n    row(L('总触球','Touches'),c.tch,'tch',f1,1)+row(L('禁区外触球','Touches outside box'),c.out,'out',f1,1)+row(L('禁区内触球','Touches in box'),c.tib,'tib',f1,1)+\n    row(L('占全队禁区触球','Share of team box touches'),c.tibS,'tibS',pc,0)+row(L('射门','Shots'),c.sh,'sh',f1,1)+row('xG',c.xg,'xg',f2,1)+row(L('占全队 xG','Share of team xG'),c.xgS,'xgS',pc,0)+\n    '<tr><td class=\"l\">'+L('错失绝佳机会','Big chances missed')+'</td><td><b>'+(c.bcm??'–')+'</b></td><td></td><td></td></tr></table></div>';\n  if(team){const t=team,tr=(lab,k,fmt)=>'<tr><td class=\"l\">'+lab+'</td><td><b>'+(t.cur[k]==null?'–':fmt(t.cur[k]))+'</b></td><td>'+(t[k]&&t[k].m!=null?fmt(t[k].m):'–')+'</td><td>'+(t[k]&&t[k].pct!=null?zbar(t[k]):'–')+'</td></tr>';\n    h+='<h3 style=\"border-top:1px solid var(--line)\">'+L('全队供球','Team supply')+'</h3><div class=\"scroll\"><table class=\"rlt\">'+tr(L('全队禁区内触球','Team touches in box'),'ttib',f1)+tr(L('全队进入禁区','Team entries into box'),'tpae',f1)+tr(L('全队 xG','Team xG'),'txg',f2)+'</table></div>'}\n  if(p.shots.length)h+='<h3 style=\"border-top:1px solid var(--line)\">'+L('他的每脚射门','His shots')+'<span class=\"muted\">'+L('xG 为本站模型按位置估算','xG: our location model')+'</span></h3><div class=\"rlshots\">'+p.shots.map(s=>'<div><span>'+s[0]+'\\'</span><b>'+(+s[1]).toFixed(2)+'</b><span>'+shotRes(s[2])+(s[2]&2?' · '+L('头球','header'):'')+(s[2]&4?' · '+L('点球','pen'):'')+'</span></div>').join('')+'</div>';\n  if(p.half){const H=p.half,hm=p.hmins||[null,null],hr=(lab,k,fmt)=>'<tr><td class=\"l\">'+lab+'</td><td>'+fmt(H[0][k])+'</td><td>'+fmt(H[1][k])+'</td></tr>',id=v=>v;\n    h+='<h3 style=\"border-top:1px solid var(--line)\">'+L('上下半场','By half')+'</h3><div class=\"scroll\"><table class=\"rlt\"><tr><td class=\"l\"></td><td>'+L('上半场','1st half')+'</td><td>'+L('下半场','2nd half')+'</td></tr>'+\n      '<tr><td class=\"l\">'+L('在场分钟','Minutes on')+'</td><td>'+(hm[0]??'–')+'</td><td>'+(hm[1]??'–')+'</td></tr>'+hr(L('射门','Shots'),'sh',id)+hr(L('射正','On target'),'sot',id)+hr(L('进球','Goals'),'g',id)+hr('xG','xg',f2)+hr(L('犯规','Fouls'),'fc',id)+hr(L('被犯规','Fouled'),'fw',id)+hr(L('越位','Offside'),'off',id)+'</table></div>'+\n      '<div class=\"legend\">'+L('触球、禁区触球、传球等只有全场总数，无法按半场拆分；跑动距离和冲刺次数 ESPN 没有提供，体力消耗无法直接衡量。半场伤停补时算在该半场。','Touches and passes only come as match totals; distance and sprints are not available. Stoppage time counts in its half.')+'</div>'}\n  else h+='<div class=\"legend\">'+L('这场还没有逐分钟事件，暂时不能按上下半场拆分。','No minute-by-minute events yet for the half split.')+'</div>';\n  const rel=(N&&N.items||[]).filter(a=>(a.ath||[]).includes(p.name));\n  if(rel.length)h+='<h3 style=\"border-top:1px solid var(--line)\">'+L('提到他的报道','Reports mentioning him')+'</h3>'+rel.map(newsItem).join('');\n  return h+'</div>';\n}\nfunction zbar(s){const p=Math.max(0,Math.min(100,s.pct));const col=s.z>=1?'var(--acc)':s.z<=-1?'var(--lose)':'var(--sub)';return '<span class=\"zb\" title=\"z '+s.z+'\"><i style=\"left:'+p+'%;background:'+col+'\"></i></span><small>'+(s.z>=1?L('偏高','high'):s.z<=-1?L('偏低','low'):L('正常','normal'))+'</small>'}\nfunction roleHTML(m,R,q,N){\n  if(!R.ready)return '<div class=\"card\"><div class=\"empty\">'+(R.why==='notdone'?L('比赛结束后才能评估','Available after full time'):L('这场的球员详细数据（触球位置、xG）还在补，通常 1 到 2 小时内补齐，稍后再来看看。','Detailed player data for this match is still being filled, usually within 1-2 hours.'))+'</div></div>';\n  const pid=q.get('p');const focus=R.players.find(p=>p.pid===pid);\n  const side=focus?(focus.team===m.home_id?'h':'a'):(q.get('side')==='a'?'a':'h');const tid=side==='h'?m.home_id:m.away_id;\n  let h='';\n  if(focus)h+=roleDetail(m,R,focus,N);\n  h+='<div class=\"card\"><div class=\"cmp-h rlsw\"><a class=\"'+(side==='h'?'on':'')+'\" href=\"#/m/'+m.id+'?tab=role&side=h\">'+logo(m.home_id)+' '+esc(TN(m.home_name))+'</a><a class=\"'+(side==='a'?'on':'')+'\" href=\"#/m/'+m.id+'?tab=role&side=a\">'+logo(m.away_id)+' '+esc(TN(m.away_name))+'</a></div>';\n  const list=R.players.filter(p=>p.team===tid);\n  h+=list.length?list.map(p=>'<a class=\"rlrow'+(p.pid===pid?' on':'')+'\" href=\"#/m/'+m.id+'?tab=role&p='+p.pid+'\"><span class=\"nm\">'+esc(p.name)+' <span class=\"muted\">'+esc(p.pos||'')+' · '+p.c.mins+'\\'</span></span><span class=\"ch\">'+p.v.map(rchip).join('')+'</span></a>').join(''):'<div class=\"empty\">'+L('没有可评估的球员','No players to assess')+'</div>';\n  h+='<div class=\"legend\">'+L('和这名球员本赛季其他比赛（所有赛事、出场至少 30 分钟）比较。计数按每 90 分钟折算；\"占全队\"类只用他踢满 60 分钟以上的比赛。和平均相差超过 1 个标准差才算\"偏高 / 偏低\"。门将和出场不足 20 分钟的球员不评估。','Compared with his other games this season (all competitions, 30+ min). Counts per 90; shares only from 60+ min games. High/low = over 1 sd from his average. Goalkeepers and players under 20 min are skipped.')+'</div>'+(R.xgE?'<div class=\"legend\">'+XE1()+'</div>':'')+'</div>';\n  return h;\n}\nconst NEWS_TY={Recap:['战报','Recap'],Preview:['前瞻','Preview'],Media:['视频','Video'],HeadlineNews:['快讯','News'],Story:['文章','Story']};\nfunction newsItem(a){const t=NEWS_TY[a.ty];const when=new Date(a.at);return '<div class=\"nwi\">'+(a.u?'<a href=\"'+esc(a.u)+'\" target=\"_blank\" rel=\"noopener noreferrer\">':'<div>')+'<b>'+esc(a.h)+'</b>'+(a.u?'</a>':'</div>')+(a.d?'<p>'+esc(a.d)+'</p>':'')+'<div class=\"muted\">'+(t?L(t[0],t[1])+' · ':'')+md(a.at)+' '+hm(a.at)+'</div></div>'}\nfunction newsHTML(m,N){\n  const k=Date.parse(m.kickoff),items=N.items||[];\n  if(N.late)return '<div class=\"card\"><div class=\"empty\">'+L('ESPN 的新闻只保留约一周，本站从这个功能上线后才开始存档，这场比赛的报道没有存下来。','ESPN feeds only reach back about a week; reports for this match were not archived.')+'</div></div>';\n  if(N.early)return '<div class=\"card\"><div class=\"empty\">'+L('离比赛还早，赛前一周内再来看看。','Too early; check back in the week before the match.')+'</div></div>';\n  const pre=items.filter(a=>Date.parse(a.at)<k).reverse(),post=items.filter(a=>Date.parse(a.at)>=k).reverse();\n  const sec=(title,list,empty)=>'<div class=\"card\"><h3>'+title+'</h3>'+(list.length?list.map(newsItem).join(''):'<div class=\"empty\">'+empty+'</div>')+'</div>';\n  return (m.state!=='pre'?sec(L('赛后报道和采访','After the match'),post,N.err?L('暂时取不到新闻，稍后再试','News unavailable, try later'):L('还没有找到赛后报道','No reports yet')):'')+sec(L('赛前报道和采访','Before the match'),pre,N.err?L('暂时取不到新闻，稍后再试','News unavailable, try later'):L('没有找到两队的赛前报道','No previews found'))+\n    '<div class=\"muted\" style=\"padding:0 4px 12px\">'+L('来源 ESPN，英文原文；只显示标题和摘要，点标题看全文。只收录同时标注两队或标注这场比赛的文章。','From ESPN, in English; headline and summary only, tap for the full article. Only articles tagged with both teams or this match.')+'</div>';\n}\n\nconst TAC_M=[\n  ['ppda',L('逼抢强度 PPDA','Pressing (PPDA)'),1,L('对手在本方 60% 区域里每传几脚球，我们才做一次防守动作。越低逼抢越凶。','Opponent passes per defensive action in their part of the pitch. Lower = harder press.')],\n  ['pwa',L('前场抢回球权','Possession won high'),1,L('在对方三分之一区域抢回球权的次数。高说明高位逼抢有效。','Times possession was won in the final third.')],\n  ['poss',L('控球率 %','Possession %'),0,L('来自比赛技术统计。','From the match stats.')],\n  ['pae',L('进入禁区','Box entries'),1,L('把球带进或传进对方禁区的次数。','Passes or carries into the opponent box.')],\n  ['tib',L('禁区内触球','Touches in box'),1,L('全队在对方禁区内的触球。','Team touches in the opponent box.')],\n  ['sib',L('禁区内射门','Shots in box'),1,L('在禁区内起脚的射门。','Shots taken inside the box.')],\n  ['xg','xG',2,L('ESPN 的全队预期进球。','Team expected goals (ESPN).')],\n  ['xga',L('被对手 xG','xG against'),2,L('对手的预期进球。','Opponent expected goals.')]];\nconst tfmt=(k,v)=>v==null?'–':TAC_M.find(x=>x[0]===k)[2]===2?(+v).toFixed(2):Number.isInteger(+v)?String(+v):(+v).toFixed(1);\nfunction tacMean(a){const v=a.filter(x=>x!=null&&Number.isFinite(x));if(!v.length)return null;const n=v.length,m=v.reduce((s,x)=>s+x,0)/n;const sd=n>1?Math.sqrt(v.reduce((s,x)=>s+(x-m)*(x-m),0)/(n-1)):null;return {n,m,sd}}\n// before/after split: difference of means with a 2-standard-error band (Welch); needs 4+ games each side\nfunction tacSplit(games,k,sid){const i=games.findIndex(g=>g.id===sid);if(i<1)return null;const A=tacMean(games.slice(0,i).map(g=>g[k])),B=tacMean(games.slice(i).map(g=>g[k]));if(!A||!B)return {A,B,ok:false};\n  const ok=A.n>=4&&B.n>=4&&A.sd!=null&&B.sd!=null;const se=ok?Math.sqrt(A.sd*A.sd/A.n+B.sd*B.sd/B.n):null;return {A,B,ok,d:B.m-A.m,se,sig:ok&&se>0&&Math.abs(B.m-A.m)>2*se}}\nfunction tacChart(games,k,avg,sid){\n  const v=games.map(g=>g[k]);const pts=v.map((y,i)=>[i,y]).filter(p=>p[1]!=null);\n  if(pts.length<2)return '<div class=\"empty\">'+L('这项数据还在补，稍后再来看看','Still being filled in; check back later')+'</div>';\n  const ys=pts.map(p=>p[1]).concat(avg&&avg[k]!=null?[avg[k]]:[]);let lo=Math.min(...ys),hi=Math.max(...ys);if(hi-lo<1e-9){hi+=1;lo-=1}const pad=(hi-lo)*0.08;lo-=pad;hi+=pad;\n  const W=340,H=170,x=i=>30+(W-40)*i/Math.max(1,games.length-1),y=t=>H-22-(H-36)*(t-lo)/(hi-lo);\n  let s='<svg viewBox=\"0 0 '+W+' '+H+'\" style=\"width:100%;height:190px;color:var(--sub)\" role=\"img\"><g font-size=\"10\" fill=\"currentColor\">';\n  for(const t of [lo+pad,(lo+hi)/2,hi-pad])s+='<text x=\"26\" y=\"'+(y(t)+3).toFixed(1)+'\" text-anchor=\"end\">'+(+t).toFixed(k==='xg'||k==='xga'?1:0)+'</text>';\n  s+='</g><path d=\"M30 '+(H-22)+' H'+(W-10)+'\" stroke=\"currentColor\" opacity=\".35\" fill=\"none\"/>';\n  if(avg&&avg[k]!=null)s+='<path d=\"M30 '+y(avg[k]).toFixed(1)+' H'+(W-10)+'\" stroke=\"currentColor\" stroke-dasharray=\"4 3\" fill=\"none\" opacity=\".7\"/>';\n  const si=sid?games.findIndex(g=>g.id===sid):-1;if(si>0)s+='<path d=\"M'+((x(si-1)+x(si))/2).toFixed(1)+' 8 V'+(H-22)+'\" stroke=\"var(--lose)\" stroke-width=\"1.5\" fill=\"none\"/>';\n  // rolling mean of the last 5 games with data\n  const roll=[];games.forEach((g,i)=>{const w=games.slice(0,i+1).map(z=>z[k]).filter(z=>z!=null).slice(-5);if(g[k]!=null&&w.length>=3)roll.push([i,w.reduce((a,b)=>a+b,0)/w.length])});\n  if(roll.length>1)s+='<polyline fill=\"none\" stroke=\"var(--acc)\" stroke-width=\"2.2\" points=\"'+roll.map(([i,t])=>x(i).toFixed(1)+','+y(t).toFixed(1)).join(' ')+'\"/>';\n  for(const [i,t] of pts){const g=games[i],cup=CUP(g.lg);s+='<circle cx=\"'+x(i).toFixed(1)+'\" cy=\"'+y(t).toFixed(1)+'\" r=\"3.2\" fill=\"'+(cup?'var(--card)':'var(--acc)')+'\" stroke=\"var(--acc)\" stroke-width=\"1.4\" opacity=\".75\"><title>'+esc(md(g.k)+' '+(g.ha==='H'?'vs ':'@ ')+TN(g.opp)+' '+g.gf+'-'+g.ga+': '+tfmt(k,t))+'</title></circle>'}\n  return s+'</svg>';\n}\nfunction tacticsHTML(D,id,q){\n  const k=TAC_M.some(x=>x[0]===q.get('m'))?q.get('m'):'ppda';const M=TAC_M.find(x=>x[0]===k);const sid=q.get('s')||'';const lg=q.get('league')||'';\n  const G=D.games,link=(o)=>{const p=new URLSearchParams({league:lg,tab:'tactics',m:k});if(sid)p.set('s',sid);for(const[a,b] of Object.entries(o)){if(b==null)p.delete(a);else p.set(a,b)}return '#/t/'+id+'?'+p.toString()};\n  let h='<div class=\"card\"><h3>'+L('战术走势','Tactics over the season')+'<span>'+L('所有赛事','all comps')+'</span></h3><div class=\"quick\" style=\"padding-top:10px\">'+TAC_M.map(([kk,nm])=>'<a class=\"pill'+(kk===k?' on':'')+'\" style=\"margin:2px;'+(kk===k?'background:var(--acc);color:#fff':'')+'\" href=\"'+link({m:kk})+'\">'+nm+'</a>').join('')+'</div>';\n  h+=tacChart(G,k,D.avg,sid);\n  const all=tacMean(G.map(g=>g[k]));\n  h+='<div class=\"legend\"><span><i style=\"background:var(--acc)\"></i>'+L('近 5 场平均','5-game average')+'</span><span>'+L('实心＝联赛，空心＝欧战','filled = league, hollow = Europe')+'</span>'+(D.avg&&D.avg[k]!=null?'<span>'+L('虚线＝联赛平均 ','dashed = league avg ')+tfmt(k,D.avg[k])+'</span>':'')+(all?'<span>'+L('本队赛季平均 ','season avg ')+tfmt(k,all.m)+'（'+all.n+L(' 场',' games')+'）</span>':'')+'</div><div class=\"legend\">'+M[3]+'</div>'+(k==='xg'||k==='xga'?xeNote(G.filter(g=>g.xe).length):'')+'</div>';\n  // before / after\n  const sp=sid?tacSplit(G,k,sid):null;const sg=G.find(g=>g.id===sid);\n  h+='<div class=\"card\"><h3>'+L('前后对比','Before / after')+'</h3>';\n  if(!sp)h+='<div class=\"empty\">'+L('在下面的比赛列表里点「从这场起」，比较那场之前和之后的数据，比如换教练、换阵型的时间点。','Tap \"from here\" in the list below to compare before and after a match, e.g. a coaching or formation change.')+'</div>';\n  else{const f=v=>tfmt(k,v);h+='<div class=\"rlwhy\"><p>'+L('从 '+md(sg.k)+' 对 '+esc(TN(sg.opp))+' 起：',LF('From {0} vs {1}:',[md(sg.k),esc(TN(sg.opp))]))+'</p><p>'+L('之前 ','Before ')+(sp.A?f(sp.A.m)+'（'+sp.A.n+L(' 场',' games')+'）':'–')+' → '+L('之后 ','after ')+(sp.B?f(sp.B.m)+'（'+sp.B.n+L(' 场',' games')+'）':'–')+'</p><p><b>'+(!sp.ok?L('至少各需要 4 场才能判断差异是否超出正常波动。','Need at least 4 games on each side to judge.'):sp.sig?L('差异 '+(sp.d>0?'+':'')+f(sp.d)+'，超过正常波动（±'+f(2*sp.se)+'），算得上真实变化。',LF('Change {0}{1} exceeds normal noise (±{2}).',[sp.d>0?'+':'',f(sp.d),f(2*sp.se)])):L('差异 '+(sp.d>0?'+':'')+f(sp.d)+'，在正常波动（±'+f(2*sp.se)+'）之内，还不能说风格变了。',LF('Change {0}{1} is within normal noise (±{2}).',[sp.d>0?'+':'',f(sp.d),f(2*sp.se)])))+'</b></p><p class=\"muted\">'+L('对手强弱、主客场、比分领先或落后都会影响这些数字，所以只把明显超出波动的变化当作风格改变。','Opponents, venue and game state also move these numbers; only changes beyond the noise band count.')+'</p></div><div class=\"quick\"><a class=\"pill\" href=\"'+link({s:null})+'\">'+L('取消对比','Clear')+'</a></div>'}\n  h+='</div>';\n  // match list\n  // the chosen metric goes first so it stays on screen on a phone\n  const TM=[...TAC_M.filter(x=>x[0]===k),...TAC_M.filter(x=>x[0]!==k)];const cols=TM.map(x=>x[0]);\n  h+='<div class=\"card\"><h3>'+L('逐场数据','Match by match')+'</h3><div class=\"scroll\"><table><tr><th class=\"l\">'+L('日期','Date')+'</th><th class=\"l\">'+L('对手','Opp')+'</th><th>'+L('比分','Score')+'</th>'+TM.map(x=>'<th'+(x[0]===k?' style=\"color:var(--acc)\"':'')+'>'+x[1].replace(/ \\(PPDA\\)| PPDA/,'')+'</th>').join('')+'<th></th></tr>'+\n    G.slice().reverse().map(g=>'<tr'+(g.id===sid?' style=\"background:var(--acc2)\"':'')+'><td class=\"l\">'+md(g.k)+(CUP(g.lg)?' <span class=\"muted\">'+L('欧','EU')+'</span>':'')+'</td><td class=\"tn\"><a href=\"#/m/'+g.id+'\"><span>'+(g.ha==='H'?'':'@')+esc(TN(g.opp))+'</span></a></td><td>'+g.gf+'-'+g.ga+'</td>'+cols.map(c=>'<td>'+(g.xe&&g[c]!=null&&(c==='xg'||c==='xga')?'≈':'')+tfmt(c,g[c])+'</td>').join('')+'<td><a class=\"muted\" style=\"text-decoration:underline\" href=\"'+link({s:g.id})+'\">'+L('从这场起','from here')+'</a></td></tr>').join('')+'</table></div></div>';\n  return h;\n}\n// match page: both teams, this match vs their season average\nfunction tacMatchHTML(m,A,B){\n  const one=(D,tid)=>{if(!D||!D.games)return null;const g=D.games.find(x=>x.id===m.id);const rest=D.games.filter(x=>x.id!==m.id);return {g,avg:Object.fromEntries(TAC_M.map(([k])=>[k,tacMean(rest.map(x=>x[k]))]))}};\n  const a=one(A),b=one(B);if(!a||!b||!a.g||!b.g)return '';\n  if(!TAC_M.some(([k])=>a.g[k]!=null&&k!=='poss'&&k!=='xg'&&k!=='xga'))return '<div class=\"card\"><h3>'+L('战术对位','Tactical matchup')+'</h3><div class=\"empty\">'+L('这场的战术数据还在补','Tactical data for this match is still being filled in')+'</div></div>';\n  const cell=(x,k)=>{const v=x.g[k],av=x.avg[k];return '<td><b>'+tfmt(k,v)+'</b><br><span class=\"muted\">'+(av?tfmt(k,av.m):'–')+'</span></td>'};\n  return '<div class=\"card\"><h3>'+L('战术对位','Tactical matchup')+'<span>'+L('粗体＝本场，灰字＝赛季平均','bold = this match, grey = season avg')+'</span></h3><table class=\"rlt\"><tr><td class=\"l\"></td><td>'+esc(TN(m.home_name))+'</td><td>'+esc(TN(m.away_name))+'</td></tr>'+TAC_M.map(([k,nm])=>'<tr><td class=\"l\">'+nm+'</td>'+cell(a,k)+cell(b,k)+'</tr>').join('')+'</table><div class=\"legend\">'+L('PPDA 越低说明逼抢越凶。赛季平均不含本场。','Lower PPDA = harder press. Season averages exclude this match.')+' <a style=\"text-decoration:underline\" href=\"#/t/'+m.home_id+'?tab=tactics\">'+L('看全赛季走势','Season trend')+' ›</a></div></div>';\n}\n\nfunction probBar(w,d,l,lab){const pc=(x,t)=>(lab&&x>=0.15?t+' ':'')+Math.round(x*100)+'%';return '<div class=\"pb\"><i class=\"w\" style=\"flex:'+w+'\">'+pc(w,L('胜','W'))+'</i><i class=\"d\" style=\"flex:'+d+'\">'+pc(d,L('平','D'))+'</i><i class=\"l\" style=\"flex:'+l+'\">'+pc(l,L('负','L'))+'</i></div>'}\nfunction previewHTML(m,pv){\n  let h='';const t=pv.table;let P=null;if(pv.prob){const K=pv.atk,p0=[pv.prob.w,pv.prob.d,pv.prob.l],p=K?atkProb(K,p0,atkQ(K,K.h,outSet(K.h),(preXI(m)||[])[0]),atkQ(K,K.a,outSet(K.a),(preXI(m)||[])[1]),K.b[0]):p0;if(m.state==='pre'){P=p;h+='<div class=\"card vd\"><div class=\"vdk\">'+L('谁会赢','Who will win')+'</div><div class=\"vdh\">'+zs(pickHead(m,p))+vdLink('#/m/'+m.id,L('为什么','why'))+'</div></div>'}}\n  if(pv.prob){const p=pv.prob;h+='<div class=\"card\"><h3>'+L('胜平负概率','Win / draw / loss')+'<span><a href=\"#/l/'+m.league+'/'+(CUP(m.league)?'sim':'power')+'\">'+L('按球队实力估算','From team strength')+' ›</a></span></h3><div class=\"pv-prob\"><div class=\"nm\"><span>'+esc(TN(m.home_name))+' '+L('胜','win')+'</span><span>'+L('平','Draw')+'</span><span>'+esc(TN(m.away_name))+' '+L('胜','win')+'</span></div>'+probBar(P?P[0]:p.w,P?P[1]:p.d,P?P[2]:p.l)+'</div><div class=\"legend\">'+L('根据两队本赛季的进攻、防守实力和主客场优势计算。足球偶然性大，概率最高的结果也常常不会发生。','Based on both sides\\' attack and defence this season plus home advantage. Football is random: the likeliest result often doesn\\'t happen.')+'</div></div>'}\n  if(t&&(t.home||t.away)){const row=(r,nm,tid)=>r?'<tr><td class=\"l\">'+logo(tid)+' '+esc(TN(nm))+'</td><td><b>'+(r.rank??'-')+'</b></td><td>'+(r.gp??0)+'</td><td>'+(r.w??0)+'-'+(r.d??0)+'-'+(r.l??0)+'</td><td>'+(r.gd>0?'+':'')+(r.gd??0)+'</td><td><b>'+(r.pts??0)+'</b></td></tr>':'';\n    h+='<div class=\"card\"><h3>'+L('积分榜','Table')+'</h3><table class=\"pv\"><tr><td class=\"l\">'+L('球队','Team')+'</td><td>'+L('排名','Pos')+'</td><td>'+L('场','P')+'</td><td>'+L('胜-平-负','W-D-L')+'</td><td>'+L('净胜','GD')+'</td><td>'+L('积分','Pts')+'</td></tr>'+row(t.home,m.home_name,m.home_id)+row(t.away,m.away_name,m.away_id)+'</table></div>'}\n  const form=(list,tid,nm)=>'<div class=\"card\"><h3><span>'+logo(tid)+' '+esc(TN(nm))+' · '+L('近 5 场','Last 5')+'</span><span>'+list.slice().reverse().map(x=>resPill(x,tid)).join(' ')+'</span></h3>'+(list.length?list.map(x=>matchRow(x,true)).join(''):'<div class=\"empty\">'+T('暂无比赛')+'</div>')+'</div>';\n  h+=form(pv.home,m.home_id,m.home_name)+form(pv.away,m.away_id,m.away_name);\n  h+='<div class=\"card\"><h3>'+L('交手记录','Head to head')+'</h3>'+(pv.h2h.length?pv.h2h.map(x=>matchRow(x,true)).join(''):'<div class=\"empty\">'+L('本站收录的比赛里两队还没交过手','No meetings in the data we have')+'</div>')+'</div>';\n  return h;\n}\nfunction evIcon(e){const t=(e.t||'').toLowerCase();if(t.includes('own goal'))return '<span class=\"ic g\" style=\"color:var(--lose)\">OG</span>';if(t.includes('penalty')&&t.includes('miss'))return '<span class=\"ic out\">✕P</span>';if(t.includes('goal')||t.includes('penalty - scored'))return '<span class=\"ic g\">⚽</span>';if(t.includes('red'))return '<span class=\"ic rd\"></span>';if(t.includes('yellow'))return '<span class=\"ic y\"></span>';if(t.includes('substitution'))return '<span class=\"ic in\">⇄</span>';return ''}\nfunction evText(e){const t=(e.t||'').toLowerCase();\n  if(t.includes('substitution'))return '<span class=\"ic in\">↑</span>'+esc(e.p[0]||'')+'<small><span class=\"ic out\">↓</span>'+esc(e.p[1]||'')+'</small>';\n  if(t.includes('goal')&&!t.includes('own')){const sub=/penalty/.test(t)?(T('点球')):/free-kick/.test(t)?(T('任意球')):/header/.test(t)?(T('头球')):'';return '<b>'+esc(e.p[0]||'')+'</b>'+(sub?' <span class=\"muted\">'+sub+'</span>':'')+(e.p[1]?('<small>'+T('助攻：'))+esc(e.p[1])+'</small>':'')}\n  return esc(e.p.filter(Boolean).join(' / '))+(t.includes('own')?('<small>'+T('乌龙球')+'</small>'):'')}\nfunction eventsHTML(m,d){\n  const ev=d.events.filter(e=>!e.so);const so=d.events.filter(e=>e.so);\n  if(!ev.length)return ('<div class=\"card\"><div class=\"empty\">'+T('暂无事件')+'</div></div>');\n  const row=e=>{const home=e.team===m.home_id;const body=evIcon(e)+' '+evText(e);return '<div class=\"ev\"><div class=\"lft\">'+(home?body:'')+'</div><div class=\"mn\">'+esc(e.m)+'</div><div class=\"r\">'+(home?'':body)+'</div></div>'};\n  return '<div class=\"card\"><h3><span>'+esc(TN(m.home_name))+'</span><span>'+esc(TN(m.away_name))+'</span></h3>'+ev.map(row).join('')+'</div>'+(so.length?('<div class=\"card\"><h3>'+T('点球大战')+'</h3>')+so.map(row).join('')+'</div>':'');\n}\nfunction lineupHTML(m,d){\n  const side=(TM,who)=>{if(!TM)return '';const ps=TM.players;const st=ps.filter(p=>p.st).sort((a,b)=>(a.place||99)-(b.place||99));const bench=ps.filter(p=>!p.st);\n    const evs=d.events;const marks=p=>{let s='';const g=evs.filter(e=>!e.so&&/goal/i.test(e.t)&&!/own/i.test(e.t)&&e.pid[0]===p.id).length;const a=evs.filter(e=>!e.so&&/goal/i.test(e.t)&&e.pid[1]===p.id&&!/substitution/i.test(e.t)).length;const og=evs.filter(e=>/own goal/i.test(e.t)&&e.pid[0]===p.id).length;\n      if(g)s+='<span class=\"ic g\">⚽'+(g>1?'×'+g:'')+'</span>';if(a)s+='<span class=\"ic g\">A'+(a>1?'×'+a:'')+'</span>';if(og)s+='<span class=\"ic g\" style=\"color:var(--lose)\">OG</span>';if(p.s.yc)s+='<span class=\"ic y\"></span>';if(p.s.rc)s+='<span class=\"ic rd\"></span>';\n      if(p.si)s+='<span class=\"ic in\">↑'+(p.in??'')+'\\'</span>';if(p.so&&p.out!=null)s+='<span class=\"ic out\">↓'+p.out+'\\'</span>';return s};\n    const li=p=>'<a class=\"pl\" href=\"#/p/'+p.id+'\"><span class=\"no\">'+esc(p.no||'')+'</span><span class=\"nm\">'+esc(p.name)+' '+marks(p)+'</span><span class=\"ps\">'+esc(p.pos==='SUB'?'':p.pos)+(m.ratings?rbadge(m.ratings.r[p.id]):'')+'</span></a>';\n    return '<div class=\"card\"><h3><span>'+logo(TM.id)+' '+esc(TN(TM.name))+'</span><span>'+esc(TM.formation||'')+'</span></h3>'+(st.length?st.map(li).join(''):('<div class=\"empty\">'+T('首发未公布')+'</div>'))+(bench.length?('<h3 style=\"border-top:1px solid var(--line)\">'+T('替补')+'</h3>')+bench.map(li).join(''):'')+'</div>'};\n  return side(d.teams.home)+side(d.teams.away);\n}\nfunction statsHTML(d){\n  if(!d.stats||!d.stats.length)return ('<div class=\"card\"><div class=\"empty\">'+T('暂无技术统计')+'</div></div>');\n  const by={};d.stats.forEach(s=>by[s.k]=s);\n  const rows=STATORDER.filter(k=>by[k]).map(k=>{const s=by[k];let h=parseFloat(s.h)||0,a=parseFloat(s.a)||0;const pct=k.endsWith('Pct');if(pct&&h<=1&&a<=1){h*=100;a*=100}const tot=pct?100:(h+a)||1;\n    const f=v=>pct?(v.toFixed?(+v).toFixed(0):v)+'%':s.h===undefined?'':v;\n    return '<div class=\"bar\"><div class=\"lab\"><b>'+(pct?h.toFixed(0)+'%':esc(s.h))+'</b><span>'+(STATZH[k]||esc(s.l))+'</span><b>'+(pct?a.toFixed(0)+'%':esc(s.a))+'</b></div><div class=\"tr\"><i><b style=\"width:'+(h/tot*100)+'%\"></b></i><i><b style=\"width:'+(a/tot*100)+'%\"></b></i></div></div>'});\n  return '<div class=\"card\">'+rows.join('')+'</div>';\n}\nfunction pstatsHTML(m,d){\n  const tb=TM=>{if(!TM)return '';const ps=TM.players.filter(p=>p.st||p.si);if(!ps.length)return '';\n    const gk=p=>/^G/.test(p.pos);\n    return '<div class=\"card\"><h3>'+logo(TM.id)+' '+esc(TN(TM.name))+('</h3><div class=\"scroll\"><table><tr><th class=\"l\">'+T('球员')+'</th><th>'+T('位置')+'</th><th>'+T('分钟')+'</th><th>'+T('进球')+'</th><th>'+T('助攻')+'</th><th>'+T('射门')+'</th><th>'+T('射正')+'</th><th>'+T('犯规')+'</th><th>'+T('被犯规')+'</th><th>'+T('越位')+'</th><th>'+T('黄')+'</th><th>'+T('红')+'</th><th>'+T('扑救')+'</th><th>'+T('失球')+'</th>'+(m.ratings?'<th>'+L('评分','Rating')+'</th>':'')+'</tr>')+\n    ps.map(p=>{const s=p.s;return '<tr><td class=\"tn\"><a href=\"#/p/'+p.id+'\"><span>'+esc(p.short||p.name)+'</span></a></td><td>'+esc(p.pos==='SUB'?(T('替补')):p.pos)+'</td><td>'+(s.mins||0)+'</td><td>'+(s.goals?'<b>'+s.goals+'</b>':0)+'</td><td>'+(s.assists?'<b>'+s.assists+'</b>':0)+'</td><td>'+(s.shots||0)+'</td><td>'+(s.sot||0)+'</td><td>'+(s.fc||0)+'</td><td>'+(s.fs||0)+'</td><td>'+(s.offs||0)+'</td><td>'+(s.yc||0)+'</td><td>'+(s.rc||0)+'</td><td>'+(gk(p)?s.saves||0:'-')+'</td><td>'+(gk(p)?s.conc||0:'-')+'</td>'+(m.ratings?'<td>'+(rbadge(m.ratings.r[p.id])||'–')+'</td>':'')+'</tr>'}).join('')+'</table></div></div>'};\n  return tb(d.teams.home)+tb(d.teams.away)+('<div class=\"muted\" style=\"padding:0 4px\">'+T('分钟数根据换人和红牌时间估算。')+'</div>');\n}\nasync function vTeam(id,q){\n  navOn('comps');setHead((T('球队')),true);app.innerHTML=('<div class=\"loading\">'+T('加载中')+'…</div>');\n  try{\n    const requested=location.hash;\n    const lg=q.get('league')||'';const r=await api('/api/team/'+id+(lg?'?league='+lg:''),120e3);\n    if(requested!==location.hash)return;\n    setHead(TN(r.name)||(T('球队')),true);\n    const domestic=LZ[r.league]&&!CUP(r.league)?r.league:r.matches.find(m=>LZ[m.league]&&!CUP(m.league))?.league;\n    const tab=q.get('tab')||(domestic?'verdict':'fixtures');\n    const tabs='<div class=\"tabs\">'+[...(domestic?[['verdict',L('结论','Verdict')]]:[]),['fixtures',(T('赛程'))],['squad',(T('阵容'))],['players',(T('球员数据'))],...(domestic?[['power',L('实力','Strength')],['style',L('风格','Style')]]:[]),['tactics',L('战术','Tactics')]].map(([t,zh])=>'<a class=\"'+(t===tab?'on':'')+'\" href=\"#/t/'+id+'?league='+(t==='power'||t==='style'||t==='verdict'?domestic:r.league||lg)+'&tab='+t+'\">'+zh+'</a>').join('')+'</div>';\n    let h='<div class=\"card mh\">'+logo(id,1)+'<div style=\"font-weight:700;font-size:18px;margin-top:6px\">'+esc(TN(r.name))+'</div><div class=\"st\">'+''+'</div>'+starBtn(id)+'</div>'+tabs;\n    if(tab==='verdict'&&domestic){\n      app.innerHTML=h+'<div class=\"loading\">'+T('加载中')+'…</div>';\n      const nx=r.matches.find(m=>m.league===domestic&&m.state==='pre'&&Date.parse(m.kickoff)>Date.now());\n      const [R,S,K,AV]=await Promise.all([api('/api/teamrating?league='+domestic,300e3),api('/api/style?league='+domestic,300e3).catch(()=>null),keymen(id,domestic),nx?availOf([nx]):null]);\n      h+=teamVerdictHTML(r,R,S,domestic,K,AV);\n    }else if(tab==='power'&&domestic){\n      const [trend,rating]=await Promise.all([api('/api/teamtrend?league='+domestic,300e3),api('/api/teamrating?league='+domestic,300e3)]);\n      const K=await keymen(id,domestic);h+=trendVerdict(trend,id,K,domestic)+trendHTML(trend,id,q)+teamScheduleHTML(rating,id);\n    }else if(tab==='style'&&domestic){\n      const [S,K]=await Promise.all([api('/api/style?league='+domestic,300e3),keymen(id,domestic)]);h+=styleVerdict(S,id,K)+styleHTML(S,id);\n    }else if(tab==='tactics'){\n      const [D,K]=await Promise.all([api('/api/tactics/'+id,300e3),keymen(id,r.league||domestic||'eng.1')]);h+=(q.get('s')?'':tacVerdict(D,K))+tacticsHTML(D,id,q);\n    }else if(tab==='fixtures'){\n      const past=r.matches.filter(m=>m.completed).slice(-5);\n      const form=past.map(m=>{const me=m.home_id===id?m.home_score:m.away_score,op=m.home_id===id?m.away_score:m.home_score;return '<span class=\"res '+(me>op?'W':me<op?'L':'D')+'\">'+(me>op?(T('胜')):me<op?(T('负')):(T('平')))+'</span>'}).join(' ');\n      h+=(form?('<div class=\"card\"><h3>'+T('近 5 场')+' <span>')+form+'</span></h3></div>':'')+'<div class=\"card\">'+(r.matches.map(m=>{const lgz='<span class=\"muted\">'+(LZ[m.league]||'')+'</span> ';return matchRow(m,true).replace('<div class=\"t\">','<div class=\"t\">'+lgz+'<br>')}).join('')||('<div class=\"empty\">'+T('暂无比赛')+'</div>'))+'</div>';\n    }else if(tab==='squad'){\n      const ps=(r.squad&&r.squad.players)||[];\n      if(!ps.length)h+=('<div class=\"card\"><div class=\"empty\">'+T('暂无阵容数据')+'</div></div>');\n      else{const grp={};ps.forEach(p=>{const g=(p.pos||'?')[0];(grp[g]=grp[g]||[]).push(p)});\n        h+=['G','D','M','F'].concat(Object.keys(grp).filter(g=>!'GDMF'.includes(g))).filter(g=>grp[g]).map(g=>'<div class=\"card\"><h3>'+(POSZH[g]||(T('其他')))+'<span>'+grp[g].length+L(' 人','')+'</span></h3>'+grp[g].sort((a,b)=>(+a.no||99)-(+b.no||99)).map(p=>'<a class=\"pl\" href=\"#/p/'+p.id+'\"><span class=\"no\">'+esc(p.no)+'</span><span class=\"nm\">'+esc(p.name)+(p.inj?(' <span class=\"pill\" style=\"background:#fbe9e6;color:var(--lose)\">'+T('伤')+'</span>'):'')+'</span><span class=\"muted\">'+esc(p.nat)+(p.age?' · '+p.age+L('岁',''):'')+'</span></a>').join('')+'</div>').join('')}\n    }else{\n      app.innerHTML=h+('<div class=\"loading\">'+T('加载中')+'…</div>');\n      const p=await api('/api/players?team='+id+'&sort=mins&from='+encodeURIComponent(seasonStart().toISOString()));\n      h+=playersTable(p.players,'mins',true);\n    }\n    if(requested!==location.hash)return;\n    app.innerHTML=h;bindStar(id,r.name);\n    const readout=document.getElementById('trend-readout');\n    if(readout)readout.closest('.card').querySelector('svg').onclick=e=>{const point=e.target.closest('[data-trend]');if(point)readout.textContent=point.dataset.trend};\n  }catch(e){err(e)}\n}\nconst PCOLS=[['apps',(T('出场'))],['mins',(T('分钟'))],['goals',(T('进球'))],['assists',(T('助攻'))],['xg','xG'],['xa','xA'],['shots',(T('射门'))],['sot',(T('射正'))],['yc',(T('黄牌'))],['rc',(T('红牌'))],['saves',(T('扑救'))]];\nfunction playersTable(ps,sort,noTeam,extra,emptyMsg){\n  if(!ps.length)return '<div class=\"card\"><div class=\"empty\">'+(emptyMsg||T('这个时间段内没有数据。'))+'</div></div>';\n  // the sorted column goes first so it stays on screen on a phone\n  const PC=!extra&&PCOLS.some(c=>c[0]===sort)?[PCOLS.find(c=>c[0]===sort),...PCOLS.filter(c=>c[0]!==sort)]:PCOLS;\n  return ('<div class=\"card\"><div class=\"scroll\"><table><tr><th>#</th><th class=\"l\">'+T('球员')+'</th>')+(noTeam?('<th>'+T('位置')+'</th>'):('<th class=\"l\">'+T('球队')+'</th>'))+(extra?'<th style=\"color:var(--acc)\">'+extra[1]+'</th>':'')+PC.map(([k,zh])=>'<th'+(k===sort?' style=\"color:var(--acc)\"':'')+'>'+zh+'</th>').join('')+'</tr>'+\n  ps.map((p,i)=>'<tr><td class=\"rk\">'+(i+1)+'</td><td class=\"tn\"><a href=\"#/p/'+p.id+'\"><span>'+esc(p.name)+'</span></a></td>'+(noTeam?'<td>'+esc(p.pos||'')+'</td>':'<td class=\"tn\"><a href=\"#/t/'+p.team_id+'\">'+logo(p.team_id)+'<span>'+esc(TN(p.tname||''))+'</span></a></td>')+(extra?'<td><b>'+extra[2](p)+'</b></td>':'')+PC.map(([k])=>{const v=k==='xg'||k==='xa'?(p[k]==null?'–':(p.xen?'≈':'')+(+p[k]).toFixed(1)):(p[k]||0);return '<td>'+(k===sort?'<b>'+v+'</b>':v)+'</td>'}).join('')+'</tr>').join('')+'</table></div></div>';\n}\nfunction rangeFilters(q,extraHTML){\n  const ok=s=>/^\\d{4}-\\d{2}-\\d{2}$/.test(s||'')&&!isNaN(parseYmd(s));\n  let from=ok(q.get('from'))?q.get('from'):ymd(seasonStart()),to=ok(q.get('to'))?q.get('to'):ymd(new Date());\n  if(from>to)[from,to]=[to,from];\n  return {from,to,html:('<div class=\"filters\"><label>'+T('开始')+'<input type=\"date\" id=\"f_from\" value=\"')+from+('\"></label><label>'+T('结束')+'<input type=\"date\" id=\"f_to\" value=\"')+to+'\"></label>'+(extraHTML||'')+('</div><div class=\"quick\"><button data-r=\"season\">'+T('本赛季')+'</button><button data-r=\"30\">'+T('近 30 天')+'</button><button data-r=\"7\">'+T('近 7 天')+'</button></div>')};\n}\nfunction bindFilters(base,q){\n  const go=src=>{const p=new URLSearchParams(q);p.set('from',$('#f_from').value);p.set('to',$('#f_to').value);\n    const lg=$('#f_lg');if(lg)p.set('lg',lg.value);const so=$('#f_sort');if(so)p.set('sort',so.value);const mi=$('#f_min');if(mi&&src===mi)p.set('min',mi.value);else p.delete('min');location.hash=base+'?'+p.toString()};\n  app.querySelectorAll('.filters input,.filters select').forEach(e=>e.onchange=()=>go(e));\n  app.querySelectorAll('.quick button').forEach(b=>b.onclick=()=>{const r=b.dataset.r;const to=new Date();$('#f_to').value=ymd(to);$('#f_from').value=r==='season'?ymd(seasonStart()):ymd(addDays(to,1-(+r)));go()});\n}\nasync function vStats(q,fixedLeague,tabs){\n  if(!fixedLeague){navOn('stats');setHead((T('球员数据')))}\n  const SK=['goals','assists','ga','g90','a90','ga90','xg','xa','xg90','xa90','gmxg','xgmg','shots','sot','mins','apps','yc','rc','saves'];\n  const sort=SK.includes(q.get('sort'))?q.get('sort'):'goals';const lg=fixedLeague||(['leagues','uefa','all',...LG.map(x=>x[0])].includes(q.get('lg'))?q.get('lg'):'leagues');\n  const lgSel=fixedLeague?'':('<label>'+T('赛事')+'<select id=\"f_lg\">')+[['leagues',(T('五大联赛'))],['uefa',(T('欧战'))],['all',(T('全部'))],...LG].map(([k,zh])=>'<option value=\"'+k+'\"'+(k===lg?' selected':'')+'>'+zh+'</option>').join('')+'</select></label>';\n  const sortSel=('<label>'+T('排序')+'<select id=\"f_sort\">')+[['goals',(T('进球'))],['assists',(T('助攻'))],['ga',(T('进球+助攻'))],['g90',L('每90分钟进球','Goals per 90')],['a90',L('每90分钟助攻','Assists per 90')],['ga90',L('每90分钟进球+助攻','G+A per 90')],['xg',L('xG（预期进球）','xG (expected goals)')],['xa',L('xA（预期助攻）','xA (expected assists)')],['xg90',L('每90分钟 xG','xG per 90')],['xa90',L('每90分钟 xA','xA per 90')],['gmxg',L('进球超出 xG','Goals above xG')],['xgmg',L('进球低于 xG','Goals below xG')],['shots',(T('射门'))],['sot',(T('射正'))],['mins',(T('出场分钟'))],['apps',(T('出场次数'))],['yc',(T('黄牌'))],['rc',(T('红牌'))],['saves',(T('扑救'))]].map(([k,zh])=>'<option value=\"'+k+'\"'+(k===sort?' selected':'')+'>'+zh+'</option>').join('')+'</select></label>';\n  const per90=/90$/.test(sort);\n  const rq=rangeFilters(q),days=Math.round((parseYmd(rq.to)-parseYmd(rq.from))/864e5)+1;\n  const MINS=['90','180','270','450','900','1350'];\n  const mn=MINS.includes(q.get('min'))?q.get('min'):days<=10?'90':days<=35?'270':'450';\n  const minSel=per90?('<label>'+L('至少出场','Min. minutes')+'<select id=\"f_min\">')+MINS.map(v=>'<option value=\"'+v+'\"'+(v===mn?' selected':'')+'>'+v+L(' 分钟',' min')+'</option>').join('')+'</select></label>':'';\n  const f=rangeFilters(q,lgSel+sortSel+minSel);\n  const base=fixedLeague?'#/l/'+fixedLeague+'/players':'#/stats';\n  app.innerHTML=(tabs||'')+'<div class=\"card\">'+f.html+('</div><div class=\"loading\">'+T('加载中')+'…</div>');bindFilters(base,q);\n  try{\n    const p=await api('/api/players?league='+lg+'&sort='+sort+(per90?'&min='+mn:'')+'&from='+encodeURIComponent(parseYmd(f.from).toISOString())+'&to='+encodeURIComponent(addDays(parseYmd(f.to),1).toISOString()));\n    const st=await api('/api/status',30e3).catch(()=>null);\n    const note=st&&st.completed>st.withDetails?('<div class=\"muted\" style=\"padding:0 4px 10px\">'+T('本赛季已完赛')+' ')+st.completed+(' '+T('场，已收录球员数据')+' ')+st.withDetails+(' '+T('场，其余正在后台补全。')+'</div>'):'';\n    const P90={g90:[L('每90进球','G/90'),p=>p.goals],a90:[L('每90助攻','A/90'),p=>p.assists],ga90:[L('每90进球+助攻','G+A/90'),p=>p.goals+p.assists]}[sort];\n    const X90={xg90:[L('每90 xG','xG/90'),p=>p.xg],xa90:[L('每90 xA','xA/90'),p=>p.xa]}[sort];\n    const xSort=/^(xg|xa|xg90|xa90|gmxg|xgmg)$/.test(sort),diff=sort==='gmxg'||sort==='xgmg';\n    const extra=P90?['p90',P90[0],x=>(P90[1](x)*90/Math.max(1,x.mins)).toFixed(2)]:X90?['x90',X90[0],x=>((X90[1](x)||0)*90/Math.max(1,x.xgm)).toFixed(2)]:diff?['gmxg',L('进球−xG','G−xG'),x=>{const d=(x.gx||0)-(x.xg||0);return (d>0?'+':'')+d.toFixed(1)+((x.xg||0)>=3&&Math.abs(d)>=2*Math.sqrt(x.xg)?' ⚑':'')}]:sort==='ga'?['ga',L('进球+助攻','G+A'),x=>(x.goals||0)+(x.assists||0)]:null;\n    const xNote=xSort?'<div class=\"muted\" style=\"padding:0 4px 10px\">'+L('xG（预期进球）是把每次射门按位置、角度、方式估算的进球概率加起来，含点球；xA 是队友射门的 xG 记在传球人头上。只统计有详细数据的比赛。'+(diff?'「进球−xG」也只算这些比赛的进球。⚑ 表示差距超过随机波动（约 2 个标准差，xG 至少 3 才判断），更可能是真本事或者一直在走运；没有 ⚑ 的差距，靠运气就足以解释。':''),LF('xG adds up the scoring chance of every shot (position, angle, type; penalties included); xA credits a teammate\\'s shot xG to the passer. Only matches with detailed stats count.{0}',[diff?E(' G−xG uses goals from those matches only. ⚑ = the gap is beyond normal random swing (about 2 standard deviations, judged once xG reaches 3); gaps without ⚑ can be luck alone.'):'']))+'</div>':'';\n    const xeP=p.players.some(x=>x.xen)?'<div class=\"muted\" style=\"padding:0 4px 10px\">'+L('≈ 表示含本站估算的 xG/xA：有些比赛 ESPN 没有提供。','≈ includes our own xG/xA estimates: ESPN gave none for some matches.')+'</div>':'';\n    const emptyMsg=per90?L('这个时间段内没有出场满 '+mn+' 分钟的球员，可以调低「至少出场」或拉长时间。',LF('No player reached {0} minutes in this period. Lower the minimum or widen the dates.',[mn])):L('这个时间段内没有符合条件的球员。','No players match these filters in this period.');\n    app.querySelector('.loading').outerHTML='<div id=\"sv\"></div>'+note+xNote+xeP+(per90?'<div class=\"muted\" style=\"padding:0 4px 10px\">'+L('只统计出场满 '+mn+' 分钟的球员。',LF('Players with at least {0} minutes.',[mn]))+'</div>':'')+playersTable(p.players,sort==='ga'||per90||diff?'':sort,false,extra,emptyMsg);\n    if(sort==='goals'){const sb=$('#sv'),g=s=>api('/api/players?league='+lg+'&sort='+s+'&from='+encodeURIComponent(parseYmd(f.from).toISOString())+'&to='+encodeURIComponent(addDays(parseYmd(f.to),1).toISOString())).then(x=>x.players).catch(()=>null);const [x1,x2,x3]=await Promise.all([g('xa'),g('gmxg'),g('xgmg')]);if(sb&&$('#sv')===sb)sb.innerHTML=statsLead(p.players,x1,x2,x3)}\n  }catch(e){err(e)}\n}\n// finishing: goals vs xG, with the normal random swing (Poisson: sd ≈ √xG) so a gap is only called real when it is beyond luck\nfunction finVerdict(g,x,what){\n  if(x<3)return L('机会总量还太少（'+what+'不到 3），差距主要是运气，暂时看不出水平。',LF('Too few chances so far (under 3 {0}); any gap is mostly luck.',[what]));\n  const z=(g-x)/Math.sqrt(x);\n  if(z>=2)return L('明显多于机会应得的，超出了随机波动：可能是真本事，也可能是运气好。这样的超出往往会部分回落。','Well above what the chances were worth, beyond random swing: real skill or a hot streak. Gaps like this often shrink later.');\n  if(z>=1)return L('略多于机会应得的，但还在正常波动范围内。','A bit above the chances, but within normal swing.');\n  if(z>-1)return L('和机会质量基本相符。','In line with the chances.');\n  if(z>-2)return L('略少于机会应得的，仍在正常波动范围内。','A bit below the chances, still within normal swing.');\n  return L('明显少于机会应得的，超出了随机波动：机会不差，是没把握住。','Well below what the chances were worth, beyond random swing: good chances, not taken.');\n}\nfunction finishHTML(ms){\n  const c=ms.filter(m=>m.hasx||m.xe);const mins=ms.reduce((s,m)=>s+(m.mins||0),0),cm=c.reduce((s,m)=>s+(m.mins||0),0);\n  if(!c.length||cm<90)return '';\n  const S=k=>c.reduce((s,m)=>s+(+m[k]||0),0);\n  const g=S('goals'),xg=S('xg'),a=S('assists'),xa=S('xa'),sh=S('shots'),sot=S('sot');\n  const sd=v=>Math.sqrt(Math.max(v,0.5));\n  const row=(lab,act,exp,what)=>{const d=act-exp,band=2*sd(exp);\n    return '<div style=\"padding:10px 12px;border-top:1px solid var(--line)\"><div style=\"display:flex;justify-content:space-between;align-items:baseline\"><b>'+lab+'</b><span><b style=\"font-size:18px\">'+act+'</b> <span class=\"muted\">vs '+exp.toFixed(1)+'</span> <b style=\"color:'+(exp>=3&&Math.abs(d)>=2*sd(exp)?(d>0?'var(--acc)':'#e06c5a'):'var(--sub)')+'\">'+(d>0?'+':'')+d.toFixed(1)+'</b></span></div>'+\n      '<div class=\"muted\" style=\"margin-top:4px\">'+L('正常波动约 ±'+band.toFixed(1)+'。',LF('Normal swing about ±{0}.',[band.toFixed(1)]))+' '+finVerdict(act,exp,what)+'</div></div>'};\n  let h='<div class=\"card\"><h3>'+L('射术：进球 vs xG','Finishing: goals vs xG')+'</h3>';\n  h+=row(L('进球','Goals'),g,xg,'xG')+row(L('助攻','Assists'),a,xa,'xA');\n  if(sh)h+='<div class=\"muted\" style=\"padding:10px 12px;border-top:1px solid var(--line)\">'+L('每次射门 xG '+(xg/sh).toFixed(2)+'（机会质量），射正率 '+Math.round(100*sot/sh)+'%，'+sh+' 次射门。',LF('xG per shot {0} (chance quality), {1}% on target, {2} shots.',[(xg/sh).toFixed(2),Math.round(100*sot/sh),sh]))+'</div>';\n  h+='<div class=\"legend\">'+(cm<mins?L('只统计有详细数据的比赛（'+cm+'/'+mins+' 分钟）。',LF('Only matches with detailed stats ({0}/{1} min).',[cm,mins]))+' ':'')+L('xG 含点球。','xG includes penalties.')+'</div>'+xeNote(c.filter(m=>m.xe).length)+'</div>';\n  return h;\n}\nasync function vPlayer(id,q){\n  navOn('');setHead((T('球员')),true);\n  const f=rangeFilters(q);\n  app.innerHTML='<div class=\"card\">'+f.html+('</div><div class=\"loading\">'+T('加载中')+'…</div>');bindFilters('#/p/'+id,q);\n  try{\n    const r=await api('/api/player/'+id+'?from='+encodeURIComponent(parseYmd(f.from).toISOString())+'&to='+encodeURIComponent(addDays(parseYmd(f.to),1).toISOString()));\n    const ms=r.matches;\n    if(!ms.length){app.querySelector('.loading').outerHTML=('<div class=\"card\"><div class=\"empty\">'+T('这个时间段内没有出场记录')+'</div></div>');return}\n    setHead(ms[0].name,true);\n    let CMP=null;try{CMP=JSON.parse(localStorage.getItem('cmp')||'null')}catch(e){}\n    const other=CMP&&String(CMP.id)!==String(id)?CMP:null;\n    const cmpBtn='<button class=\"star\" id=\"cmpbtn\">'+(other?L('⚖ 和 '+esc(other.name)+' 对比',LF('⚖ Compare with {0}',[esc(other.name)])):L('⚖ 加入对比','⚖ Add to compare'))+'</button>';\n    const TT={apps:ms.length,starts:0,mins:0,goals:0,assists:0,shots:0,sot:0,yc:0,rc:0,saves:0,conc:0};ms.forEach(m=>{for(const k in TT)if(k!=='apps')TT[k]+=m[k==='starts'?'starter':k]||0});\n    const box=(v,l)=>'<div style=\"flex:1;text-align:center;padding:10px 0\"><div style=\"font-size:20px;font-weight:800\">'+v+'</div><div class=\"muted\">'+l+'</div></div>';\n    const gk=/^G/.test(ms[0].pos||'');\n    let h='<div class=\"card\"><h3>'+esc(ms[0].name)+' <span>'+esc(TN(ms[0].tname||''))+((r.pos||ms[0].pos)?' · '+esc(r.pos||ms[0].pos):'')+'</span></h3><div style=\"display:flex\">'+box(TT.apps,(T('出场')))+box(TT.mins,(T('分钟')))+(gk?box(TT.saves,(T('扑救')))+box(TT.conc,(T('失球'))):box(TT.goals,(T('进球')))+box(TT.assists,(T('助攻'))))+'</div><div style=\"display:flex;border-top:1px solid var(--line)\">'+box(TT.starts,(T('首发')))+box(TT.shots,(T('射门')))+box(TT.sot,(T('射正')))+box(TT.yc+'/'+TT.rc,(T('黄/红')))+'</div><div style=\"padding:0 12px 12px\">'+cmpBtn+'</div></div>';\n    h+='<div id=\"pv\"></div>';if(!gk)h+=finishHTML(ms);\n    h+=rcurveHTML(ms);\n    h+='<div class=\"card\" id=\"rating\"><h3>'+L('系统评分','System rating')+'</h3><div class=\"loading\">'+T('加载中')+'…</div></div>';\n    h+='<div class=\"card\" id=\"similar\"><h3>'+L('风格相似的球员','Similar players')+'</h3><div class=\"loading\">'+T('加载中')+'…</div></div>';\n    h+=('<div class=\"card\"><h3>'+T('逐场数据')+'</h3><div class=\"scroll\"><table><tr><th class=\"l\">'+T('日期')+'</th><th class=\"l\">'+T('对手')+'</th><th>'+T('比分')+'</th><th>'+T('分钟')+'</th><th>'+T('进球')+'</th><th>'+T('助攻')+'</th><th>xG</th><th>xA</th><th>'+T('射门')+'</th><th>'+T('射正')+'</th><th>'+T('黄')+'</th><th>'+T('红')+'</th><th>'+L('评分','Rating')+'</th></tr>')+\n      ms.map(m=>{const home=m.team_id===m.home_id;const opp=home?m.away_name:m.home_name;const oppId=home?m.away_id:m.home_id;return '<tr><td class=\"l\"><a href=\"#/m/'+m.match_id+'\">'+md(m.kickoff)+'</a><br><span class=\"muted\">'+(LZ[m.league]||'')+'</span></td><td class=\"tn\"><a href=\"#/m/'+m.match_id+'\">'+logo(oppId)+'<span>'+esc(TN(opp))+'</span><i style=\"font-style:normal;flex:none;font-size:11px;line-height:16px;color:var(--sub);border:1px solid var(--line);border-radius:4px;padding:0 4px\">'+(home?L('主','H'):(LANG==='es'?'V':L('客','A')))+'</i></a></td><td>'+m.home_score+'-'+m.away_score+'</td><td>'+m.mins+(m.starter?'':'<span class=\"muted\">*</span>')+'</td><td>'+(m.goals?'<b>'+m.goals+'</b>':0)+'</td><td>'+(m.assists?'<b>'+m.assists+'</b>':0)+'</td><td>'+(m.xg==null?'–':(m.xe?'≈':'')+(+m.xg).toFixed(2))+'</td><td>'+(m.xa==null?'–':(m.xe?'≈':'')+(+m.xa).toFixed(2))+'</td><td>'+m.shots+'</td><td>'+m.sot+'</td><td>'+m.yc+'</td><td>'+m.rc+'</td><td>'+(rbadge(m.r)||'–')+'</td></tr>'}).join('')+('</table></div><div class=\"legend\">* '+L('替补登场；主/客 指本场是主场还是客场','came off the bench; H/A = home or away')+'</div>'+xeNote(ms.filter(m=>m.xe).length)+'</div>');\n    app.querySelector('.loading').outerHTML=h;\n    const cb=$('#cmpbtn');if(cb)cb.onclick=()=>{if(other){location.hash='#/cmp?a='+other.id+'&b='+id+'&from='+f.from+'&to='+f.to;return}\n      try{localStorage.setItem('cmp',JSON.stringify({id:String(id),name:ms[0].name}))}catch(e){}cb.textContent=L('已加入 ✓ 再打开另一名球员点「对比」','Added ✓ Open another player and tap Compare')};\n    loadRating(id,ms);loadSimilar(id,q);\n  }catch(e){err(e)}\n}\nasync function loadRating(id,ms){\n  const box=$('#rating');if(!box)return;\n  try{const r=await api('/api/rating/'+id);box.innerHTML=ratingHTML(r);const x=(ms||[]).find(m=>!CUP(m.league))||(ms||[])[0],pb=$('#pv');if(x&&pb){const K=await keymen(x.team_id,x.league);if($('#pv')===pb)pb.innerHTML=playerVerdict(r,K,x.league)}}\n  catch(e){box.innerHTML='<h3>'+L('系统评分','System rating')+'</h3><div class=\"empty\">'+L('数据不足，暂时无法评分','Not enough data to rate yet')+'</div>'}\n}\n// radar + bars: percentile against every player in the same position with 450+ minutes this season\nfunction pctlHTML(r){\n  const P=r.pctl,rows=P.rows,n=rows.length,G={FWD:L('前锋','forwards'),MID:L('中场','midfielders'),DEF:L('后卫','defenders'),GK:L('门将','goalkeepers')};\n  const col=p=>p>=80?'#16a34a':p>=60?'#65a30d':p>=40?'#ca8a04':p>=20?'#ea580c':'#dc2626';\n  const nm=x=>L(x.zh,E(x.en)),fv=x=>x.pct?Math.round(x.v*100)+'%':(Math.round(x.v*100)/100).toFixed(2);\n  const S=300,c=S/2,R=96,pt=(i,f)=>{const a=-Math.PI/2+2*Math.PI*i/n;return[c+Math.cos(a)*R*f,c+Math.sin(a)*R*f]};\n  let svg='<svg viewBox=\"-60 0 '+(S+120)+' '+S+'\" style=\"width:100%;max-width:360px;display:block;margin:4px auto 0\" role=\"img\" aria-label=\"'+L('同位置百分位雷达图','Percentile radar')+'\">';\n  for(const f of [0.25,0.5,0.75,1])svg+='<polygon points=\"'+rows.map((_,i)=>pt(i,f).join(',')).join(' ')+'\" fill=\"none\" stroke=\"#dfe5e2\" stroke-width=\"1\"/>';\n  rows.forEach((_,i)=>{const[x,y]=pt(i,1);svg+='<line x1=\"'+c+'\" y1=\"'+c+'\" x2=\"'+x+'\" y2=\"'+y+'\" stroke=\"#dfe5e2\" stroke-width=\"1\"/>'});\n  svg+='<polygon points=\"'+rows.map((x,i)=>pt(i,Math.max(0.03,x.p/100)).join(',')).join(' ')+'\" fill=\"rgba(22,163,74,.18)\" stroke=\"#16a34a\" stroke-width=\"2\" stroke-linejoin=\"round\"/>';\n  rows.forEach((x,i)=>{const[px,py]=pt(i,Math.max(0.03,x.p/100));svg+='<circle cx=\"'+px+'\" cy=\"'+py+'\" r=\"3.5\" fill=\"'+col(x.p)+'\"/>';\n    const[lx,ly]=pt(i,1.2);const anc=Math.abs(lx-c)<8?'middle':lx<c?'end':'start';\n    svg+='<text x=\"'+lx+'\" y=\"'+ly+'\" text-anchor=\"'+anc+'\" dominant-baseline=\"middle\" font-size=\"12\" fill=\"#5b6660\">'+esc(L(x.zh.replace(/（.*）/,''),E(x.en).replace(/ \\(.*\\)/,'')))+'</text>'});\n  svg+='</svg>';\n  let h='<div class=\"rsec\">'+L('同位置百分位',LF('Percentile vs {0}',[G[r.grp]]))+'</div>'+svg+'<div style=\"padding:0 12px 6px\">'+\n    rows.map(x=>'<div class=\"rrow\"><div class=\"rname\">'+nm(x)+'</div><div class=\"rbar\"><i style=\"width:'+Math.max(2,x.p)+'%;background:'+col(x.p)+'\"></i></div><div class=\"rval\"><b>'+x.p+'</b> <span class=\"muted\">'+fv(x)+'</span></div></div>').join('')+'</div>';\n  h+='<div class=\"legend\">'+L('数字表示本赛季在 '+P.pool+' 名出场满 450 分钟的'+G[r.grp]+'里超过了百分之多少的人（每90分钟数据，含欧战）。50 是中位数，80 以上属于前 20%。',LF('Share of the {0} {1} with 450+ minutes this season that he beats (per 90, incl. UEFA games). 50 is the median; 80+ is the top 20%.',[P.pool,G[r.grp]]))+'</div>';\n  return h;\n}\nfunction ratingHTML(r){\n  const f1=x=>x==null||!isFinite(x)?'–':(Math.round(x*100)/100).toFixed(2);\n  const pc=x=>x==null||!isFinite(x)?'–':Math.round(x*100)+'%';\n  const fv=(row,x)=>row.pct?pc(x):f1(x);\n  const col=s=>s>=65?'#16a34a':s>=45?'#ca8a04':'#dc2626';\n  const row=(name,s,label)=>'<div class=\"rrow\"><div class=\"rname\">'+name+'</div><div class=\"rbar\"><i style=\"width:'+(s==null?0:s)+'%;background:'+(s==null?'#9ca3af':col(s))+'\"></i></div><div class=\"rval\"><b>'+(s==null?'–':s)+'</b> '+label+'</div></div>';\n  const fs=r.form.score,fit=r.fit.score,lv=r.level.score;\n  const fl=fs==null?L('场次太少','Too few games'):fs>=65?L('火热','Hot'):fs>=45?L('正常','Normal'):fs>=30?L('偏低迷','Below par'):L('低迷','Slump');\n  const ll=lv==null?L('数据不足','No data'):lv>=75?L('顶尖','Elite'):lv>=60?L('出色','Very good'):lv>=45?L('中等','Average'):L('偏弱','Below average');\n  const fitl=fit>=70?L('核心','Key player'):fit>=50?L('合适','Good fit'):L('一般','Loose fit');\n  const CV={peak:L('正处于巅峰期','At his peak'),rising:L('还在上升期','Still rising'),holding:L('过了巅峰年龄，但水平还在','Past peak age, level holding'),declining:L('已过巅峰，近几季在下滑','Past his peak, declining'),below:L('本赛季低于往年最好水平','Below his best seasons'),pending:L('往期数据补充中','Past seasons loading'),nohist:L('没有往期五大联赛数据','No past top-5 league data')};\n  const V={hot:L('状态火热','In great form'),normal:L('状态正常','Form is normal'),dip:L('暂时状态不好，调整调整就可以','A temporary dip, should bounce back'),decline:L('不只是近期问题，可能在走下坡','More than a dip: possible decline'),insufficient:L('出场太少，暂时没法判断','Too few appearances to judge')};\n  const G={FWD:L('前锋','Forward'),MID:L('中场','Midfielder'),DEF:L('后卫','Defender'),GK:L('门将','Goalkeeper')};\n  const nm=x=>L(x.zh,E(x.en));\n  const why=[];const F=r.finishing||{};\n  if(r.cause==='finishing'&&F.xgR!=null)why.push(L('拿到的机会质量没降（xG 是平时的 '+pc(F.xgR)+'），但最近 '+r.form.n+' 场预期能进 '+f1(F.xg)+' 个，实际少进了 '+f1(-F.gMinusXg)+' 个。机会还在，主要是临门一脚的问题，这类低迷通常会自己回来。',LF('Chance quality held up (xG at {0} of usual), but he scored {1} fewer than the {2} expected in the last {3}. He still gets chances; finishing slumps like this usually correct themselves.',[pc(F.xgR),f1(-F.gMinusXg),f1(F.xg),r.form.n])));\n  else if(r.cause==='finishing')why.push(L('射门没少，但进球转化率掉了。机会还在，主要是把握率下降，这类低迷通常是暂时的。','Shots held up but conversion fell. He still gets chances; this is usually temporary.'));\n  if(r.cause==='chances')why.push(F.xgR!=null?L('拿到的机会质量下降了（xG 只有平时的 '+pc(F.xgR)+'），更像是战术或球队给不到好球，不完全是他自己的问题。',LF('His chance quality fell (xG at {0} of usual): more about tactics and service than his own finishing.',[pc(F.xgR)])):L('射门变少了，拿到的机会少了，更像是战术或球队的问题。','Fewer shots: fewer chances, which points to tactics or the team.'));\n  if(r.cause==='involvement')why.push(L('机会质量和把握都还行，主要是参与进攻的次数（传球、创造机会）少了。','Chance quality and finishing are fine; he is simply less involved (passes, chances created).'));\n  if(r.cause==='team')why.push(L('这个位置的表现很受球队整体影响，下面是他自己几项数据的变化。','This position depends a lot on the team; below is how his own numbers changed.'));\n  for(const c of r.changes||[])why.push(L(c.zh+' 每90分钟 '+f1(c.recent)+'，平时 '+f1(c.usual)+'（'+(c.ratio<1?'少了 '+pc(1-c.ratio):'多了 '+pc(c.ratio-1))+'）',LF('{0} per 90: {1} vs {2} usually ({3}{4})',[E(c.en),f1(c.recent),f1(c.usual),c.ratio<1?'-':'+',pc(Math.abs(c.ratio-1))])));\n  if(r.form.n&&r.form.st<r.form.n)why.push(L('最近 '+r.form.n+' 场里有 '+(r.form.n-r.form.st)+' 场是替补登场。',LF('{0} of the last {1} games were off the bench.',[r.form.n-r.form.st,r.form.n])));\n  if(r.teamDown)why.push(L('球队最近5场场均 '+f1(r.team_recent.pts/r.team_recent.n)+' 分，赛季平均 '+f1(r.team_all.pts/r.team_all.n)+' 分，球队整体在下滑。',LF('The team averages {0} pts in the last 5 vs {1} for the season: the whole team has dipped.',[f1(r.team_recent.pts/r.team_recent.n),f1(r.team_all.pts/r.team_all.n)])));\n  const lvItem=x=>x.pct?L(x.zh+' '+pc(x.v)+'（同位置平均 '+pc(x.norm)+'）',LF('{0} {1} (position avg {2})',[E(x.en),pc(x.v),pc(x.norm)])):L(x.zh+' 每90分钟 '+f1(x.v)+'，是同位置平均的 '+f1(x.ratio)+' 倍',LF('{0} {1} per 90, {2}× the position average',[E(x.en),f1(x.v),f1(x.ratio)]));\n  const fw=[];\n  fw.push(L('出场时间占球队全部比赛的 '+pc(r.fit.minsShare),LF('Played {0} of the team\\'s minutes',[pc(r.fit.minsShare)])));\n  if(r.fit.invShare!=null)fw.push(L('他在场时，参与了球队 '+pc(r.fit.invShare)+' 的进球',LF('Involved in {0} of team goals while playing',[pc(r.fit.invShare)])));\n  const W=r.fit.with,WO=r.fit.without;\n  if(W.n>=3&&WO.n>=3)fw.push(L('他首发时球队场均 '+f1(W.pts/W.n)+' 分、丢 '+f1(W.ga/W.n)+' 球；不首发时 '+f1(WO.pts/WO.n)+' 分、丢 '+f1(WO.ga/WO.n)+' 球（'+WO.n+' 场）',LF('With him starting: {0} pts and {1} conceded per game; without: {2} pts, {3} conceded ({4} games)',[f1(W.pts/W.n),f1(W.ga/W.n),f1(WO.pts/WO.n),f1(WO.ga/WO.n),WO.n])));\n  else if(W.n<3)fw.push(L('很少首发，主要是替补出场','Rarely starts; mostly comes off the bench'));\n  else fw.push(L('几乎场场首发，没法比较有他和没他的差别','Starts almost every game, so with/without can\\'t be compared'));\n  let cl=CV[r.career.state]||'';\n  if(r.age)cl=L(r.age+' 岁，'+G[r.grp]+'的巅峰一般在 '+r.window[0]+'–'+r.window[1]+' 岁。',LF('Age {0}; {1}s usually peak at {2}–{3}. ',[r.age,G[r.grp].toLowerCase(),r.window[0],r.window[1]]))+cl;\n  if(r.career.state==='pending'&&r.prog&&r.prog.total)cl+=L('（已补 '+pc(1-r.prog.left/r.prog.total)+'）',LF(' ({0} done)',[pc(1-r.prog.left/r.prog.total)]));\n  let h='<h3>'+L('系统评分','System rating')+' <span>'+G[r.grp]+'</span></h3>';\n  h+='<div class=\"rverdict\" style=\"border-color:'+(fs==null?'#9ca3af':col(fs))+'\">'+V[r.verdict]+'</div>';\n  h+='<div style=\"padding:4px 12px 8px\">'+row(L('近期状态','Form'),fs,fl)+row(L('能力水平','Level'),lv,ll)+row(L('球队适配','Team fit'),fit,fitl)+'<div class=\"rrow\"><div class=\"rname\">'+L('生涯阶段','Career')+'</div><div class=\"rtext\">'+cl+'</div></div></div>';\n  if(!r.detailed)h+='<div class=\"legend\">'+L('这名球员的抢断、传球、xG 等详细数据还在后台补充，补齐前评分主要依据进球和射门。','Detailed stats (tackles, passes, xG) for this player are still loading; until then the rating leans on goals and shots.')+'</div>';\n  if(why.length)h+='<div class=\"rsec\">'+(r.verdict==='dip'||r.verdict==='decline'?L('为什么','Why'):L('最近的变化','Recent changes'))+'</div><ul class=\"rlist\">'+why.map(x=>'<li>'+x+'</li>').join('')+'</ul>';\n  if(r.level.strengths.length||r.level.weak.length){\n    h+='<div class=\"rsec\">'+L('和同位置球员比','Vs players in his position')+'</div><ul class=\"rlist\">'+r.level.strengths.map(x=>'<li>💪 '+lvItem(x)+'</li>').join('')+r.level.weak.map(x=>'<li>⚠️ '+lvItem(x)+'</li>').join('')+'</ul>';\n  }\n  if(r.pctl)h+=pctlHTML(r);\n  h+='<div class=\"rsec\">'+L('适配度','Fit')+'</div><ul class=\"rlist\">'+fw.map(x=>'<li>'+x+'</li>').join('')+'</ul>';\n  h+='<div class=\"rsec\">'+L('最近 '+r.form.n+' 场 vs 平时（每90分钟）',LF('Last {0} vs usual (per 90)',[r.form.n]))+'</div><div class=\"scroll\"><table><tr><th class=\"l\"></th><th>'+L('最近','Recent')+'</th><th>'+L('平时','Usual')+'</th><th>'+L('同位置平均','Position avg')+'</th></tr>'+\n    r.table.map(x=>'<tr><td class=\"l\">'+nm(x)+'</td><td>'+fv(x,x.recent)+'</td><td>'+fv(x,x.usual)+'</td><td class=\"muted\">'+(x.norm==null?'':fv(x,x.norm))+'</td></tr>').join('')+'</table></div>';\n  const S=r.career.seasons||[],gk=r.grp==='GK',def=r.grp==='DEF';\n  if(S.length){\n    h+='<div class=\"rsec\">'+L('分赛季','By season')+'</div><div class=\"scroll\"><table><tr><th class=\"l\">'+L('赛季','Season')+'</th><th>'+L('出场','Apps')+'</th><th>'+L('分钟','Mins')+'</th>'+(gk?'<th>'+L('扑救率','Save %')+'</th>':def?'<th>'+L('抢断+拦截/90','Tkl+Int/90')+'</th><th>'+L('成功传球/90','Acc. passes/90')+'</th>':'<th>'+L('进球','G')+'</th><th>'+L('助攻','A')+'</th><th>'+L('每90 G+A','G+A/90')+'</th>')+'</tr>'+\n      S.map(x=>'<tr><td class=\"l\">'+x.s+'/'+String((x.s+1)%100).padStart(2,'0')+'</td><td>'+x.n+'</td><td>'+x.mins+'</td>'+(gk?'<td>'+pc((x.sv+x.cc)?x.sv/(x.sv+x.cc):null)+'</td>':def?'<td>'+f1(x.tkint)+'</td><td>'+f1(x.pasa)+'</td>':'<td>'+x.g+'</td><td>'+x.a+'</td><td>'+f1(x.mins?(x.g+x.a)*90/x.mins:null)+'</td>')+'</tr>').join('')+'</table></div>';\n    if(r.career.state==='pending')h+='<div class=\"legend\">'+L('往期赛季（五大联赛）正在后台补充，补齐后这里会自动更新。24/25 赛季只有进球射门数据。','Past top-5 league seasons are loading in the background. 2024/25 only has goals and shots.')+'</div>';\n  }\n  h+='<div class=\"legend\">'+L('根据 ESPN 的比赛数据自动估算，「同位置平均」指本赛季五大联赛和欧战里同位置球员的平均水平，仅供参考。','Estimated from ESPN match data. “Position avg” is the average for players in the same position this season. Treat it as a guide.')+'</div>';\n  return h;\n}\nasync function vCompare(q){\n  navOn('');setHead(L('球员对比','Compare players'),true);\n  const a=q.get('a'),b=q.get('b');const f=rangeFilters(q);\n  app.innerHTML='<div class=\"card\">'+f.html+'</div><div class=\"loading\">'+T('加载中')+'…</div>';bindFilters('#/cmp',q);\n  if(!/^\\d+$/.test(a||'')||!/^\\d+$/.test(b||'')){app.querySelector('.loading').outerHTML='<div class=\"card\"><div class=\"empty\">'+L('先在球员页点「加入对比」','Tap “Add to compare” on a player page first')+'</div></div>';return}\n  try{\n    const rng='?from='+encodeURIComponent(parseYmd(f.from).toISOString())+'&to='+encodeURIComponent(addDays(parseYmd(f.to),1).toISOString());\n    const [ra,rb,qa,qb]=await Promise.all([api('/api/player/'+a+rng),api('/api/player/'+b+rng),api('/api/rating/'+a).catch(()=>null),api('/api/rating/'+b).catch(()=>null)]);\n    const sum=r=>{const ms=r.matches,t={apps:ms.length,starts:0,mins:0,goals:0,assists:0,shots:0,sot:0,yc:0,rc:0,saves:0,conc:0};ms.forEach(m=>{for(const k in t)if(k!=='apps')t[k]+=m[k==='starts'?'starter':k]||0});\n      const m0=ms[0]||{};t.name=m0.name||'';t.team=m0.tname||'';t.team_id=m0.team_id;t.pos=r.pos||ms.map(m=>m.pos).find(p=>p&&p!=='SUB')||'';t.ga=t.goals+t.assists;\n      const p9=v=>t.mins?v*90/t.mins:0;t.g90=p9(t.goals);t.a90=p9(t.assists);t.ga90=p9(t.ga);t.s90=p9(t.shots);t.acc=t.shots?t.sot/t.shots*100:0;t.sv90=p9(t.saves);t.c90=p9(t.conc);return t};\n    const A=sum(ra),B=sum(rb);\n    if(!A.apps||!B.apps){app.querySelector('.loading').outerHTML='<div class=\"card\"><div class=\"empty\">'+L('有球员在这个时间段内没有出场记录','One of the players has no appearances in this period')+'</div></div>';return}\n    const gk=/^G/.test(A.pos)&&/^G/.test(B.pos);\n    const rows=[['apps',T('出场'),0],['starts',T('首发'),0],['mins',T('分钟'),0],['goals',T('进球'),0],['assists',T('助攻'),0],['ga',T('进球+助攻'),0],['g90',L('每90分钟进球','Goals / 90'),2],['a90',L('每90分钟助攻','Assists / 90'),2],['ga90',L('每90分钟进球+助攻','G+A / 90'),2],['shots',T('射门'),0],['s90',L('每90分钟射门','Shots / 90'),2],['acc',L('射正率 %','Shot accuracy %'),0]]\n      .concat(gk?[['saves',T('扑救'),0],['sv90',L('每90分钟扑救','Saves / 90'),2],['conc',T('失球'),0,1],['c90',L('每90分钟失球','Conceded / 90'),2,1]]:[])\n      .concat([['yc',T('黄牌'),0,1],['rc',T('红牌'),0,1]]);\n    const cell=(v,o,d,low,side)=>{const win=low?v<o:v>o;return '<td class=\"v'+(side?' l':'')+(win?' win':'')+'\">'+(+v).toFixed(d)+'</td>'};\n    const head=t=>'<a href=\"#/p/'+(t===A?a:b)+'\">'+esc(t.name)+'<div class=\"muted\" style=\"font-weight:400;font-size:12px\">'+esc(TN(t.team))+(t.pos?' · '+esc(t.pos):'')+'</div></a>';\n    let h=cmpVerdict(A,B,qa,qb)+'<div class=\"card\"><div class=\"cmp-h\">'+head(A)+'<span class=\"vs\">vs</span>'+head(B)+'</div><table class=\"cmp\">'+rows.map(([k,lab,d,low])=>'<tr>'+cell(A[k],B[k],d,low,1)+'<td class=\"k\">'+lab+'</td>'+cell(B[k],A[k],d,low,0)+'</tr>').join('')+'</table></div>';\n    h+='<div class=\"muted\" style=\"padding:0 4px 10px\">'+L('数据只统计本站收录的五大联赛和欧战比赛。','Only matches in the top 5 leagues and UEFA cups are counted.')+'</div>';\n    app.querySelector('.loading').outerHTML=h;\n  }catch(e){err(e)}\n}\n// ---------- v20: per-match ratings ----------\nconst rcol=v=>v>=8?'#15803d':v>=7?'#16a34a':v>=6.5?'#65a30d':v>=6?'#ca8a04':'#dc2626';\nconst rbadge=v=>v==null?'':'<span class=\"rt\" style=\"background:'+rcol(v)+'\">'+(+v).toFixed(1)+'</span>';\nconst RATE_NOTE=()=>L('单场评分按本场数据计算：进球、助攻、xG/xA、创造机会、过人、传球、抢断拦截、解围封堵、对抗争顶、扑救，加上球队赛果和零封；红黄牌和失误扣分。6.0 为及格线，首发球员平均约 6.8，出场不到 10 分钟不评分。没有详细数据的比赛只按进球、助攻、射门等基础数据估算，分数会更集中。','Match ratings use this game only: goals, assists, xG/xA, chances created, dribbles, passing, tackles and interceptions, clearances and blocks, duels, saves, plus the result and clean sheets; cards and losses of possession cost points. 6.0 is a pass mark and starters average about 6.8. Under 10 minutes is not rated. Without detailed stats only goals, assists and shots count, so ratings sit closer together.');\nfunction motmHTML(m,d){\n  const R=m.ratings;if(!R||!R.motm)return '';\n  let p=null,team=null;for(const side of ['home','away']){const TM=d.teams[side];const x=TM&&TM.players.find(y=>y.id===R.motm);if(x){p=x;team=TM}}\n  if(!p)return '';\n  const all=[];for(const side of ['home','away']){const TM=d.teams[side];if(TM)for(const x of TM.players)if(R.r[x.id]!=null)all.push([R.r[x.id],x,TM])}\n  all.sort((a,b)=>b[0]-a[0]);\n  return '<div class=\"card\"><h3>'+L('全场最佳','Player of the match')+' <span>'+(R.full?L('按详细数据','detailed stats'):L('仅基础数据','basic stats only'))+'</span></h3><a class=\"pl\" href=\"#/p/'+p.id+'\"><span class=\"no\">⭐</span><span class=\"nm\"><b>'+esc(p.name)+'</b> <span class=\"muted\">'+esc(TN(team.name))+'</span></span><span class=\"ps\">'+rbadge(R.r[p.id])+'</span></a>'+\n    '<div class=\"legend\">'+L('本场评分前五：','Top five: ')+all.slice(0,5).map(([v,x])=>esc(x.short||x.name)+' '+v.toFixed(1)).join(' · ')+'</div></div>';\n}\n// ---------- v20: xG timeline ----------\n// some matches use our own xG estimate because ESPN gave none\nconst XE1=()=>L('≈ ESPN 没有提供这场的 xG，这里是本站按射门位置和文字直播估算的值。','≈ ESPN gave no xG for this match; these are our own estimates from shot positions and commentary.');\nconst xeNote=n=>n>0?'<div class=\"legend\">'+L('≈ 其中 '+n+' 场 ESPN 没有提供 xG，用本站按射门位置和文字直播估算的值代替。',LF('≈ ESPN gave no xG for {0} of these matches; our own estimates from shot positions and commentary are used instead.',[n]))+'</div>':'';\nfunction xgHTML(m,X){\n  if(!X||!X.pts||!X.pts.length)return '<div class=\"card\"><div class=\"empty\">'+L('这场比赛没有逐脚射门数据','No shot-by-shot data for this match')+'</div></div>';\n  const P=X.pts,maxM=Math.max(90,...P.map(p=>p[0]+1)),cum=[[0],[0]];\n  const steps=[[[0,0]],[[0,0]]];\n  for(const p of P){if(p[3]&16)continue;const s=steps[p[1]];const prev=s[s.length-1][1];s.push([p[0],prev]);s.push([p[0],+(prev+p[2]).toFixed(3)])}\n  for(const s of steps)s.push([maxM,s[s.length-1][1]]);\n  const top=Math.max(0.5,X.tot[0],X.tot[1])*1.12;\n  const x=v=>34+300*v/maxM,y=v=>150-128*v/top,col=['var(--acc)','var(--lose)'];\n  let svg='<svg viewBox=\"0 0 350 180\" style=\"width:100%;height:190px;color:var(--sub)\" role=\"img\" aria-label=\"'+L('累计 xG 走势','Cumulative xG')+'\"><g font-size=\"10\" fill=\"currentColor\">';\n  for(const t of [0,15,30,45,60,75,90])if(t<=maxM)svg+='<text x=\"'+x(t)+'\" y=\"166\" text-anchor=\"middle\">'+t+'\\'</text>';\n  svg+='<path d=\"M'+x(45)+' 18 V150\" stroke=\"currentColor\" stroke-dasharray=\"3 3\" fill=\"none\" opacity=\".5\"/><path d=\"M34 150 H334\" stroke=\"currentColor\" fill=\"none\" opacity=\".4\"/>';\n  for(const v of [0,top/2,top])svg+='<text x=\"30\" y=\"'+(y(v)+3)+'\" text-anchor=\"end\">'+v.toFixed(1)+'</text>';\n  steps.forEach((s,j)=>{svg+='<polyline fill=\"none\" stroke=\"'+col[j]+'\" stroke-width=\"2.2\" points=\"'+s.map(([a,b])=>x(a).toFixed(1)+','+y(b).toFixed(1)).join(' ')+'\"/>'});\n  // goals: on the scoring side's line; own goals as a hollow marker\n  const at=(side,min)=>{const s=steps[side];let v=0;for(const [a,b] of s)if(a<=min)v=b;return v};\n  for(const p of P)if(p[3]&1){const side=p[1];svg+='<circle cx=\"'+x(p[0]).toFixed(1)+'\" cy=\"'+y(at(side,p[0])).toFixed(1)+'\" r=\"5\" fill=\"'+(p[3]&16?'var(--card)':col[side])+'\" stroke=\"'+col[side]+'\" stroke-width=\"2\"><title>'+esc(p[0]+'\\' '+(p[4]||'')+(p[3]&16?' '+L('乌龙','OG'):''))+'</title></circle>'}\n  svg+='</g></svg>';\n  const w=X.wdl,pc=v=>Math.round(v*100)+'%';\n  const act=m.home_score>m.away_score?0:m.home_score===m.away_score?1:2,best=w.indexOf(Math.max(...w));\n  const verdict=act===best?L('比分和场面相符。','The score matched the chances.'):L('比分和场面不符：按机会质量最可能的结果是'+[TN(m.home_name)+'赢','平局',TN(m.away_name)+'赢'][best]+'。',LF('The score went against the chances: the likeliest result on chance quality was {0}.',[[LF('{0} win',[TN(m.home_name)]),E('a draw'),LF('{0} win',[TN(m.away_name)])][best]]));\n  let h='<div class=\"card\"><h3>'+L('xG 走势','xG timeline')+' <span>'+L('累计预期进球','cumulative expected goals')+(X.est?' · <b>≈ '+L('估算','estimated')+'</b>':'')+'</span></h3>'+(X.est?'<div class=\"legend\">'+XE1()+'</div>':'')+'<div class=\"legend\"><b style=\"color:var(--acc)\">━━</b> '+esc(TN(m.home_name))+' <b>'+X.tot[0].toFixed(2)+'</b>　<b style=\"color:var(--lose)\">━━</b> '+esc(TN(m.away_name))+' <b>'+X.tot[1].toFixed(2)+'</b>　● '+L('进球','goal')+'</div>'+svg+\n    '<div class=\"pv-prob\" style=\"padding:0 12px\"><div class=\"nm\"><span>'+esc(TN(m.home_name))+' '+L('胜','win')+'</span><span>'+L('平','Draw')+'</span><span>'+esc(TN(m.away_name))+' '+L('胜','win')+'</span></div>'+probBar(w[0],w[1],w[2])+'</div>'+\n    '<div class=\"legend\">'+L('按两队每脚射门的质量，这场比赛重踢很多次的胜平负比例：','If the same chances were replayed many times: ')+esc(TN(m.home_name))+' '+pc(w[0])+' · '+L('平','draw')+' '+pc(w[1])+' · '+esc(TN(m.away_name))+' '+pc(w[2])+L('。','. ')+verdict+'</div></div>';\n  // shot map: home attacks to the right, away to the left\n  const sx=(p)=>p[1]===0?p[5]:100-p[5],sy=(p)=>p[1]===0?p[6]:100-p[6];\n  let map='<svg viewBox=\"0 0 350 230\" style=\"width:100%;max-width:420px;display:block;margin:0 auto\" role=\"img\" aria-label=\"'+L('射门位置','Shot map')+'\"><rect x=\"5\" y=\"5\" width=\"340\" height=\"220\" rx=\"4\" fill=\"#2f7a4f\" opacity=\".12\" stroke=\"currentColor\" stroke-opacity=\".3\"/>';\n  const PX=v=>5+3.4*v,PY=v=>5+2.2*v;\n  map+='<path d=\"M175 5V225M5 '+PY(20.4)+'H'+PX(15.7)+'V'+PY(79.6)+'H5M345 '+PY(20.4)+'H'+PX(84.3)+'V'+PY(79.6)+'H345\" fill=\"none\" stroke=\"currentColor\" stroke-opacity=\".35\"/><circle cx=\"175\" cy=\"115\" r=\"30\" fill=\"none\" stroke=\"currentColor\" stroke-opacity=\".35\"/>';\n  for(const p of P){if(p[5]==null||p[6]==null||(p[3]&16))continue;const r=3+Math.sqrt(p[2])*12;map+='<circle cx=\"'+PX(sx(p)).toFixed(1)+'\" cy=\"'+PY(sy(p)).toFixed(1)+'\" r=\"'+r.toFixed(1)+'\" fill=\"'+(p[3]&1?col[p[1]]:'transparent')+'\" fill-opacity=\"'+(p[3]&1?'.9':'0')+'\" stroke=\"'+col[p[1]]+'\" stroke-width=\"1.5\"><title>'+esc(p[0]+'\\' '+(p[4]||'')+' xG '+p[2].toFixed(2))+'</title></circle>'}\n  map+='</svg>';\n  h+='<div class=\"card\"><h3>'+L('射门位置','Shot map')+' <span>'+esc(TN(m.home_name))+' → · ← '+esc(TN(m.away_name))+'</span></h3>'+map+'<div class=\"legend\">'+L('圆越大机会越好，实心为进球。','Bigger circle = better chance; filled = goal.')+'</div></div>';\n  const kind=f=>f&16?L('乌龙','Own goal'):f&4?L('点球','Penalty'):(f&2?L('头球','Header'):L('射门','Shot'))+(f&8?L('·定位球',' · set piece'):'');\n  const res=f=>f&1?'<b>'+L('进球','Goal')+'</b>':f&128?L('中框','Woodwork'):f&32?L('被扑','Saved'):f&64?L('被封堵','Blocked'):L('偏出','Off target');\n  h+='<div class=\"card\"><h3>'+L('每脚射门','Every shot')+' <span>'+P.length+'</span></h3><div class=\"scroll\"><table><tr><th>'+L('分钟','Min')+'</th><th class=\"l\">'+T('球队')+'</th><th class=\"l\">'+T('球员')+'</th><th class=\"l\">'+L('类型','Type')+'</th><th class=\"l\">'+L('结果','Result')+'</th><th>xG</th></tr>'+\n    P.map(p=>'<tr><td>'+p[0]+'\\'</td><td class=\"l\">'+logo(p[1]?m.away_id:m.home_id)+'</td><td class=\"l\">'+esc(p[4]||'')+'</td><td class=\"l\">'+kind(p[3])+'</td><td class=\"l\">'+res(p[3])+'</td><td>'+(p[3]&16?'–':p[2].toFixed(2))+'</td></tr>').join('')+'</table></div>'+\n    '<div class=\"legend\">'+L('每脚射门的 xG 按射门位置和方式（距离、角度、头球、直塞、传中、反击、任意球）估算，点球按 0.79；','Each shot\\'s xG comes from its position and type (distance, angle, header, through ball, cross, fast break, free kick); penalties count 0.79. ')+\n    (X.est?XE1():X.scaled[0]||X.scaled[1]?L('再按比例缩放，让每队总和等于 ESPN 的全场 xG（'+(X.espn[0]!=null?X.espn[0].toFixed(2):'–')+' / '+(X.espn[1]!=null?X.espn[1].toFixed(2):'–')+'）。',LF('Shots are then scaled so each side adds up to ESPN\\'s match xG ({0} / {1}).',[X.espn[0]!=null?X.espn[0].toFixed(2):'–',X.espn[1]!=null?X.espn[1].toFixed(2):'–'])):L('这场还没有 ESPN 全场 xG，数值是本站模型的估算。','ESPN has no match xG for this game yet, so these are our own estimates.'))+'</div></div>';\n  return h;\n}\n// ---------- v20: rating curve on the player page ----------\nfunction rcurveHTML(ms){\n  const rs=ms.filter(m=>m.r!=null).slice().reverse();\n  if(rs.length<2)return '';\n  const n=rs.length,avg=rs.reduce((a,m)=>a+m.r,0)/n,last5=rs.slice(-5),l5=last5.reduce((a,m)=>a+m.r,0)/last5.length;\n  const lo=Math.min(5,...rs.map(m=>m.r))-0.2,hi=Math.max(8,...rs.map(m=>m.r))+0.2;\n  const x=i=>30+300*i/Math.max(1,n-1),y=v=>130-110*(v-lo)/(hi-lo);\n  let svg='<svg viewBox=\"0 0 350 155\" style=\"width:100%;height:170px;color:var(--sub)\" role=\"img\" aria-label=\"'+L('单场评分走势','Match rating trend')+'\"><g font-size=\"10\" fill=\"currentColor\">';\n  for(const v of [6,7,8])if(v>lo&&v<hi)svg+='<path d=\"M30 '+y(v)+' H330\" stroke=\"currentColor\" stroke-opacity=\".2\" fill=\"none\"/><text x=\"26\" y=\"'+(y(v)+3)+'\" text-anchor=\"end\">'+v+'</text>';\n  svg+='<path d=\"M30 '+y(avg).toFixed(1)+' H330\" stroke=\"var(--acc)\" stroke-dasharray=\"4 3\" fill=\"none\"/>';\n  svg+='<polyline fill=\"none\" stroke=\"var(--ink)\" stroke-opacity=\".55\" stroke-width=\"1.5\" points=\"'+rs.map((m,i)=>x(i).toFixed(1)+','+y(m.r).toFixed(1)).join(' ')+'\"/>';\n  rs.forEach((m,i)=>{const home=m.team_id===m.home_id;svg+='<a href=\"#/m/'+m.match_id+'\"><circle cx=\"'+x(i).toFixed(1)+'\" cy=\"'+y(m.r).toFixed(1)+'\" r=\"4\" fill=\"'+rcol(m.r)+'\"><title>'+esc(md(m.kickoff)+' '+L('对 ','vs ')+TN(home?m.away_name:m.home_name)+' '+m.r.toFixed(1))+'</title></circle></a>'});\n  const ix=[0,Math.round((n-1)/2),n-1];for(const i of new Set(ix))svg+='<text x=\"'+x(i)+'\" y=\"148\" text-anchor=\"middle\">'+md(rs[i].kickoff)+'</text>';\n  svg+='</g></svg>';\n  const best=rs.reduce((a,m)=>m.r>a.r?m:a,rs[0]);const bh=best.team_id===best.home_id;\n  return '<div class=\"card\"><h3>'+L('单场评分','Match ratings')+' <span>'+L('平均 ','avg ')+avg.toFixed(2)+' · '+L('近 '+last5.length+' 场 ',LF('last {0} ',[last5.length]))+l5.toFixed(2)+'</span></h3>'+svg+\n    '<div class=\"legend\"><span>'+L('最佳一场：','Best: ')+'<a href=\"#/m/'+best.match_id+'\">'+md(best.kickoff)+' '+L('对 ','vs ')+esc(TN(bh?best.away_name:best.home_name))+' '+best.r.toFixed(1)+'</a></span><span>'+L('虚线是这段时间的平均分。','The dashed line is the average for this period.')+' '+RATE_NOTE()+'</span></div></div>';\n}\n// ---------- v20: similar players ----------\nasync function loadSimilar(id,q){\n  const box=$('#similar');if(!box)return;\n  const scope=['all','top5','league','other'].includes(q.get('sim'))?q.get('sim'):'all';\n  try{const r=await api('/api/similar/'+id+'?scope='+scope,300e3);if($('#similar')===box)box.innerHTML=similarHTML(r,id,q,scope)}\n  catch(e){box.innerHTML='<h3>'+L('风格相似的球员','Similar players')+'</h3><div class=\"empty\">'+L('暂时无法加载','Could not load')+'</div>'}\n}\nfunction similarHTML(r,id,q,scope){\n  const title='<h3>'+L('风格相似的球员','Similar players')+'</h3>';\n  if(r.error)return title+'<div class=\"empty\">'+L('本赛季出场不满 '+r.min+' 分钟，暂不比较',LF('Needs {0}+ minutes this season',[r.min]))+'</div>';\n  const G={FWD:L('前锋','forwards'),MID:L('中场','midfielders'),DEF:L('后卫','defenders'),GK:L('门将','goalkeepers')};\n  const base='#/p/'+id,opts=[['all',L('全部','All')],['top5',L('五大联赛','Top 5 leagues')],['league',L('同联赛','Same league')],['other',L('其他球队','Other clubs')]];\n  const keyName=k=>{const x=r.keys.find(y=>y.k===k);return x?L(x.zh.replace(/（.*）/,''),E(x.en).replace(/ \\(.*\\)/,'')):k};\n  const tabs='<div class=\"tabs\">'+opts.map(([k,nm])=>'<a class=\"'+(k===scope?'on':'')+'\" href=\"'+esc(powerLink(base,q,'sim',k==='all'?null:k))+'\">'+nm+'</a>').join('')+'</div>';\n  const rows=r.list.map(p=>'<div class=\"rrow\"><div class=\"rname\" style=\"flex:1.6\"><a href=\"#/p/'+p.id+'\"><b>'+esc(p.name)+'</b></a><br><span class=\"muted\">'+esc(TN(p.tname||''))+(LZ[p.league]?' · '+LZ[p.league]:'')+'</span></div><div class=\"rbar\"><i style=\"width:'+Math.max(2,p.sim)+'%;background:'+(p.sim>=85?'#16a34a':p.sim>=75?'#65a30d':'#ca8a04')+'\"></i></div><div class=\"rval\"><b>'+p.sim+'</b><br><a class=\"muted\" href=\"#/cmp?a='+id+'&b='+p.id+'\">'+L('对比 ›','Compare ›')+'</a></div></div>'+\n    (p.worst?'<div class=\"legend\" style=\"margin-top:-6px\">'+L('差别最大：','Biggest difference: ')+keyName(p.worst[0])+' '+(p.worst[1]>0?L('高 ','+'):L('低 ','−'))+Math.abs(p.worst[1])+L(' 个百分位',' pct pts')+'</div>':'')).join('');\n  return title+tabs+(rows||'<div class=\"empty\">'+L('这个范围里没有可比较的球员','No comparable players in this group')+'</div>')+\n    '<div class=\"legend\">'+L('在本赛季出场满 450 分钟的 '+r.pool+' 名'+G[r.grp]+'里，按雷达图上各项百分位的差距找最接近的 5 人。相似度 = 100 − 各项百分位差的均方根，100 表示每项都一样。只比风格和产出，不考虑年龄、身价和对手强度。',LF('Among the {0} {1} with 450+ minutes this season, the five whose radar percentiles are closest. Similarity = 100 minus the root-mean-square gap in percentiles; 100 means identical on every metric. Style and output only; age, fee and opposition are not considered.',[r.pool,G[r.grp]]))+'</div>';\n}\n// ---------- v20: team style ----------\nconst STYLE_M=[\n  ['poss',L('控球率','Possession'),v=>v.toFixed(1)+'%',0],\n  ['pacc',L('传球成功率','Pass accuracy'),v=>v.toFixed(1)+'%',0],\n  ['pas',L('场均传球','Passes / game'),v=>String(Math.round(v)),0],\n  ['ppda',L('压迫强度','Pressing'),v=>v.toFixed(1),1],\n  ['lbp',L('长传占比','Long-ball share'),v=>v.toFixed(1)+'%',0],\n  ['crs',L('场均传中','Crosses / game'),v=>v.toFixed(1),0],\n  ['sh',L('场均射门','Shots / game'),v=>v.toFixed(1),0],\n  ['xgsh',L('射门质量（每脚 xG）','Shot quality (xG / shot)'),v=>v.toFixed(3),0],\n  ['box',L('禁区内射门占比','Shots inside the box'),v=>v.toFixed(1)+'%',0],\n  ['dist',L('平均射门距离','Average shot distance'),v=>v.toFixed(1)+L(' 米',' m'),1],\n  ['spShare',L('定位球+点球进球占比','Set-piece + penalty goals'),v=>v.toFixed(0)+'%',0],\n  ['osh',L('场均被射门','Shots conceded / game'),v=>v.toFixed(1),1],\n  ['xgash',L('对手射门质量','Opponent xG / shot'),v=>v.toFixed(3),1],\n];\nfunction styleRanks(S){const R={};for(const [k,,,low] of STYLE_M){const vals=S.teams.filter(t=>t[k]!=null).map(t=>t[k]);R[k]={};for(const t of S.teams){if(t[k]==null)continue;const better=vals.filter(v=>low?v<t[k]:v>t[k]).length,eq=vals.filter(v=>v===t[k]).length;R[k][t.id]={rank:better+1,n:vals.length,p:vals.length>1?Math.round(100*(vals.length-better-(eq+1)/2)/(vals.length-1)):50}}}return R}\nfunction styleTags(t,R){const tags=[];const p=k=>R[k]&&R[k][t.id]?R[k][t.id].p:null;const hi=k=>p(k)!=null&&p(k)>=75,lo=k=>p(k)!=null&&p(k)<=25;\n  if(hi('poss'))tags.push(L('控球型','Possession side'));if(lo('poss'))tags.push(L('让出球权','Cedes possession'));\n  if(hi('ppda'))tags.push(L('积极压迫','Aggressive press'));if(lo('ppda'))tags.push(L('收缩防守','Sits deep'));\n  if(hi('lbp'))tags.push(L('长传直接','Direct, long balls'));if(hi('crs'))tags.push(L('边路传中多','Lots of crosses'));\n  if(hi('xgsh'))tags.push(L('机会质量高','High-quality chances'));if(lo('box'))tags.push(L('远射偏多','Shoots from range'));\n  if(hi('spShare')&&t.goals>=5)tags.push(L('依赖定位球','Set-piece reliant'));if(hi('osh'))tags.push(L('很少被射门','Limits opponent shots'));\n  if(lo('xgash'))tags.push(L('防守漏大机会','Concedes big chances'));return tags}\nfunction styleHTML(S,id){\n  const t=S.teams.find(x=>x.id===id),title='<h3>'+L('球队风格','Team style')+' <span>'+L('只算联赛','league only')+'</span></h3>';\n  if(!t||!t.ns)return '<div class=\"card\">'+title+'<div class=\"empty\">'+L('技术统计还在补充中，稍后再来看看','Match stats are still being filled in; check back later')+'</div></div>';\n  const R=styleRanks(S),avg=k=>{const v=S.teams.filter(x=>x[k]!=null).map(x=>x[k]);return v.length?v.reduce((a,b)=>a+b,0)/v.length:null};\n  const col=()=>'var(--acc)';\n  const tags=styleTags(t,R);\n  const rows=STYLE_M.filter(([k])=>t[k]!=null&&R[k][id]).map(([k,nm,fmt,low])=>{const r=R[k][id],a=avg(k);return '<div class=\"rrow\"><div class=\"rname\">'+nm+'</div><div class=\"rbar\"><i style=\"width:'+Math.max(2,r.p)+'%;background:'+col(r.p)+'\"></i></div><div class=\"rval\"><b>'+fmt(t[k])+'</b> <span class=\"muted\">'+L('第 '+r.rank+'/'+r.n,LF('#{0}/{1}',[r.rank,r.n]))+'</span><br><span class=\"muted\">'+L('联赛均值 ','avg ')+(a==null?'–':fmt(a))+'</span></div></div>'}).join('');\n  return '<div class=\"card\">'+title+(tags.length?'<div style=\"padding:4px 12px\">'+tags.map(x=>'<span class=\"pill\" style=\"margin:2px\">'+x+'</span>').join('')+'</div>':'')+'<div style=\"padding:0 12px 6px\">'+rows+'</div>'+\n    '<div class=\"legend\">'+L('条越长表示在联赛里越靠前（「压迫强度」「平均射门距离」「被射门」「对手射门质量」是越低越靠前）。压迫强度 = 对手传球数 ÷ 我方抢断、拦截和犯规数，相当于全场版 PPDA，越低说明逼抢越积极。定位球包括角球、任意球和界外球之后的进攻；进球 '+t.goals+' 个，其中定位球 '+t.spg+'、点球 '+t.peng+'。',LF('Longer bars rank higher in the league (for pressing, shot distance, shots conceded and opponent xG per shot, lower ranks higher). Pressing = opponent passes ÷ our tackles, interceptions and fouls, a whole-pitch PPDA; lower means a more aggressive press. Set pieces cover attacks after corners, free kicks and throw-ins; of {0} goals, {1} came from set pieces and {2} from penalties.',[t.goals,t.spg,t.peng]))+\n    '<br>'+L('基于 '+t.ns+' 场有技术统计的联赛比赛'+(t.ns<t.n?'（共 '+t.n+' 场，其余的正在补）':'')+'；射门质量只算有 xG 的 '+t.nx+' 场。',LF('Based on {0} league matches with stats{1}; shot quality uses the {2} matches with xG.',[t.ns,t.ns<t.n?LF(' (of {0}; the rest are being filled in)',[t.n]):'',t.nx]))+'</div>'+xeNote(t.nxe)+'</div>';\n}\n// ---------- v20: UEFA league-phase + knockout simulation ----------\nfunction cupSim(D,N){\n  const ids=D.teams.map(t=>t.id),n=ids.length,ix={};ids.forEach((id,i)=>ix[id]=i);\n  let s=24680;const rnd=()=>{s=(s+0x6D2B79F5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296};\n  const pois=l=>{let k=0,p=Math.exp(-l),c=p;const u=rnd();while(u>c&&k<15){k++;p*=l/k;c+=p}return k};\n  const att=ids.map(id=>(D.str[id]||[1,1])[0]),def=ids.map(id=>(D.str[id]||[1,1])[1]);\n  const lam=(h,a,home)=>(home?D.H:(D.H+D.A)/2)*att[h]*def[a],lamA=(h,a)=>D.A*att[a]*def[h];\n  const B={};for(const k of ['p','gf','ga','agf','w','aw','pts'])B[k]=Float64Array.from(D.teams.map(t=>t[k]));\n  const F=D.left.map(f=>[ix[f[1]],ix[f[2]],f[3],f[4]]).filter(f=>f[0]!=null&&f[1]!=null);\n  const C={pts:new Float64Array(n),top8:new Float64Array(n),po:new Float64Array(n),out:new Float64Array(n),r16:new Float64Array(n),qf:new Float64Array(n),sf:new Float64Array(n),fin:new Float64Array(n),win:new Float64Array(n),rank:new Float64Array(n)};\n  const pts=new Float64Array(n),gd=new Float64Array(n),gf=new Float64Array(n),agf=new Float64Array(n),w=new Float64Array(n),aw=new Float64Array(n),tie=new Float64Array(n);\n  const ko=n>=24&&!D.ko;\n  const two=(a,b)=>{// b hosts the second leg (higher seed); returns winner\n    let ga=pois(lam(a,b,1)),gb=pois(lamA(a,b));gb+=pois(lam(b,a,1));ga+=pois(lamA(b,a));\n    if(ga===gb){ga+=pois(lamA(b,a)/3);gb+=pois(lam(b,a,1)/3)}\n    return ga>gb?a:gb>ga?b:(rnd()<0.5?a:b)};\n  const one=(a,b)=>{const ga=pois((D.H+D.A)/2*att[a]*def[b]),gb=pois((D.H+D.A)/2*att[b]*def[a]);return ga>gb?a:gb>ga?b:(rnd()<0.5?a:b)};\n  const shuf=a=>{for(let i=a.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[a[i],a[j]]=[a[j],a[i]]}return a};\n  const ord=[...Array(n).keys()];\n  for(let it=0;it<N;it++){\n    for(let i=0;i<n;i++){pts[i]=B.pts[i];gd[i]=B.gf[i]-B.ga[i];gf[i]=B.gf[i];agf[i]=B.agf[i];w[i]=B.w[i];aw[i]=B.aw[i];tie[i]=rnd()}\n    for(const [h,a,lh,la] of F){const x=pois(lh),y=pois(la);gd[h]+=x-y;gd[a]+=y-x;gf[h]+=x;gf[a]+=y;agf[a]+=y;if(x>y){pts[h]+=3;w[h]++}else if(x<y){pts[a]+=3;w[a]++;aw[a]++}else{pts[h]++;pts[a]++}}\n    ord.sort((i,j)=>pts[j]-pts[i]||gd[j]-gd[i]||gf[j]-gf[i]||agf[j]-agf[i]||w[j]-w[i]||aw[j]-aw[i]||tie[j]-tie[i]);\n    ord.forEach((t,r)=>{C.pts[t]+=pts[t];C.rank[t]+=r+1;if(r<8)C.top8[t]++;else if(r<24)C.po[t]++;else C.out[t]++});\n    if(!ko)continue;\n    const S=r=>ord[r-1];\n    // knockout play-offs: 9/10 v 23/24, 11/12 v 21/22, 13/14 v 19/20, 15/16 v 17/18 (seeded side hosts the 2nd leg)\n    const pw=[];for(const [a,b] of [[9,23],[11,21],[13,19],[15,17]]){const hi=shuf([S(a),S(a+1)]),lo=shuf([S(b),S(b+1)]);pw.push([two(lo[0],hi[0]),two(lo[1],hi[1])])}\n    // round of 16: 1/2 meet the 15-18 winners, 3/4 the 13-14/19-20 winners, 5/6 the 11-12/21-22, 7/8 the 9-10/23-24\n    const r16=[];const tops=[[1,3],[3,2],[5,1],[7,0]];\n    for(const [a,g] of tops){const pr=shuf(pw[g].slice());r16.push([S(a),pr[0]],[S(a+1),pr[1]])}\n    const wv=r16.map(([top,o])=>{C.r16[top]++;C.r16[o]++;return two(o,top)});\n    // fixed bracket: (1,8)(4,5)(2,7)(3,6) by seed slot\n    const slot=[0,7,3,4,1,6,2,5].map(i=>wv[i]);\n    const qf=[two(slot[1],slot[0]),two(slot[3],slot[2]),two(slot[5],slot[4]),two(slot[7],slot[6])];\n    for(const x of slot)C.qf[x]++;\n    const sf=[two(qf[1],qf[0]),two(qf[3],qf[2])];for(const x of qf)C.sf[x]++;\n    for(const x of sf)C.fin[x]++;C.win[one(sf[0],sf[1])]++;\n  }\n  for(let i=0;i<n;i++)C.r16[i]+=0;\n  return {ko,rows:ids.map((id,i)=>({id,t:D.teams[i],pts:C.pts[i]/N,rank:C.rank[i]/N,top8:C.top8[i]/N,po:C.po[i]/N,out:C.out[i]/N,r16:C.r16[i]/N,qf:C.qf[i]/N,sf:C.sf[i]/N,fin:C.fin[i]/N,win:C.win[i]/N})).sort((a,b)=>a.rank-b.rank)};\n}\nfunction cupSimHTML(D,k){\n  if(!D.teams.length)return '<div class=\"card\"><div class=\"empty\">'+L('还没有联赛阶段的赛程','No league-phase fixtures yet')+'</div></div>';\n  const N=10000,R=cupSim(D,N);\n  const pc=x=>x===0?'<span class=\"muted\">–</span>':x<0.005?'<1%':x>0.995&&x<1?'>99%':Math.round(x*100)+'%';\n  const hl=(x,c)=>'<td style=\"'+(x>=0.5?'font-weight:700;color:'+c:'')+'\">'+pc(x)+'</td>';\n  const ko=R.ko;\n  let h='<div class=\"card\"><h3>'+L('出线模拟','Qualification odds')+' <span>'+(D.left.length?L('剩余 '+D.left.length+' 场模拟 1 万次',LF('{0} fixtures left, 10,000 runs',[D.left.length])):L('联赛阶段已结束','League phase finished'))+'</span></h3><div class=\"scroll\"><table><tr><th>#</th><th class=\"l\">'+T('球队')+'</th><th>'+L('现分','Pts')+'</th><th>'+L('预计积分','Avg pts')+'</th><th>'+L('前 8','Top 8')+'</th><th>'+L('附加赛','Play-off')+'</th><th>'+L('出局','Out')+'</th>'+(ko?'<th>'+L('16强','R16')+'</th><th>'+L('8强','QF')+'</th><th>'+L('4强','SF')+'</th><th>'+L('决赛','Final')+'</th><th>'+L('夺冠','Win')+'</th>':'')+'</tr>'+\n    R.rows.map((r,i)=>'<tr><td class=\"rk\">'+(i+1)+'</td><td class=\"tn\"><a href=\"#/t/'+r.id+'?league='+k+'\">'+logo(r.id)+'<span>'+esc(TN(r.t.name))+'</span></a></td><td>'+r.t.pts+'<span class=\"muted\">/'+r.t.p+'</span></td><td><b>'+r.pts.toFixed(1)+'</b></td>'+hl(r.top8,'#16a34a')+hl(r.po,'#ca8a04')+hl(r.out,'#dc2626')+(ko?hl(r.r16,'#16a34a')+hl(r.qf,'#16a34a')+hl(r.sf,'#16a34a')+hl(r.fin,'#16a34a')+hl(r.win,'#16a34a'):'')+'</tr>').join('')+'</table></div>';\n  h+='<div class=\"legend\">'+L('把联赛阶段剩下的比赛按两队实力随机踢 1 万遍：前 8 名直接进 16 强，第 9–24 名打淘汰赛附加赛，第 25 名以后出局。积分相同依次比净胜球、进球、客场进球、胜场、客场胜场。','The remaining league-phase games are played out 10,000 times from team strength: the top 8 go straight to the round of 16, 9th–24th enter the knockout play-offs, the rest are out. Ties are split by goal difference, goals, away goals, wins and away wins.')+\n    (ko?' '+L('淘汰赛按赛制的种子位置配对（附加赛 9/10 对 23/24、11/12 对 21/22…，16 强由前 8 名对附加赛胜者），对阵树为简化版，同档内随机；两回合总比分打平先加时再点球（点球五五开），决赛为中立场。','Knockouts follow the seeding (play-offs 9/10 v 23/24, 11/12 v 21/22…, then the top 8 meet the play-off winners); the bracket is simplified and draws within a seeding pair are random. Level aggregates go to extra time, then penalties at 50/50; the final is at a neutral venue.'):' '+L('淘汰赛已开始或已抽签，这里只显示联赛阶段的结果。','The knockouts have started or been drawn, so only league-phase odds are shown.'))+\n    '<br>'+L('实力只用欧战比赛估算：本赛季三项欧战共 '+D.fitN+' 场（含上赛季，按 0.4 权重），进球和 xG 各半，没有参考国内联赛，所以欧战场次少的球队会被拉向平均水平。',LF('Strength uses UEFA games only: {0} matches across the three competitions (last season weighted 0.4), goals and xG half each, no domestic results, so sides with few European games are pulled toward average.',[D.fitN]))+'</div>'+xeNote(D.xgE)+'</div>';\n  return h;\n}\n// ---------- v20: prediction record page ----------\nfunction recAgg(ms){\n  const o={n:0,hit:0,bs:0,no:0,ohit:0,obs:0,mhitO:0,mbsO:0};\n  for(const m of ms){const out=m[5]>m[6]?0:m[5]===m[6]?1:2,p=m[7].map(x=>x/1000);\n    const b=p.reduce((a,v,k)=>a+(v-(k===out?1:0))**2,0);o.n++;o.bs+=b;if(p.indexOf(Math.max(...p))===out)o.hit++;\n    if(m[8]){const q=m[8],ob=q.reduce((a,v,k)=>a+(v-(k===out?1:0))**2,0);o.no++;o.obs+=ob;o.mbsO+=b;if(q.indexOf(Math.max(...q))===out)o.ohit++;if(p.indexOf(Math.max(...p))===out)o.mhitO++}}\n  return o}\nfunction weekKey(iso){const d=new Date(iso);d.setUTCHours(0,0,0,0);d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));return d.toISOString().slice(0,10)}\nasync function vRecord(q){\n  navOn('comps');setHead(L('预测战绩','Prediction record'),true);\n  app.innerHTML='<div class=\"loading\">'+T('加载中')+'…</div>';\n  try{\n    const D=await api('/api/record',300e3);\n    const lg=LZ[q.get('lg')]&&!CUP(q.get('lg'))?q.get('lg'):'all',src=q.get('src')==='live'?'live':'all';\n    const ms=D.matches.filter(m=>(lg==='all'||m[2]===lg)&&(src==='all'||m[9]===1));\n    const base='#/record';\n    const tabs='<div class=\"tabs\">'+[['all',L('五大联赛','All five')],...LG.filter(([k])=>!CUP(k))].map(([k,nm])=>'<a class=\"'+(k===lg?'on':'')+'\" href=\"'+esc(powerLink(base,q,'lg',k==='all'?null:k))+'\">'+nm+'</a>').join('')+'</div>'+\n      '<div class=\"tabs\">'+[['all',L('全部（含回测）','All (incl. backtest)')],['live',L('只看赛前实际保存的','Saved before kickoff only')]].map(([k,nm])=>'<a class=\"'+(k===src?'on':'')+'\" href=\"'+esc(powerLink(base,q,'src',k==='all'?null:k))+'\">'+nm+'</a>').join('')+'</div>';\n    if(!ms.length){app.innerHTML=tabs+'<div class=\"card\"><div class=\"empty\">'+L('还没有符合条件的已完赛比赛','No finished matches match these filters yet')+'</div></div>';return}\n    const A=recAgg(ms),pc=(a,b)=>b?(100*a/b).toFixed(1)+'%':'–',bs=(a,b)=>b?(a/b).toFixed(4):'–';\n    let h=tabs+recordVerdict(A)+'<div class=\"card\"><h3>'+L('总战绩','Overall')+' <span>'+ms.length+L(' 场',' matches')+'</span></h3><div class=\"scroll\"><table><tr><th class=\"l\"></th><th>'+T('比赛')+'</th><th>'+L('命中率','Hit rate')+'</th><th>'+L('Brier ↓','Brier ↓')+'</th></tr>'+\n      '<tr><td class=\"l\">'+L('本站模型 · 全部','Model · all')+'</td><td>'+A.n+'</td><td><b>'+pc(A.hit,A.n)+'</b></td><td><b>'+bs(A.bs,A.n)+'</b></td></tr>'+\n      '<tr><td class=\"l\">'+L('本站模型 · 有赔率的场次','Model · games with odds')+'</td><td>'+A.no+'</td><td>'+pc(A.mhitO,A.no)+'</td><td>'+bs(A.mbsO,A.no)+'</td></tr>'+\n      '<tr><td class=\"l\">'+L('博彩公司收盘赔率','Closing odds')+'</td><td>'+A.no+'</td><td>'+pc(A.ohit,A.no)+'</td><td>'+bs(A.obs,A.no)+'</td></tr></table></div>'+\n      (A.no?'<div class=\"legend\">'+(A.mbsO<=A.obs?L('同一批比赛上，模型的 Brier 分数比收盘赔率低（更好）'+((A.obs-A.mbsO)/A.no).toFixed(4)+'。',LF('On the same games the model\\'s Brier score is lower (better) than closing odds by {0}.',[((A.obs-A.mbsO)/A.no).toFixed(4)])):L('同一批比赛上，收盘赔率的 Brier 分数比模型低 '+((A.mbsO-A.obs)/A.no).toFixed(4)+'，赔率更准。这很正常：收盘赔率汇总了阵容、伤病和大量资金的信息。',LF('On the same games closing odds beat the model by {0} Brier. That is normal: closing lines price in line-ups, injuries and a lot of money.',[((A.mbsO-A.obs)/A.no).toFixed(4)])))+'</div>':'')+'</div>';\n    // cumulative Brier by week, model vs odds on the same games\n    const W=new Map();for(const m of ms){const k=weekKey(m[1]);if(!W.has(k))W.set(k,[]);W.get(k).push(m)}\n    const weeks=[...W.keys()].sort();let cm=0,co=0,cn=0,cmA=0,cnA=0,ch=0;const pts=[];\n    for(const k of weeks){const a=recAgg(W.get(k));cm+=a.mbsO;co+=a.obs;cn+=a.no;cmA+=a.bs;cnA+=a.n;ch+=a.hit;pts.push({k,a,m:cn?cm/cn:null,o:cn?co/cn:null,mA:cmA/cnA,h:ch/cnA})}\n    if(pts.length>=2){\n      const vals=pts.flatMap(p=>[p.m,p.o,p.mA]).filter(v=>v!=null),lo=Math.min(...vals)-0.01,hi=Math.max(...vals)+0.01,n=pts.length;\n      const x=i=>40+290*i/Math.max(1,n-1),y=v=>130-110*(v-lo)/(hi-lo);\n      let svg='<svg viewBox=\"0 0 350 160\" style=\"width:100%;height:175px;color:var(--sub)\" role=\"img\" aria-label=\"'+L('累计 Brier 分数','Cumulative Brier score')+'\"><g font-size=\"10\" fill=\"currentColor\">';\n      for(const v of [lo+0.01,(lo+hi)/2,hi-0.01])svg+='<text x=\"36\" y=\"'+(y(v)+3)+'\" text-anchor=\"end\">'+v.toFixed(3)+'</text><path d=\"M40 '+y(v)+' H330\" stroke=\"currentColor\" stroke-opacity=\".15\" fill=\"none\"/>';\n      const line=(key,c,dash)=>{const ps=pts.map((p,i)=>p[key]==null?null:x(i).toFixed(1)+','+y(p[key]).toFixed(1)).filter(Boolean);return ps.length?'<polyline fill=\"none\" stroke=\"'+c+'\" stroke-width=\"2\" '+(dash?'stroke-dasharray=\"4 3\" ':'')+'points=\"'+ps.join(' ')+'\"/>':''};\n      svg+=line('mA','var(--acc)',1)+line('m','var(--acc)')+line('o','var(--lose)');\n      for(const i of new Set([0,Math.round((n-1)/2),n-1]))svg+='<text x=\"'+x(i)+'\" y=\"152\" text-anchor=\"middle\">'+pts[i].k.slice(5).replace('-','/')+'</text>';\n      svg+='</g></svg>';\n      h+='<div class=\"card\"><h3>'+L('累计 Brier 分数','Cumulative Brier score')+' <span>'+L('越低越好','lower is better')+'</span></h3><div class=\"legend\"><b style=\"color:var(--acc)\">━━</b> '+L('模型（有赔率的场次）','Model (games with odds)')+'　<b style=\"color:var(--lose)\">━━</b> '+L('收盘赔率','Closing odds')+'　<b style=\"color:var(--acc)\">╍╍</b> '+L('模型（全部）','Model (all)')+'</div>'+svg+'</div>';\n    }\n    h+='<div class=\"card\"><h3>'+L('每周','By week')+'</h3><div class=\"scroll\"><table><tr><th class=\"l\">'+L('周（周一起）','Week of')+'</th><th>'+T('比赛')+'</th><th>'+L('模型命中','Model hit')+'</th><th>'+L('赔率命中','Odds hit')+'</th><th>'+L('模型 Brier','Model Brier')+'</th><th>'+L('赔率 Brier','Odds Brier')+'</th></tr>'+\n      pts.slice().reverse().map(p=>{const a=p.a;return '<tr><td class=\"l\">'+p.k+'</td><td>'+a.n+'</td><td>'+pc(a.hit,a.n)+'</td><td>'+pc(a.ohit,a.no)+'</td><td>'+bs(a.bs,a.n)+'</td><td>'+bs(a.obs,a.no)+'</td></tr>'}).join('')+'</table></div><div class=\"legend\">'+L('「赔率」两列只算有赔率的场次，所以场次可能比模型少。','The odds columns cover only games with odds, so they can cover fewer games.')+'</div></div>';\n    const recent=ms.slice(-30).reverse(),pct=v=>Math.round(v*100);\n    h+='<div class=\"card\"><h3>'+L('最近 30 场','Last 30 matches')+'</h3><div class=\"scroll\"><table><tr><th class=\"l\">'+T('日期')+'</th><th class=\"l\">'+T('比赛')+'</th><th>'+T('比分')+'</th><th>'+L('模型 胜/平/负','Model W/D/L')+'</th><th>'+L('赔率 胜/平/负','Odds W/D/L')+'</th></tr>'+\n      recent.map(m=>{const out=m[5]>m[6]?0:m[5]===m[6]?1:2,p=m[7].map(x=>x/1000),pick=p.indexOf(Math.max(...p));const fmt=a=>a.map((v,i)=>i===out?'<b>'+pct(v)+'</b>':pct(v)).join(' / ');\n        return '<tr><td class=\"l\"><a href=\"#/m/'+m[0]+'\">'+md(m[1])+'</a><br><span class=\"muted\">'+(LZ[m[2]]||'')+(m[9]?'':L(' · 回测',' · backtest'))+'</span></td><td class=\"l\">'+esc(TN(m[3]))+' – '+esc(TN(m[4]))+'</td><td>'+m[5]+'-'+m[6]+'</td><td>'+(pick===out?'✓ ':'')+fmt(p)+'</td><td>'+(m[8]?fmt(m[8]):'–')+'</td></tr>'}).join('')+'</table></div><div class=\"legend\">'+L('加粗的是实际赛果的概率；✓ 表示模型概率最高的赛果猜中了。','Bold is the probability given to what happened; ✓ means the model\\'s favourite outcome came true.')+'</div></div>';\n    h+='<div class=\"card\"><div class=\"legend\">'+L('模型概率：赛季开始保存前的比赛用逐轮回测（只用更早比赛日的结果），之后用开赛前实际保存的预测。赔率是 ESPN 提供的博彩公司（DraftKings）收盘胜平负赔率，去掉抽水后换算成概率。Brier 分数 = 三个赛果的（概率 − 是否发生）² 之和，0–2，越低越好。','Model probabilities: before recording began this season they come from walk-forward backtests using earlier matchdays only; after that, from forecasts saved before kickoff. Odds are the bookmaker (DraftKings) closing 1X2 prices via ESPN, with the margin removed. Brier = sum over the three outcomes of (probability − happened)², 0–2, lower is better.')+\n      (D.refreshed.done<D.refreshed.n?'<br>'+L('赔率正在补充：已处理 '+D.refreshed.done+' / '+D.refreshed.n+' 场联赛比赛。',LF('Odds are still being filled in: {0} / {1} league matches done.',[D.refreshed.done,D.refreshed.n])):'')+'</div></div>';\n    app.innerHTML=h;\n  }catch(e){err(e)}\n}\n// ---------- plain-language conclusions ----------\n// Every page of numbers opens with one of these cards: the answer first, then the few facts behind it.\nconst pct0=x=>x<=0?'0%':x<0.005?'<1%':x>0.995&&x<1?'>99%':Math.round(x*100)+'%';\nconst tnm=n=>esc(TN(n||''));\n// Chinese needs no spaces around team names\nconst zs=t=>LANG==='zh'?String(t).replace(/([\\u4e00-\\u9fff，；：、]) (?=[\\u4e00-\\u9fff])/g,'$1'):t;\nfunction vdCard(head,why,o){o=o||{};head=zs(head);why=(why||[]).map(zs);return '<div class=\"card vd'+(o.tone?' '+o.tone:'')+'\"><div class=\"vdk\">'+(o.kicker||L('一句话结论','In short'))+'</div><div class=\"vdh\">'+head+'</div>'+(why&&why.length?'<ul class=\"vdl\">'+why.map(x=>'<li>'+x+'</li>').join('')+'</ul>':'')+(o.extra||'')+(o.note?'<div class=\"legend\">'+o.note+'</div>':'')+'</div>'}\nconst vdLink=(href,t)=>' <a class=\"vdm\" href=\"'+esc(href)+'\">'+t+' ›</a>';\n// one praise / blame item in words. w = [theme, weight, numbers...] from /api/verdict\nfunction vdWhy(w){const [k,,a,b,c,d]=w;\n  switch(k){\n    case 'goals':return a>1?(b?L('打进 '+a+' 球，包括制胜球',LF('{0} goals, including the winner',[a])):L('打进 '+a+' 球',LF('{0} goals',[a]))):(b?L('打进制胜球','Scored the winner'):L('打进 1 球','Scored once'));\n    case 'assists':return a>1?L(a+' 次助攻',LF('{0} assists',[a])):L('1 次助攻','1 assist');\n    case 'when':return L('第 '+esc(a)+' 分钟进球',LF('Goal in minute {0}',[esc(a)]));\n    case 'sub':return L('替补出场 '+a+' 分钟，'+[b?'进 '+b+' 球':'',c?'助攻 '+c+' 次':''].filter(Boolean).join('、'),LF('{0} minutes off the bench: goals {1}, assists {2}',[a,b,c]));\n    case 'saves':return L(a+' 次扑救',LF('{0} saves',[a]))+(b>=0.3?L('，比普通门将大约多挡住 '+b.toFixed(1)+' 球',LF(', about {0} goals better than an average keeper',[b.toFixed(1)])):'');\n    case 'clean':return L('球队没有丢球','Kept a clean sheet');\n    case 'create':return (a>1?L('给队友送出 '+a+' 次射门机会',LF('Set up {0} shots for team-mates',[a])):L('给队友送出 1 次射门机会','Set up a shot for a team-mate'))+(b?L('，其中 '+b+' 次是绝佳机会',LF(', {0} of them big chances',[b])):'');\n    case 'dribble':return L('过人 '+b+' 次，成功 '+a+' 次',LF('{0} of {1} dribbles completed',[a,b]));\n    case 'defend':return L('防守积极：','Defensive work: ')+[[a,L('抢断','tackles')],[b,L('拦截','interceptions')],[c,L('解围','clearances')],[d,L('封堵','blocks')]].filter(x=>x[0]).map(x=>x[1]+' '+x[0]).join(L('、',', '));\n    case 'duels':return L(b+' 次对抗赢了 '+a+' 次',LF('Won {0} of {1} duels',[a,b]));\n    case 'shots':return L(a+' 脚射门，'+b+' 脚射正',LF('Shots: {0}, on target: {1}',[a,b]));\n    case 'pass':return a/b<0.72?L(b+' 次传球只成功 '+a+' 次',LF('Only {0} of {1} passes found a team-mate',[a,b])):L(b+' 次传球成功 '+a+' 次',LF('{0} of {1} passes completed',[a,b]));\n    case 'red':return L('吃到红牌，球队少一人','Sent off, leaving his side a man down');\n    case 'og':return a>1?L('打进 '+a+' 个乌龙球',LF('{0} own goals',[a])):L('打进乌龙球','Scored an own goal');\n    case 'pen':return L('罚丢点球','Missed a penalty');\n    case 'leak':return L('丢了 '+b+' 球，按对手射门质量，比普通门将大约多丢 '+(+a).toFixed(1)+' 球',LF('Conceded {0}, about {1} more than an average keeper would from those shots',[b,(+a).toFixed(1)]));\n    case 'waste':return c>=2&&!b&&a<0.6?L('错过 '+c+' 次绝佳机会',LF('Missed {0} big chances',[c])):a>=0.45?(b?L('拿到的机会值 '+(+a).toFixed(1)+' 球，只进了 '+b+' 个',LF('Had chances worth {0} goals, scored {1}',[(+a).toFixed(1),b])):L('拿到的机会值 '+(+a).toFixed(1)+' 球，一个没进',LF('Had chances worth {0} goals and scored none',[(+a).toFixed(1)]))):L('错过了绝佳机会','Missed a big chance');\n    case 'tov':return L('丢失球权 '+a+' 次',LF('Lost the ball {0} times',[a]));\n    case 'duel':return !a?L(b+' 次对抗一次没赢',LF('Lost all {0} duels',[b])):L(b+' 次对抗只赢了 '+a+' 次',LF('Won only {0} of {1} duels',[a,b]));\n    case 'quiet':return L('在场 '+b+' 分钟只碰到 '+a+' 次球',LF('Only {0} touches in {1} minutes',[a,b]));\n  }return ''}\n// was the result fair? f = {xg:[h,a], wdl:[w,d,l]}\nfunction vdResult(m,f,win,so){\n  const H=tnm(m.home_name),A=tnm(m.away_name),hs=m.home_score,as=m.away_score,W=win===m.home_id?H:A,O=win===m.home_id?A:H;\n  if(so)return L(W+' 点球大战胜出',LF('{0} won on penalties',[W]));\n  if(!f)return win?L(W+' 赢了 '+O,LF('{0} beat {1}',[W,O])):L('双方打平','A draw');\n  if(!win){const i=f.wdl[0]>=f.wdl[2]?0:2;return f.wdl[i]>=0.55?L('平局，但'+(i?A:H)+' 本该赢下来',LF('A draw, but {0} should have won it',[i?A:H])):L('平局，结果公平','A draw, and a fair one')}\n  const p=win===m.home_id?f.wdl[0]:f.wdl[2],q=win===m.home_id?f.wdl[2]:f.wdl[0];\n  return p>=0.6?L(W+' 赢得理所应当',LF('{0} fully deserved the win',[W])):p>=0.4&&p>q?L(W+' 赢得合理，但并不轻松',LF('{0} deserved it, but it was close',[W])):p>=q-0.05?L('势均力敌，'+W+' 抓住了机会',LF('An even game that {0} edged',[W])):L(W+' 赢得有点运气，'+O+' 的机会其实更好',LF('{0} were a little lucky: {1} had the better chances',[W,O]))}\nfunction vdFairWhy(m,f,reds){\n  const H=tnm(m.home_name),A=tnm(m.away_name),out=[];\n  if(f){out.push(L('按射门质量，'+H+' 大约该进 '+f.xg[0].toFixed(1)+' 球，'+A+' 大约该进 '+f.xg[1].toFixed(1)+' 球，实际比分 '+m.home_score+'-'+m.away_score,LF('On shot quality {0} were worth about {1} goals and {2} about {3}; it finished {4}',[H,f.xg[0].toFixed(1),A,f.xg[1].toFixed(1),m.home_score+'-'+m.away_score]))+vdLink('#/m/'+m.id+'?tab=xg',L('看每脚射门','every shot')));\n    out.push(L('同样的机会重踢 100 次：'+H+' 赢 '+Math.round(f.wdl[0]*100)+' 次，平 '+Math.round(f.wdl[1]*100)+' 次，'+A+' 赢 '+Math.round(f.wdl[2]*100)+' 次',LF('Replay the same chances 100 times: {0} win {1}, {2} are drawn, {3} win {4}',[H,Math.round(f.wdl[0]*100),Math.round(f.wdl[1]*100),A,Math.round(f.wdl[2]*100)])))}\n  for(const [t,mi] of (reds||[]).slice(0,3))out.push(L((t===m.home_id?H:A)+' 第 '+esc(mi.replace(/'/g,''))+' 分钟有人被罚下',LF('{0} had a man sent off ({1})',[t===m.home_id?H:A,esc(mi)])));\n  return out}\n// performance tags in the words fans use\nconst TAGS={hat:['帽子戏法','Hat-trick'],brace:['梅开二度','Brace'],winner:['制胜球','Match-winner'],late:['绝杀','Last-gasp winner'],lateeq:['绝平','Late equaliser'],assist:['助攻王','Assist king'],supersub:['超级替补','Super sub'],wall:['门神','Shot-stopper'],maker:['组织核心','Playmaker'],dribbler:['过人王','Dribble king'],rock:['后防铁闸','Rock at the back'],winnerball:['抢断王','Ball-winner'],passer:['传球大师','Pass master'],duelist:['对抗王','Duel winner'],\n  red:['红牌离场','Sent off'],og:['乌龙球','Own goal'],penmiss:['罚丢点球','Missed penalty'],shaky:['门将不稳','Shaky keeper'],wasteful:['浪费机会','Wasteful'],ghost:['隐身','Anonymous'],careless:['失误多','Careless on the ball'],misser:['传球失准','Loose passing'],bullied:['对抗吃亏','Outmuscled']};\nconst tagName=k=>TAGS[k]?L(TAGS[k][0],TAGS[k][1]):'',tagChip=t=>'<span class=\"tg'+(t[1]?'':' b')+'\">'+tagName(t[0])+'</span>';\n// one short phrase: the tags, plus the number behind the first one unless the tag already says it all\nfunction vdShort(p,tags,why){if(!tags.length)return why[0]||(p.soft?L('全场评分最低','lowest rating'):'');\n  const t=tags[0],plain=['hat','brace','winner','red','og','penmiss'].includes(t[0]);return tags.slice(0,2).map(x=>tagName(x[0])).join(L('、',', '))+(plain?'':L('：',': ')+vdWhy(t[3]))}\nfunction vdPerson(m,p,ic,label,o){o=o||{};\n  // best players show what they did well, the worst one what went wrong\n  const tags=(p.tags||[]).filter(t=>o.good==null||!!t[1]===o.good),why=(p.why||[]).map(vdWhy).filter(Boolean),seen=new Set(why);\n  if(o.short)return '<a class=\"vdp s\" href=\"#/m/'+m.id+'\"><span class=\"vi\">'+ic+'</span><span class=\"vn\"><b>'+label+'</b> '+esc(p.name)+' <span class=\"muted\">'+vdShort(p,tags,why)+'</span></span>'+(p.v!=null?rbadge(p.v):'')+'</a>';\n  const kinds=new Set(o.tagsFirst?[]:(p.why||[]).map(w=>w[0])),lines=(o.tagsFirst?[]:why).concat(tags.filter(t=>!kinds.has(t[3][0])).map(t=>vdWhy(t[3])).filter(x=>x&&!seen.has(x)&&seen.add(x)));\n  if(p.soft)lines.push(L('没有特别明显的失误，只是全场评分最低','No glaring mistake, just the lowest rating on the pitch'));\n  return '<div class=\"vdp\"><span class=\"vi\">'+ic+'</span><div class=\"vn\">'+(label?'<div class=\"vt\"><b>'+label+'</b></div>':'')+'<a href=\"#/p/'+p.pid+'\" class=\"vnm\">'+logo(p.team)+' '+esc(p.name)+'</a> <span class=\"muted\">'+p.mins+L(' 分钟',' min')+'</span>'+(tags.length?'<div>'+tags.map(tagChip).join('')+'</div>':'')+(lines.length?'<ul class=\"vdl\">'+lines.map(x=>'<li>'+x+'</li>').join('')+'</ul>':'')+'</div>'+(p.v!=null?rbadge(p.v):'')+'</div>'}\nconst bestOf=(m,id)=>{const N=tnm(id===m.home_id?m.home_name:m.away_name);return L(N+' 最佳',LF('Best for {0}',[N]))};\nfunction verdictHTML(m,v){\n  if(!v||!v.ready)return '<div class=\"card\"><div class=\"empty\">'+L('这场的球员数据还没到，稍后再来看结论','Player data for this match has not arrived yet; check back soon')+'</div></div>';\n  let h=vdCard(vdResult(m,v.fair,v.win,v.so),vdFairWhy(m,v.fair,v.reds),{kicker:L('这场比赛','The match')});\n  h+='<div class=\"card\"><h3>'+L('谁最好，谁最差','Best and worst')+(v.full?'':' <span>'+L('初步结果','Provisional')+'</span>')+'</h3>';\n  if(v.best)h+=vdPerson(m,v.best,'🏆',L('全场最佳','Player of the match'),{good:true});\n  if(v.other)h+=vdPerson(m,v.other,'⭐',zs(bestOf(m,v.other.team)),{good:true});\n  if(v.worst)h+=vdPerson(m,v.worst,'👎',L('全场最差','Worst on the pitch'),{good:false});\n  else h+='<div class=\"vdp\"><span class=\"vi\">👎</span><div class=\"vn\"><div class=\"vt\"><b>'+L('全场最差','Worst on the pitch')+'</b></div>'+(!v.full?L('详细数据还没补齐，通常 1 到 2 小时内补上，到时再判断；上面的人选也可能会变。','Detailed data is still coming in, usually within 1-2 hours; the names above may change too.'):L('上场时间够长的球员太少，这场不评。','Too few players with enough minutes to pick one.'))+'</div></div>';\n  h+='<div class=\"legend\">'+L('全场最佳是评分最高的人，不管输赢；另一个是对方评分最高的人。全场最差先看个人失误：红牌、乌龙、罚丢点球、浪费机会、丢球权、对抗和传球失误，球队丢球和输球不算在他头上；没人有明显失误时，取评分最低的。数据看不到跑位和防守站位，所以这是参考，不是定论。','Player of the match is the highest rating on the pitch, win or lose; the next name is the best of the other side. The worst is judged on his own mistakes first: red cards, own goals, missed penalties, wasted chances, lost balls, duels and passes. Goals conceded and the defeat itself are not held against him; if nobody made a clear mistake it is the lowest rating. The data cannot see positioning, so treat it as a guide, not a final word.')+'</div></div>';\n  for(const id of [m.home_id,m.away_id]){const l=(v.more||[]).filter(p=>p.team===id);if(l.length)h+='<div class=\"card\"><h3><b>'+logo(id)+' '+tnm(id===m.home_id?m.home_name:m.away_name)+'</b> <span>'+L('其他值得一提的球员','Others worth a mention')+'</span></h3>'+l.map(p=>vdPerson(m,p,p.tags[0][1]?'👍':'👎','',{tagsFirst:1})).join('')+'</div>'}\n  h+='<div class=\"card\"><h3>'+L('想看更细的数据','Dig deeper')+'</h3><div class=\"quick\" style=\"padding-top:10px\">'+[['xg',L('机会好坏','Chances')],['role',L('踢法和平时比','Role vs usual')],['stats',L('战术和技术统计','Tactics and stats')],['lineup',L('全队评分','All ratings')]].filter(x=>x[0]!=='xg'||m.xgt).map(([t,n])=>'<a class=\"pill\" href=\"#/m/'+m.id+'?tab='+t+'\">'+n+' ›</a>').join('')+'</div></div>';\n  return h}\n// ---- title predictions: the same 10,000-run simulations as the detailed tables ----\nconst CHAMP={};\nfunction champData(k,D){const key=k+':'+(D.matches??D.played)+':'+(D.left?.length??D.left)+':'+(D.km||[]).filter(x=>x[4]).length;\n  if(CHAMP[k]&&CHAMP[k].key===key)return CHAMP[k];\n  let rows=null;\n  if(CUP(k)){if(D.teams.length>=24&&D.played>=18){const R=cupSim(D,10000);rows=R.ko?R.rows.map(r=>({id:r.id,name:r.t.name,p:r.win,fin:r.fin,top8:r.top8,pts:r.t.pts,gp:r.t.p})):cupKO(D,10000).map(r=>({...r,name:D.teams.find(t=>t.id===r.id).name}))}}\n  else if(D.fix&&D.fix.length)rows=simSeason(D,k,10000).map(t=>{const x=D.teams.find(y=>y.id===t.id);return {id:t.id,name:t.name||x?.name,p:t.first,top4:t.top4,rel:t.rel,proj:t.pts,t:x}});\n  else if(D.matches>=100&&!D.left)rows=D.teams.slice().sort((a,b)=>b.pts-a.pts||(b.gf-b.ga)-(a.gf-a.ga)).map((t,i)=>({id:t.id,name:t.name,p:i?0:1,done:1,top4:i<4?1:0,rel:0,proj:t.pts,t}));\n  if(rows)rows.sort((a,b)=>b.p-a.p||(b.proj||0)-(a.proj||0));\n  return CHAMP[k]={key,rows}}\n// knockout stage under way: real ties where they are known, a random draw among the winners where they are not\nfunction cupKO(D,N){\n  let s=97531;const rnd=()=>{s=(s+0x6D2B79F5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296};\n  const pois=l=>{let k=0,p=Math.exp(-l),c=p;const u=rnd();while(u>c&&k<15){k++;p*=l/k;c+=p}return k};\n  const S=id=>D.str[id]||[1,1],av=(D.H+D.A)/2;\n  const table=D.teams.slice().sort((a,b)=>b.pts-a.pts||(b.gf-b.ga)-(a.gf-a.ga)||b.gf-a.gf||b.agf-a.agf||b.w-a.w||b.aw-a.aw).map(t=>t.id),pos={};table.forEach((id,i)=>pos[id]=i+1);\n  const ST=['knockout-round-playoffs','round-of-16','quarterfinals','semifinals','final'],size=[8,8,4,2,1];\n  const known=ST.map(st=>{const T=[];for(const x of D.km.filter(x=>x[0]===st)){const t=T.find(t=>(t.a===x[2]&&t.b===x[3])||(t.a===x[3]&&t.b===x[2]));if(t)t.g.push(x);else T.push({a:x[2],b:x[3],g:[x]})}T.forEach(t=>t.g.sort((p,q)=>p[10]<q[10]?-1:1));return T});\n  const play=(st,t)=>{// returns the winner of a tie, keeping legs already played\n    if(st===4){const g=t.g&&t.g[0];if(g&&g[4])return g[5]>g[6]||(g[5]===g[6]&&g[7]>g[8])?g[2]:g[3];const x=pois(av*S(t.a)[0]*S(t.b)[1]),y=pois(av*S(t.b)[0]*S(t.a)[1]);return x>y?t.a:y>x?t.b:rnd()<0.5?t.a:t.b}\n    const legs=(t.g||[]).slice(0,2);const homes=legs.map(g=>g[2]);if(legs.length<2){if(!legs.length)homes.push(t.a,t.b);else homes.push(homes[0]===t.a?t.b:t.a)}\n    const G={[t.a]:0,[t.b]:0};let last=homes[1],pens=null;\n    for(let i=0;i<2;i++){const h=homes[i],a=h===t.a?t.b:t.a,g=legs[i];if(g&&g[4]){G[h]+=g[5];G[a]+=g[6];if(i&&g[7]!=null&&g[8]!=null&&g[7]!==g[8])pens=g[7]>g[8]?h:a}else{G[h]+=pois(D.H*S(h)[0]*S(a)[1]);G[a]+=pois(D.A*S(a)[0]*S(h)[1])}}\n    if(G[t.a]!==G[t.b])return G[t.a]>G[t.b]?t.a:t.b;if(pens)return pens;\n    const o=last===t.a?t.b:t.a,x=pois(D.H*S(last)[0]*S(o)[1]/3),y=pois(D.A*S(o)[0]*S(last)[1]/3);return x>y?last:y>x?o:rnd()<0.5?t.a:t.b};\n  const shuf=a=>{for(let i=a.length-1;i>0;i--){const j=Math.floor(rnd()*(i+1));[a[i],a[j]]=[a[j],a[i]]}return a};\n  const win={},fin={};for(const id of table)win[id]=fin[id]=0;\n  for(let it=0;it<N;it++){\n    let inn=table.slice(8,24),seeded=table.slice(0,8);\n    for(let st=0;st<5;st++){\n      if(st===1)inn=inn.concat(seeded);\n      const K=known[st].filter(t=>inn.includes(t.a)&&inn.includes(t.b)),used=new Set(K.flatMap(t=>[t.a,t.b]));let rest=shuf(inn.filter(id=>!used.has(id)));const ties=K.slice();\n      // seeded sides meet unseeded ones in the first two rounds and host the second leg\n      if(st<2){rest.sort((a,b)=>pos[a]-pos[b]);const n=rest.length/2,hi=rest.slice(0,n),lo=shuf(rest.slice(n));hi.forEach((x,i)=>ties.push({a:lo[i],b:x}))}\n      else for(let i=0;i+1<rest.length;i+=2)ties.push({a:rest[i],b:rest[i+1]});\n      if(st===4)for(const t of ties){fin[t.a]++;fin[t.b]++}\n      inn=ties.map(t=>play(st,t));\n    }\n    if(inn[0])win[inn[0]]++;\n  }\n  return table.map(id=>({id,p:win[id]/N,fin:fin[id]/N,ko:1})).filter(r=>r.fin>0||r.p>0)}\n// always names one side; how sure we are comes after it\nconst sure=x=>x>=0.6?L('把握大','confident'):x>=0.45?L('把握中等','fairly confident'):L('把握小','low confidence');\nfunction champHead(k,C){const a=C.rows[0],A=tnm(a.name);\n  return a.done?L(A+' 是冠军',LF('{0} are champions',[A])):a.p>=0.95?L(A+' 夺冠，基本锁定',LF('{0} to win it: all but done',[A])):L(A+' 夺冠 · '+sure(a.p),LF('{0} to win it · {1}',[A,sure(a.p)]))}\nconst vsAvg=x=>{const d=Math.round(x-100);return Math.abs(d)<5?L('和平均差不多','about average'):d>0?L('比平均强 '+d+'%',LF('{0}% better than average',[d])):L('比平均弱 '+(-d)+'%',LF('{0}% worse than average',[-d]))};\nfunction champWhy(k,D,C){const out=[],a=C.rows[0],b=C.rows[1];\n  if(!CUP(k)){const t=a.t,o=D.teams.filter(x=>x.id!==t.id).sort((x,y)=>y.pts-x.pts)[0];if(!t||!o)return out;\n    const gap=t.pts-o.pts;out.push((gap>0?L('现在 '+t.pts+' 分，领先第二名 '+tnm(o.name)+' '+gap+' 分',LF('On {0} points, {1} clear of {2}',[t.pts,gap,tnm(o.name)])):gap===0?L('现在 '+t.pts+' 分，和 '+tnm(o.name)+' 同分',LF('On {0} points, level with {1}',[t.pts,tnm(o.name)])):L('现在 '+t.pts+' 分，落后 '+tnm(o.name)+' '+(-gap)+' 分，但后劲更足',LF('On {0} points, {1} behind {2}, but stronger from here',[t.pts,-gap,tnm(o.name)])))+vdLink('#/l/'+k+'/table',L('积分榜','table')));\n    if(a.done)return out;\n    out.push(L('实力排联赛第 '+t.rank+'：进攻'+vsAvg(t.att)+'，防守'+vsAvg(t.def),LF('Rated #{0} in the league: attack {1}, defence {2}',[t.rank,vsAvg(t.att),vsAvg(t.def)]))+vdLink('#/l/'+k+'/power',L('实力榜','ratings')));\n    if(b)out.push(L('剩下 '+t.left+' 场模拟 1 万次，平均拿到 '+Math.round(a.proj)+' 分，'+tnm(b.name)+' 平均 '+Math.round(b.proj)+' 分',LF('Over 10,000 simulations of the {0} games left they average {1} points; {2} average {3}',[t.left,Math.round(a.proj),tnm(b.name),Math.round(b.proj)])));\n    if(t.diff>=3)out.push(L('风险：现在的积分比表现多出约 '+Math.round(t.diff)+' 分，这部分带有运气，后面可能回落',LF('Risk: they have about {0} more points than their play deserved, and that luck may fade',[Math.round(t.diff)]))+vdLink('#/l/'+k+'/power?t='+t.id,L('为什么','why')));\n    else if(t.diff<=-3)out.push(L('潜力：现在的积分比表现少了约 '+Math.round(-t.diff)+' 分，后面可能补回来',LF('Upside: they have about {0} fewer points than their play deserved',[Math.round(-t.diff)]))+vdLink('#/l/'+k+'/power?t='+t.id,L('为什么','why')));\n    if(t.sosLeft>=0.08)out.push(L('风险：剩下的对手比平均更难','Risk: a harder run-in than average'));else if(t.sosLeft!=null&&t.sosLeft<=-0.08)out.push(L('有利：剩下的对手比平均更容易','In their favour: an easier run-in than average'));\n    return out}\n  const st=D.str[a.id]||[1,1],T=D.teams.find(t=>t.id===a.id),rk=D.teams.slice().sort((x,y)=>y.pts-x.pts||(y.gf-y.ga)-(x.gf-x.ga)).findIndex(t=>t.id===a.id)+1;\n  out.push(L('欧战表现：进攻'+vsAvg(100*st[0])+'，防守'+vsAvg(100/st[1]),LF('In Europe: attack {0}, defence {1}',[vsAvg(100*st[0]),vsAvg(100/st[1])])));\n  if(T)out.push(L('联赛阶段 '+T.p+' 场拿到 '+T.pts+' 分，排第 '+rk,LF('{0} points from {1} league-phase games, placed #{2}',[T.pts,T.p,rk]))+(a.top8!=null?L('，直接进 16 强的概率 '+pct0(a.top8),LF('; {0} to go straight to the last 16',[pct0(a.top8)])):'')+vdLink('#/l/'+k+'/table',L('积分榜','table')));\n  out.push(L('按实力模拟 1 万次，'+pct0(a.fin)+' 的情况能进决赛',LF('They reach the final in {0} of 10,000 simulations',[pct0(a.fin)]))+vdLink('#/l/'+k+'/'+(a.ko?'bracket':'sim'),a.ko?L('对阵','bracket'):L('各轮概率','round by round')));\n  out.push(L('提醒：淘汰赛场次少，爆冷常见；实力只按欧战比赛算，没算国内联赛','Note: knockouts are short and upsets are common; strength here uses European games only, not domestic form'));\n  return out}\nconst champBars=(k,C,n)=>'<div class=\"vdb\">'+C.rows.slice(0,n).filter(r=>r.p>0).map(r=>'<a href=\"#/t/'+r.id+(CUP(k)?'':'?league='+k)+'\"><span class=\"n\">'+logo(r.id)+' '+tnm(r.name)+'</span><i><b style=\"width:'+Math.max(1,r.p*100).toFixed(1)+'%\"></b></i><span class=\"p\">'+pct0(r.p)+'</span></a>').join('')+'</div>';\nconst champNo=k=>vdCard(L('比赛还太少，暂时不预测冠军','Too early to call a winner'),[],{kicker:L('谁会夺冠','Who will win it')});\nfunction champCard(k,D){const C=champData(k,D);if(!C.rows||!C.rows.length)return champNo(k);\n  return vdCard('🏆 '+champHead(k,C),champWhy(k,D,C),{kicker:L('谁会夺冠','Who will win it'),extra:champBars(k,C,5)})}\nfunction champRow(k,D){const C=champData(k,D);const a=C.rows&&C.rows[0];\n  return '<a class=\"vdr\" href=\"#/v?lg='+k+'\"><span class=\"vn\"><small>'+LZ[k]+'</small>'+(a?logo(a.id)+' <b>'+zs(champHead(k,C))+'</b>':L('比赛还太少，暂时不预测','Too early to call'))+'</span>'+(a?'<span class=\"vp\">'+pct0(a.p)+'</span>':'')+'</a>'}\n// ---- match picks ----\nfunction vdProb(m,D){if(!D)return null;\n  if(!CUP(m.league)){const f=(D.fix||[]).find(x=>x[0]===String(m.id));return f?[f[3],f[4],Math.max(0,1-f[3]-f[4])]:null}\n  const h=D.str&&D.str[m.home_id],a=D.str&&D.str[m.away_id];if(!h||!a)return null;const n=m.stage==='final',av=(D.H+D.A)/2;return gapWDL((n?av:D.H)*h[0]*a[1],(n?av:D.A)*a[0]*h[1])}\n// every match gets one of three calls: home win, draw or away win\nconst pickIdx=p=>p.indexOf(Math.max(...p));\nfunction pickCall(m,p){const i=pickIdx(p),H=tnm(m.home_name),A=tnm(m.away_name);return i===1?L(H+' 和 '+A+' 打平',LF('{0} and {1} to draw',[H,A])):L((i?A:H)+' 胜',LF('{0} to win',[i?A:H]))}\nconst pickHead=(m,p)=>pickCall(m,p)+' · '+sure(Math.max(...p));\nfunction closeLine(m,p){const i=pickIdx(p),o=p.map((x,k)=>[x,k]).sort((a,b)=>b[0]-a[0])[1],d=Math.round(100*p[i])-Math.round(100*o[0]);if(p[i]>=0.45)return '';\n  const N=k=>k===1?L('平局','the draw'):L(tnm(k?m.away_name:m.home_name)+' 胜',LF('{0} winning',[tnm(k?m.away_name:m.home_name)]));\n  return L('把握小的原因：第二可能的结果是'+N(o[1])+'，只差 '+d+' 个百分点',LF('Why low confidence: the next likeliest result, {0}, is only {1} points behind',[N(o[1]),d]))}\n// how often has the model been right when it was this sure? (finished league matches, all five leagues)\nfunction trustLine(rec,p){if(!rec||!rec.matches)return '';const x=Math.max(...p),lo=x-0.05,hi=x+0.05;let n=0,hit=0;\n  for(const m of rec.matches){const q=m[7].map(v=>v/1000),y=Math.max(...q);if(y<lo||y>hi)continue;n++;const o=m[5]>m[6]?0:m[5]===m[6]?1:2;if(q.indexOf(y)===o)hit++}\n  return n>=20?L('可信度：过去把握差不多的 '+n+' 场预测，猜中了 '+Math.round(100*hit/n)+'%',LF('Track record: of {0} past forecasts this confident, {1}% came true',[n,Math.round(100*hit/n)]))+vdLink('#/record',L('预测战绩','record')):''}\n// ---- who the attack depends on, and what changes without them ----\n// change on paper of one side's line-up: from the announced eleven, or from the players the reader has taken out\nfunction atkQ(K,T,out,xi){if(!T)return 0;\n  if(xi){const s=xi.reduce((x,p)=>x+(T.rates[p.id]!=null?T.rates[p.id]:K.base[/^G/.test(p.pos)?'GK':/^(CD|CB|LB|RB|LWB|RWB|SW|D)(\\b|-|$)/.test(p.pos)?'DEF':/M/.test(p.pos)?'MID':'FWD']),0);return Math.max(-0.4,Math.min(0.4,s/T.usual-1))}\n  return Math.max(-0.4,atkAll(T).filter(x=>out.has(x.id)).reduce((x,y)=>x+(y.q||0),0))}\n// likely absentees: banned, or a regular who has not appeared lately. Everyone else is assumed fit.\nconst isOut=x=>x.why!=='risk'&&!x.soft,atkAll=T=>T.pl.concat((T.av||[]).filter(x=>isOut(x)&&!T.pl.some(y=>y.id===x.id))),outSet=T=>new Set(T?(T.av||[]).filter(isOut).map(x=>x.id):[]);\n// injury words from the Premier League list\nconst INJW={thigh:'大腿',hamstring:'腿筋',knee:'膝盖',head:'头部',ankle:'脚踝',hip:'髋部',foot:'脚部',back:'背部',groin:'腹股沟',leg:'腿部',achilles:'跟腱',muscular:'肌肉',muscle:'肌肉',calf:'小腿',shin:'胫骨',shoulder:'肩部',arm:'手臂',hand:'手部',wrist:'手腕',rib:'肋骨',chest:'胸部',neck:'颈部',toe:'脚趾',elbow:'肘部',quad:'大腿',abdominal:'腹部',cruciate:'十字韧带',face:'面部'},INJE={thigh:'el muslo',hamstring:'los isquiotibiales',knee:'la rodilla',head:'la cabeza',ankle:'el tobillo',hip:'la cadera',foot:'el pie',back:'la espalda',groin:'la ingle',leg:'la pierna',achilles:'el tendón de Aquiles',muscular:'un músculo',muscle:'un músculo',calf:'el gemelo',shin:'la espinilla',shoulder:'el hombro',arm:'el brazo',hand:'la mano',wrist:'la muñeca',rib:'las costillas',chest:'el pecho',neck:'el cuello',toe:'un dedo del pie',elbow:'el codo',quad:'el cuádriceps',abdominal:'el abdomen',cruciate:'los ligamentos cruzados',face:'la cara'};\nconst injWhat=w=>w==='illness'?L('生病','Ill'):w==='knock'?L('被撞伤','Knock'):/fitness|fatigue/.test(w||'')?L('体能不足','Lacking fitness'):INJW[w]?(LANG==='es'?'Lesión en '+INJE[w]:L(INJW[w]+'受伤',w[0].toUpperCase()+w.slice(1)+(w==='cruciate'?' ligament':'')+' injury')):L('受伤','Injured');\nconst MONN=['January','February','March','April','May','June','July','August','September','October','November','December'],MONE=['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];\n// lists that only say early, mid or late in the month: do not turn that into an exact day\nconst backDay=x=>{const mo=+x.back.slice(5,7);return x.ap?L(mo+' 月'+['上旬','中旬','下旬'][x.ap-1],LF(['early {0}','mid {0}','late {0}'][x.ap-1],[LANG==='es'?MONE[mo-1]:MONN[mo-1]])):md(x.back+'T12:00:00Z')};\nconst injBack=x=>x.due?L('，预计能赶上这场，还不确定',', expected back in time, not certain'):x.back?L('，预计 '+backDay(x)+(x.ap?'':' 左右')+'复出',x.ap?LF(', expected back in {0}',[backDay(x)]):LF(', expected back around {0}',[backDay(x)])):x.so?L('，本赛季不会复出',', out for the season'):x.ms?L('，上一轮已经缺阵，这场也不确定',', missed the last round and still doubtful'):x.soft&&x.ch==null?L('，能不能出场还不确定',', doubtful'):x.ch>0?L('，出场可能 '+x.ch+'%',LF(', {0}% chance of playing',[x.ch])):L('，复出时间未定',', no return date');\nfunction whyOut(x,lg){return x.why==='inj'?injWhat(x.what)+injBack(x):x.why==='ban'?(x.back?L('停赛到 '+md(x.back+'T12:00:00Z'),LF('Suspended until {0}',[md(x.back+'T12:00:00Z')])):L('停赛中','Suspended')):x.why==='absent'&&x.fit?L('主力，最近 '+x.n+' 场都没出场，伤停名单里没有他，可能是轮换或落选',LF('Regular starter who missed the last {0} matches; not on the injury list, so probably rested or dropped',[x.n])):x.why==='red'?L('上一场被罚下，这场停赛','Sent off last time, banned for this one'):x.why==='yellow'?(x.soft?L('累计 '+x.n+' 张黄牌，即将停赛（法甲通常隔一场才执行）',LF('{0} yellow cards, ban coming (in Ligue 1 it usually starts a match later)',[x.n])):lg==='esp.1'?L('累计 '+x.n+' 张黄牌，这场大概率停赛',LF('{0} yellow cards, very likely banned for this one',[x.n])):L('累计 '+x.n+' 张黄牌，这场停赛',LF('{0} yellow cards, banned for this one',[x.n]))):x.why==='absent'?L('主力，最近 '+x.n+' 场都没出场，原因没有公布，可能是伤病',LF('Regular starter who missed the last {0} matches; no reason published, may be injured',[x.n])):L('已有 '+x.n+' 张黄牌，再吃一张就停赛',LF('On {0} yellow cards; one more means a ban',[x.n]))}\nconst avIcon=x=>x.why==='inj'?'🏥':x.why==='ban'||x.why==='red'?'🟥':x.why==='absent'?'❓':'🟨';\nconst injNote=(h,a,H,A)=>{const nm=k=>k==='fpl'?L('英超官方 Fantasy 游戏','the official Fantasy Premier League game'):L(' Biwenger 足球经理游戏','the Biwenger fantasy game');\n  return h&&a?L('伤停来自'+[...new Set([nm(h),nm(a)])].join('和')+'的名单，每几小时更新一次；临场变化可能来不及反映。',nm(h)===nm(a)?LF('Injuries and bans come from {0}, refreshed every few hours; late changes may be missed.',[nm(h)]):LF('Injuries and bans come from {0} and {1}, refreshed every few hours; late changes may be missed.',[nm(h),nm(a)])):h||a?L((h?H:A)+'的伤停来自'+nm(h||a)+'的名单；'+(h?A:H)+'没有免费的伤病名单，刚受伤的球员看不到。',LF('{0}: injuries come from {1}. {2}: no free injury list, so fresh injuries will not show.',[h?H:A,nm(h||a),h?A:H])):L('这两队没有免费的伤病名单（目前只有英超、西甲和欧冠球队有），所以刚受伤的球员这里看不到。停赛是按红黄牌记录和联赛规则推算的，以官方公布为准。','There is no free injury list for these two teams (only Premier League, LaLiga and Champions League clubs have one), so players who have just been injured will not show here. Bans are worked out from the card records and league rules; the official list decides.')};\nfunction avRow(x,lg,o){const tag=o&&o.side!=null&&isOut(x)?'button type=\"button\" data-atk=\"'+o.side+'\" data-id=\"'+x.id+'\" aria-pressed=\"false\"':'div',eff=x.q<=-0.01&&isOut(x)&&o&&o.att?L('少了他，进攻约减弱 '+Math.max(1,Math.round(-100*x.q*o.b))+'%',LF('Without him the attack is about {0}% weaker',[Math.max(1,Math.round(-100*x.q*o.b))])):isOut(x)?(x.grp==='GK'||x.grp==='DEF'?L('防守球员，他对防守的影响没有算进概率','A defensive player; the effect on defence is not in the odds'):L('对进攻影响很小','Little effect on the attack')):'';\n  return '<'+tag+' class=\"atk'+(isOut(x)&&tag!=='div'?' off':'')+'\"><span class=\"'+(tag==='div'?'ai':'bx')+'\">'+(tag==='div'?avIcon(x):'✓')+'</span><span class=\"vn\"><b>'+esc(x.name)+'</b><small>'+(tag==='div'?'':avIcon(x)+' ')+whyOut(x,lg)+'</small>'+(eff?'<small>'+eff+'</small>':'')+'</span></'+tag.split(' ')[0]+'>'}\nfunction availHTML(m,K,xi){let h='',any=0;\n  [K.h,K.a].forEach((T,side)=>{const N=tnm(side?m.away_name:m.home_name),on=xi&&new Set(xi[side].map(p=>p.id)),av=T?(T.av||[]).filter(x=>!xi||(x.why==='risk'&&on.has(x.id))):[];any+=av.length;\n    h+='<div class=\"avt\">'+N+'</div>'+(av.length?av.map(x=>avRow(x,m.league,{side:xi?null:side,att:1,b:K.b[0]})).join(''):'<div class=\"atr muted\">'+(xi?L('首发里没有人差一张黄牌就停赛','No starter is one yellow card from a ban'):T&&T.far?L('这不是他们在这项赛事的下一场，停赛和缺阵要等前面的比赛踢完再算','Not their next match in this competition; bans and absences are worked out once the earlier ones are played'):T&&T.inj?L('没有主力受伤或停赛','No regulars injured or banned'):L('没有发现停赛或连续缺阵的主力（伤病未知）','No bans or missing regulars found (injuries unknown)'))+'</div>')});\n  return '<div class=\"card\"><h3>'+(xi?L('谁再吃一张黄牌就停赛','Who is one yellow card from a ban'):L('谁可能上不了','Who may be missing'))+'</h3>'+h+'<div class=\"legend\">'+(xi?'':L('打勾表示会上场，已去掉勾的已经算进预测，点一下可以改。用本赛季检验：红牌后下一场 134 次有 132 次没上；累计黄牌停赛，英超、德甲、意甲 21 次全部没上，西甲 23 次有 18 次；主力连续 2 场没出场，下一场只有 21% 首发。','A tick means playing; unticked players are already taken out of the prediction, tap to change. Checked on this season: after a red card, 132 of 134 missed the next match; for yellow-card bans, 21 of 21 in the Premier League, Bundesliga and Serie A and 18 of 23 in LaLiga; regulars absent for two matches started the next one only 21% of the time.')+' ')+injNote(K.h&&K.h.inj,K.a&&K.a.inj,tnm(m.home_name),tnm(m.away_name))+'</div></div>'}\n// the published chances, moved by how much the expected goals change\nfunction atkProb(K,p0,qh,qa,b){const a=gapWDL(K.lam[0],K.lam[1]),c=gapWDL(K.lam[0]*(1+b*qh),K.lam[1]*(1+b*qa)),r=p0.map((x,i)=>Math.max(0.001,x+c[i]-a[i])),s=r[0]+r[1]+r[2];return r.map(x=>x/s)}\nconst preXI=m=>{const t=m.detail&&m.detail.teams;if(!t||!t.home||!t.away)return null;const f=x=>(x.players||[]).filter(p=>p.st);const h=f(t.home),a=f(t.away);return h.length===11&&a.length===11?[h,a]:null};\nfunction atkHTML(m,pv,p0){const K=pv.atk;if(!K)return '';const xi=preXI(m);let h='';\n  h+=availHTML(m,K,xi);const outs=[outSet(K.h),outSet(K.a)];\n  [K.h,K.a].forEach((T,side)=>{if(!T||!T.pl.length)return;const N=tnm(side?m.away_name:m.home_name),att=K.att[side],top=T.pl.slice().sort((a,b)=>b.up-a.up)[0];\n    const share=T.over>3&&top.up>0?Math.min(100,Math.round(100*top.up/T.over)):0,on=xi&&new Set(xi[side].map(p=>p.id));\n    h+='<div class=\"card\"><h3>'+zs(L(N+' 的进攻靠谁',LF('Who {0}\\'s attack depends on',[N])))+'</h3><div class=\"atr\">'+zs(L(N+' 的进攻'+vsAvg(att),LF('{0}\\'s attack is {1}',[N,vsAvg(att)])))+(att>=105&&share>=10?zs(L('。强出来的部分约 '+share+'% 来自 '+esc(top.name),LF('. About {0}% of that edge comes from {1}',[share,esc(top.name)]))):'')+L('。','. ')+(xi?'':'<span class=\"muted\">'+L('点一下球员，看他不首发会怎样。','Tap a player to see what happens if he does not start.')+'</span>')+'</div>'+\n      T.pl.map(x=>{const no=on?!on.has(x.id):outs[side].has(x.id),e=Math.round(att*(1+K.b[0]*x.q)),info=L('参与了全队 '+Math.round(100*x.sh)+'% 的机会 · '+x.g+' 球 '+x.a+' 助攻 · 首发 '+x.st+'/'+T.n+' 场',LF('In on {0}% of the chances · {1} goals, {2} assists · started {3} of {4}',[Math.round(100*x.sh),x.g,x.a,x.st,T.n]))+(!on&&!x.last?L(' · 最近 5 场都没首发',' · no starts in the last 5'):'');\n        const eff=on?(no?L('这场不首发','Not starting today'):L('这场首发','Starting today')):e<att&&vsAvg(e)!==vsAvg(att)?L('他不首发：球队从'+vsAvg(att)+'变成'+vsAvg(e),LF('Without him the team goes from {0} to {1}',[vsAvg(att),vsAvg(e)])):L('他不首发：影响很小，替补水平接近，或他本来就常轮换','Without him: little change, as the stand-ins are similar or he is often rotated');\n        return '<'+(on?'div':'button type=\"button\" data-atk=\"'+side+'\" data-id=\"'+x.id+'\" aria-pressed=\"'+!no+'\"')+' class=\"atk'+(no?' off':'')+'\"><span class=\"bx\">✓</span><span class=\"vn\"><b>'+esc(x.name)+'</b><small>'+info+'</small><small>'+zs(eff)+'</small></span></'+(on?'div':'button')+'>'}).join('')+'</div>'});\n  if(!h)return '';\n  return h+'<div class=\"card\" id=\"atk-out\">'+atkOut(m,pv,p0,outs)+'</div>'}\nfunction atkOut(m,pv,p0,out){const K=pv.atk,xi=preXI(m),names=[K.h,K.a].map((T,i)=>T?atkAll(T).filter(x=>out[i].has(x.id)).map(x=>esc(x.name)):[]),any=xi||names[0].length||names[1].length;\n  const legend='<div class=\"legend\">'+L('机会参与 = 自己射门的 xG + 传给队友射门的 xA，含欧战。用本赛季五大联赛 808 次球队出场检验：首发名单在纸面上弱 10%，实际创造的机会平均只少约 4%，因为队友会补上，但误差不小，所以给出范围。只算进攻，没算后卫和门将缺阵对防守的影响。','Involvement = xG of his own shots plus xA of his passes, European games included. Checked on 808 team performances in the five leagues this season: a line-up 10% weaker on paper created only about 4% less, because team-mates fill in, but the uncertainty is large, hence the range. This covers attack only, not the effect of missing defenders or goalkeepers.')+'</div>';\n  if(!any)return '<h3>'+L('如果有人不首发','If someone does not start')+'</h3><div class=\"atr\">'+L('点上面的球员去掉勾，这里会重新算胜平负。首发名单公布后（开赛前约 1 小时）会自动按实际名单算。','Untick players above and the odds are worked out again here. Once the line-ups are out, about an hour before kick-off, the real ones are used automatically.')+'</div>'+legend;\n  const q=[K.h,K.a].map((T,i)=>atkQ(K,T,out[i],xi&&xi[i])),p=atkProb(K,p0,q[0],q[1],K.b[0]);let h='<h3>'+(xi?L('按公布的首发重新算','With the announced line-ups'):L('少了他们会怎样','Without them'))+'</h3>';\n  [K.h,K.a].forEach((T,i)=>{if(!T||(!xi&&!names[i].length))return;const N=tnm(i?m.away_name:m.home_name),at=K.att[i],f=b=>Math.round(at*(1+b*q[i])),lo=Math.min(f(K.b[1]),f(K.b[2])),hi=Math.max(f(K.b[1]),f(K.b[2])),sg=x=>(x>100?'+':'')+(x-100)+'%';\n    h+='<div class=\"atr\">'+(xi?'':'<b>'+names[i].join(L('、',', '))+'</b><br>')+(f(K.b[0])===at?zs(L(N+' 的进攻：几乎没变化',LF('{0}\\'s attack: almost no change',[N]))):zs(L(N+' 的进攻：从'+vsAvg(at)+'，变成'+vsAvg(f(K.b[0])),LF('{0}\\'s attack: from {1} to about {2}',[N,vsAvg(at),vsAvg(f(K.b[0]))]))))+(lo<hi&&f(K.b[0])!==at?' <span class=\"muted\">'+L('（范围 '+sg(lo)+' 到 '+sg(hi)+'）',LF('(range {0} to {1})',[sg(lo),sg(hi)]))+'</span>':'')+'</div>'});\n  const same=pickIdx(p)===pickIdx(p0);\n  return h+'<div class=\"atr\"><b>'+zs(same?L('结论不变：','Same call: '):L('结论改变：','The call changes: '))+zs(pickHead(m,p))+'</b></div><div style=\"padding:0 12px 10px\">'+probBar(p[0],p[1],p[2],1)+'<div class=\"muted\" style=\"font-size:12px;padding-top:4px\">'+L('原来：胜 ','Before: W ')+pct0(p0[0])+L('，平 ',', D ')+pct0(p0[1])+L('，负 ',', L ')+pct0(p0[2])+L('（'+tnm(m.home_name)+'）',LF(' ({0})',[tnm(m.home_name)]))+'</div></div>'+legend}\nfunction bindAtk(m,pv){const bs=app.querySelectorAll('[data-atk]');if(!bs.length)return;const out=[outSet(pv.atk.h),outSet(pv.atk.a)],p0=[pv.prob.w,pv.prob.d,pv.prob.l];\n  bs.forEach(b=>b.addEventListener('click',()=>{const o=out[+b.dataset.atk],id=b.dataset.id,off=!o.has(id);off?o.add(id):o.delete(id);bs.forEach(c=>{if(c.dataset.id===id&&c.dataset.atk===b.dataset.atk){c.classList.toggle('off',off);c.setAttribute('aria-pressed',String(!off))}});$('#atk-out').innerHTML=atkOut(m,pv,p0,out)}))}\nconst outShort=x=>x.why==='inj'?(x.what==='illness'?L('生病','ill'):L('受伤','injured')):x.why==='absent'?L('连续 '+x.n+' 场没出场',LF('missed the last {0}',[x.n])):L('停赛','banned');\nfunction preVerdictHTML(m,pv,D,rec){\n  const pub=pv.prob?[pv.prob.w,pv.prob.d,pv.prob.l]:null,K=pub&&pv.atk,XI=K&&preXI(m),OS=K&&[outSet(K.h),outSet(K.a)],p=K?atkProb(K,pub,atkQ(K,K.h,OS[0],XI&&XI[0]),atkQ(K,K.a,OS[1],XI&&XI[1]),K.b[0]):pub,H=tnm(m.home_name),A=tnm(m.away_name),why=[];\n  const link='<div class=\"card\"><h3>'+L('想看更细的数据','Dig deeper')+'</h3><div class=\"quick\" style=\"padding-top:10px\"><a class=\"pill\" href=\"#/m/'+m.id+'?tab=preview\">'+L('近期战绩和交手','Form and head to head')+' ›</a>'+(CUP(m.league)?'':'<a class=\"pill\" href=\"#/l/'+m.league+'/power\">'+L('两队实力','Team ratings')+' ›</a>')+'</div></div>';\n  if(!p)return vdCard(L('数据还不够，暂时不预测这场','Not enough data to call this one'),[],{kicker:L('谁会赢','Who will win')})+link;\n  if(!CUP(m.league)&&D){const h=D.teams.find(t=>t.id===m.home_id),a=D.teams.find(t=>t.id===m.away_id);\n    if(h&&a){why.push(L('实力：'+H+' 排联赛第 '+h.rank+'，'+A+' 排第 '+a.rank,LF('Strength: {0} are rated #{1} in the league, {2} #{3}',[H,h.rank,A,a.rank])));\n      const fav=p[0]>=p[2];for(const [x,y,X,Y] of fav?[[h,a,H,A],[a,h,A,H]]:[[a,h,A,H],[h,a,H,A]])why.push(L(X+' 的进攻'+vsAvg(x.att)+'，'+Y+' 的防守'+vsAvg(y.def),LF('{0}\\'s attack is {1}; {2}\\'s defence is {3}',[X,vsAvg(x.att),Y,vsAvg(y.def)])))}\n    if(D.home>D.away)why.push(L('主场优势：这个联赛主队平均每场比客队多进 '+(D.home-D.away).toFixed(1)+' 球',LF('Home edge: home sides in this league average {0} more goals than visitors',[(D.home-D.away).toFixed(1)])))}\n  else if(D&&D.str){const s=D.str,h=s[m.home_id],a=s[m.away_id];if(h&&a){why.push(L(H+'：欧战进攻'+vsAvg(100*h[0])+'，防守'+vsAvg(100/h[1]),LF('{0} in Europe: attack {1}, defence {2}',[H,vsAvg(100*h[0]),vsAvg(100/h[1])])));why.push(L(A+'：欧战进攻'+vsAvg(100*a[0])+'，防守'+vsAvg(100/a[1]),LF('{0} in Europe: attack {1}, defence {2}',[A,vsAvg(100*a[0]),vsAvg(100/a[1])])))}}\n  const f5=(l,id)=>l.reduce((s,x)=>{const me=x.home_id===id?x.home_score:x.away_score,op=x.home_id===id?x.away_score:x.home_score;return s+(me>op?3:me===op?1:0)},0);\n  if(pv.home.length>=3&&pv.away.length>=3)why.push(L('近况：'+H+' 最近 '+pv.home.length+' 场拿了 '+f5(pv.home,m.home_id)+' 分，'+A+' 最近 '+pv.away.length+' 场拿了 '+f5(pv.away,m.away_id)+' 分（只供参考，没有直接算进概率）',LF('Form: {0} took {1} points from their last {2}, {3} took {4} from {5} (for reference; not fed into the odds directly)',[H,f5(pv.home,m.home_id),pv.home.length,A,f5(pv.away,m.away_id),pv.away.length])));\n  const cl=closeLine(m,p);if(cl)why.unshift(cl);if(XI)why.unshift(L('已经按公布的首发名单算过','Worked out with the announced line-ups'));\n  else if(K){[[K.a,A],[K.h,H]].forEach(([T,N])=>{const l=T?(T.av||[]).filter(isOut).sort((a,b)=>(a.q||0)-(b.q||0)):[];if(l.length)why.unshift(L(N+' 可能缺人：'+l.slice(0,3).map(x=>esc(x.name)+'（'+outShort(x)+'）').join('、')+(l.length>3?' 等 '+l.length+' 人':'')+'，已经算进概率',LF('{0} may be without {1}; already in the odds',[N,l.slice(0,3).map(x=>esc(x.name)+' ('+outShort(x)+')').join(', ')+(l.length>3?LF(' and {0} more',[l.length-3]):'')])))});}\n  const tr=CUP(m.league)?'':trustLine(rec,p);if(tr)why.push(tr);\n  return vdCard(pickHead(m,p),why,{kicker:L('谁会赢','Who will win'),extra:'<div class=\"pv-prob\"><div class=\"nm\"><span>'+H+' '+L('胜','win')+'</span><span>'+L('平','Draw')+'</span><span>'+A+' '+L('胜','win')+'</span></div>'+probBar(p[0],p[1],p[2],1)+'</div>',note:pv.atk?(XI?'':K.h&&K.h.inj&&K.a&&K.a.inj?L('伤病、停赛和连续缺阵的主力已经算进来，也可以在下面自己改。只算了对进攻的影响。','Injuries, bans and missing regulars are included; you can change them below. Only the effect on attack is counted.'):K.h&&K.h.inj||K.a&&K.a.inj?L('停赛和连续缺阵的主力已经算进来；伤病只有一队有名单，另一队刚受伤的球员看不到，可以在下面自己去掉勾。只算了对进攻的影响。','Bans and missing regulars are included; only one side has an injury list, so untick fresh injuries on the other side yourself. Only the effect on attack is counted.'):L('停赛和连续缺阵的主力已经算进来；刚受伤的球员看不到，可以在下面自己去掉勾。只算了对进攻的影响。','Bans and regulars who have been missing are included; fresh injuries are not visible, so untick players below yourself. Only the effect on attack is counted.')):L('没有算进伤病、停赛、轮换和天气。','Injuries, suspensions, rotation and weather are not included.')})+(pub?atkHTML(m,pv,pub):'')+link}\n// ---- the conclusions page ----\nconst lgData=k=>api(CUP(k)?'/api/cupsim?league='+k:'/api/teamrating?league='+k,300e3).catch(()=>null);\nconst dayKey=s=>ymd(new Date(s));\n// expected goals behind a forecast, and the forecast after taking out the likely absentees\nfunction vdLam(m,D){if(!D)return null;\n  if(!CUP(m.league)){const h=D.teams&&D.teams.find(t=>t.id===m.home_id),a=D.teams&&D.teams.find(t=>t.id===m.away_id);return h&&a?[D.home*h.att/a.def,D.away*a.att/h.def]:null}\n  const h=D.str&&D.str[m.home_id],a=D.str&&D.str[m.away_id];if(!h||!a)return null;const n=m.stage==='final',av=(D.H+D.A)/2;return[(n?av:D.H)*h[0]*a[1],(n?av:D.A)*a[0]*h[1]]}\nfunction vdAdj(m,D,p,A){const q=A&&A.adj[m.id],l=q&&(q[0]||q[1])&&vdLam(m,D);return l?atkProb({lam:l},p,q[0],q[1],A.b):p}\nasync function availOf(ms){const out={adj:{},b:0};for(let i=0;i<ms.length;i+=20){const ids=ms.slice(i,i+20).map(m=>m.id).join(',');for(let n=0;n<9;n++){let r=null;try{r=await api('/api/avail?ids='+ids,n?0:60e3)}catch(e){break}Object.assign(out.adj,r.adj);out.b=r.b;if(!r.pending)break}}return out}\nfunction availLine(m,A){const q=A&&A.adj[m.id];if(!q||!(q[2].length||q[3].length))return '';return '<div class=\"t\" style=\"padding-top:4px\">'+L('可能缺阵：','May miss out: ')+q[2].concat(q[3]).slice(0,4).map(x=>esc(x[0])).join(L('、',', '))+(q[2].length+q[3].length>4?L(' 等',' and others'):'')+'</div>'}\n// the players a side leans on, and who is close to a ban\nconst keymen=(id,k)=>api('/api/keymen/'+id+'?league='+k,300e3).catch(()=>null);\nfunction keyCard(name,k,K){if(!K||!K.pl||!K.pl.length)return '';const t=K.pl[0],N=tnm(name),s3=Math.round(100*K.pl.slice(0,3).reduce((s,x)=>s+x.sh,0));\n  const w=e=>Math.max(1,Math.round(-42*e.q)),big=K.pl.slice().sort((a,b)=>a.q-b.q)[0],why=[\n    K.pl.slice(0,3).map(x=>'<a href=\"#/p/'+x.id+'\"><b>'+esc(x.name)+'</b></a> '+Math.round(100*x.sh)+'%').join(L('、',', '))+L('：三人合计参与全队 '+s3+'% 的机会',LF(': together in on {0}% of the chances',[s3]))];\n  if(big.q<=-0.02)why.push(L('最缺不得的是 '+esc(big.name)+'：他不首发，进攻约减弱 '+w(big)+'%',LF('Hardest to replace: {0}. Without him the attack is about {1}% weaker',[esc(big.name),w(big)])));else why.push(L('进攻比较分散，少了哪一个影响都不大','The attack is spread out; losing any one player changes little'));\n  const out=(K.av||[]).filter(isOut),risk=(K.av||[]).filter(x=>x.why==='risk');\n  why.push(out.length?L('下一场'+LZ[k]+'可能缺：',LF('May miss the next {0} match: ',[LZ[k]]))+out.slice(0,4).map(x=>esc(x.name)+L('（','  (').replace('  ',' ')+outShort(x)+L('）',')')).join(L('、',', ')):K.inj?L('没有主力受伤或停赛','No regulars injured or banned'):L('没有发现停赛或连续缺阵的主力（伤病未知）','No bans or missing regulars found (injuries unknown)'));\n  const doubt=(K.av||[]).filter(x=>x.soft&&(x.why==='inj'||x.why==='ban'));if(doubt.length)why.push(L('出场还不确定：','Doubtful: ')+doubt.slice(0,4).map(x=>esc(x.name)).join(L('、',', ')));\n  if(risk.length)why.push(L('再吃一张黄牌就停赛：','One yellow card from a ban: ')+risk.slice(0,5).map(x=>esc(x.name)).join(L('、',', ')));\n  return vdCard(zs(t.sh>=0.18?L(N+' 的进攻最依赖 '+esc(t.name),LF('{0}\\'s attack leans on {1}',[N,esc(t.name)])):L(N+' 的进攻靠多人分担，'+esc(t.name)+' 最多',LF('{0} share the attack around; {1} does most',[N,esc(t.name)]))),why,{kicker:L('关键球员','Key players')})}\nasync function vVerdict(q){\n  navOn('verdict');setHead(L('结论','Verdicts'));\n  const lg=LZ[q.get('lg')]?q.get('lg'):'',hash=location.hash,on=()=>location.hash===hash;\n  const tabs='<div class=\"tabs\">'+[['',L('全部','All')],...LG].map(([k,n])=>'<a class=\"'+(k===lg?'on':'')+'\" href=\"#/v'+(k?'?lg='+k:'')+'\">'+n+'</a>').join('')+'</div>';\n  const load='<div class=\"loading\">'+T('加载中')+'…</div>';\n  app.innerHTML=tabs+'<div id=\"v-ch\">'+(lg?'<div class=\"card\">'+load+'</div>':'<div class=\"card\"><h3>'+L('谁会夺冠','Who will win it')+' <span>'+L('点开看为什么','tap for the reasons')+'</span></h3>'+LG.map(([k])=>'<div id=\"v-'+k.replace(/\\./g,'-')+'\"><div class=\"vdr\"><span class=\"vn\"><small>'+LZ[k]+'</small>'+T('加载中')+'…</span></div></div>').join('')+'</div>')+'</div><div id=\"v-next\"><div class=\"card\">'+load+'</div></div><div id=\"v-past\"><div class=\"card\">'+load+'</div></div>';\n  const sel=tabs&&app.querySelector('.tabs .on');if(sel)sel.scrollIntoView({inline:'center',block:'nearest'});\n  const now=new Date(),day0=new Date(now);day0.setHours(0,0,0,0);\n  const keys=lg?[lg]:LG.map(x=>x[0]),data={};\n  const jobs=keys.map(async k=>{const D=data[k]=await lgData(k);await new Promise(r=>setTimeout(r,0));if(!on())return;\n    const box=lg?$('#v-ch'):$('#v-'+k.replace(/\\./g,'-'));if(!box)return;\n    try{box.innerHTML=!D?(lg?champNo(k):'<div class=\"vdr\"><span class=\"vn\"><small>'+LZ[k]+'</small>'+L('暂时加载不了','Could not load')+'</span></div>'):lg?champCard(k,D)+'<div id=\"v-key\"></div>'+(CUP(k)?'':leagueInsight(D,k)):champRow(k,D)}catch(e){box.innerHTML=lg?champNo(k):''}\n    if(lg&&D){const C=champData(k,D),two=C.rows&&!C.rows[0].done?C.rows.slice(0,2):[],ks=await Promise.all(two.map(x=>keymen(x.id,k)));if(on()&&$('#v-key'))$('#v-key').innerHTML=two.map((x,i)=>keyCard(x.name,k,ks[i])).join('')}});\n  const past=(async()=>{const box=()=>$('#v-past');\n    for(let i=0;i<14;i++){let r=null;try{r=await api('/api/verdicts?from='+encodeURIComponent(addDays(day0,-7).toISOString())+'&to='+encodeURIComponent(addDays(day0,1).toISOString())+(lg?'&league='+lg:''),i?0:60e3)}catch(e){}\n      if(!on()||!box())return;\n      if(!r){box().innerHTML='<div class=\"card\"><h3>'+L('最近比赛','Recent matches')+'</h3><div class=\"empty\">'+L('暂时加载不了','Could not load')+'</div></div>';return}\n      const all=r.matches,show=all.slice(0,lg?30:20);\n      let h='',d='';for(const x of show){const k=dayKey(x.m.kickoff);if(k!==d){h+=(d?'</div>':'')+'<div class=\"card\"><h3>'+(d?'':L('最近比赛','Recent matches')+' · ')+dayTitle(new Date(x.m.kickoff))+(d?'':' <span>'+L('点开看为什么','tap for the reasons')+'</span>')+'</h3>';d=k}h+=vdMatch(x.m,x.v)}\n      box().innerHTML=h?h+'</div>'+(all.length>show.length?'<div class=\"muted\" style=\"padding:0 4px 10px\">'+(lg?L('只显示最近 30 场。','Showing the latest 30.'):L('只显示最近 20 场，点上面的赛事看更多。','Showing the latest 20; pick a competition above for more.'))+'</div>':''):'<div class=\"card\"><h3>'+L('最近比赛','Recent matches')+'</h3><div class=\"empty\">'+L('最近 7 天没有比赛','No matches in the last 7 days')+'</div></div>';\n      // keep asking only while something on screen is still being worked out\n      if(!r.pending||show.every(x=>x.v))return}})();\n  const next=(async()=>{let ms=[];try{ms=(await api('/api/matches?from='+encodeURIComponent(now.toISOString())+'&to='+encodeURIComponent(addDays(day0,11).toISOString())+(lg?'&league='+lg:''),60e3)).matches.filter(m=>m.state==='pre')}catch(e){}\n    await Promise.all(jobs);if(!on()||!$('#v-next'))return;\n    const rows=ms.map(m=>({m,p:vdProb(m,data[m.league])})).filter(x=>x.p).slice(0,lg?12:10),pub=rows.map(x=>x.p);\n    const draw=AV=>{rows.forEach((x,i)=>x.p=vdAdj(x.m,data[x.m.league],pub[i],AV));$('#v-next').innerHTML='<div class=\"card\"><h3>'+L('接下来谁会赢','Who will win next')+' <span>'+L('点开看为什么','tap for the reasons')+'</span></h3>'+(rows.length?rows.map(({m,p})=>'<a class=\"vdn\" href=\"#/m/'+m.id+'\"><div class=\"t\">'+md(m.kickoff)+' '+hm(m.kickoff)+(lg?'':' · '+LZ[m.league])+'</div><div class=\"g\">'+logo(m.home_id)+' '+tnm(m.home_name)+' <span class=\"muted\">vs</span> '+logo(m.away_id)+' '+tnm(m.away_name)+'</div><div class=\"r\"><b>'+zs(pickHead(m,p))+'</b></div>'+probBar(p[0],p[1],p[2],1)+availLine(m,AV)+'</a>').join(''):'<div class=\"empty\">'+L('未来 10 天没有能预测的比赛','No matches to call in the next 10 days')+'</div>')+'</div>'};\n    draw(null);if(rows.length){const AV=await availOf(rows.map(x=>x.m));if(on()&&$('#v-next'))draw(AV)}})();\n  await Promise.all([...jobs,past,next])}\nfunction vdMatch(m,v){\n  let h='<div class=\"vdx\"><a class=\"g\" href=\"#/m/'+m.id+'\">'+logo(m.home_id)+' '+tnm(m.home_name)+' <b>'+m.home_score+'-'+m.away_score+'</b> '+logo(m.away_id)+' '+tnm(m.away_name)+' <span class=\"muted\">'+LZ[m.league]+'</span></a>';\n  if(!v)return h+'<div class=\"muted\">'+L('结论生成中…','Working it out…')+'</div></div>';\n  h+='<div class=\"r\"><b>'+zs(vdResult(m,v.fair,v.win,v.so))+'</b></div>';\n  if(v.best)h+=vdPerson(m,v.best,'🏆',L('全场最佳','Player of the match'),{short:1,good:true});if(v.other)h+=vdPerson(m,v.other,'⭐',zs(bestOf(m,v.other.team)),{short:1,good:true});if(v.worst)h+=vdPerson(m,v.worst,'👎',L('全场最差','Worst on the pitch'),{short:1,good:false});\n  const ex=(v.more||[]).flatMap(p=>p.tags.map(t=>[p,t])).filter(x=>['late','lateeq','hat','brace','supersub','wall','red','og','penmiss','winner'].includes(x[1][0])).sort((a,b)=>b[1][2]-a[1][2]).filter((x,i,l)=>l.findIndex(y=>y[0]===x[0])===i).slice(0,3);\n  if(ex.length)h+='<div class=\"vdp s\"><span class=\"vi\">💬</span><span class=\"vn\">'+ex.map(([p,t])=>tagChip(t)+esc(p.name)).join(' ')+'</span></div>';\n  if(!v.full&&v.best)h+='<div class=\"vdp s\"><span class=\"vi\">⏳</span><span class=\"vn muted\">'+L('初步结果，详细数据到了可能会变','Provisional: may change once the detailed data arrives')+'</span></div>';\n  return h+'</div>'}\n// ---- one-line conclusions for the detailed pages ----\nfunction leagueInsight(r,k){\n  if(!r||!r.teams||!r.teams.length||r.matches<40)return '';\n  const T=r.teams,by=(f)=>T.slice().sort((a,b)=>f(b)-f(a)),why=[],nm=t=>'<a href=\"#/t/'+t.id+'?league='+k+'&tab=verdict\"><b>'+tnm(t.name)+'</b></a>';\n  const best=T.find(t=>t.rank===1)||by(t=>t.ppg)[0],lead=T.slice().sort((a,b)=>b.pts-a.pts||(b.gf-b.ga)-(a.gf-a.ga))[0];\n  const lucky=by(t=>t.diff)[0],un=by(t=>-t.diff)[0];\n  if(lucky.diff>=3)why.push(L('积分虚高：'+nm(lucky)+'，比表现多拿约 '+Math.round(lucky.diff)+' 分，后面可能回落',LF('Flattered by the table: {0}, about {1} points above their play',[nm(lucky),Math.round(lucky.diff)]))+vdLink('#/l/'+k+'/power?t='+lucky.id,L('为什么','why')));\n  if(un.diff<=-3)why.push(L('被低估：'+nm(un)+'，比表现少拿约 '+Math.round(-un.diff)+' 分，后面可能反弹',LF('Better than the table says: {0}, about {1} points below their play',[nm(un),Math.round(-un.diff)]))+vdLink('#/l/'+k+'/power?t='+un.id,L('为什么','why')));\n  const left=T.filter(t=>t.sosLeft!=null&&t.left);if(left.length){const hard=left.slice().sort((a,b)=>b.sosLeft-a.sosLeft);why.push(L('剩余赛程最难：'+nm(hard[0])+'；最轻松：'+nm(hard[hard.length-1]),LF('Hardest run-in: {0}; easiest: {1}',[nm(hard[0]),nm(hard[hard.length-1])])))}\n  const C=champData(k,r);if(C.rows&&!C.rows[0].done){const d=C.rows.filter(x=>x.rel>=0.2).sort((a,b)=>b.rel-a.rel).slice(0,4);if(d.length)why.push(L('最可能降级：','Most likely to go down: ')+d.map(x=>nm(x)+' '+pct0(x.rel)).join(L('、',', ')))}\n  return vdCard(best.id===lead.id?L(tnm(best.name)+' 既是榜首，也是真实力最强',LF('{0} are top of the table and the strongest side',[tnm(best.name)])):L('榜首是 '+tnm(lead.name)+'，但真实力最强的是 '+tnm(best.name),LF('{0} are top, but {1} are the strongest side',[tnm(lead.name),tnm(best.name)])),why,{kicker:L('联赛形势','State of the league')})}\nfunction teamVerdictHTML(r,R,S,k,K,AV){\n  const id=r.id,t=R&&R.teams.find(x=>x.id===id);if(!t||R.matches<40)return '<div class=\"card\"><div class=\"empty\">'+L('联赛比赛还太少，暂时没有结论','Too few league matches for a verdict yet')+'</div></div>';\n  const C=champData(k,R),c=C.rows&&C.rows.find(x=>x.id===id),n=R.teams.length,why=[],go=(tab,x)=>vdLink('#/t/'+id+'?league='+k+'&tab='+tab,x),N=tnm(t.name);\n  const head=!c||c.done?L(N+'：赛季已结束',LF('{0}: season over',[N])):c.p>=0.25?L(N+'：在争冠',LF('{0}: in the title race',[N])):c.top4>=0.5?L(N+'：有望进前四',LF('{0}: on course for the top four',[N])):c.top4>=0.15?L(N+'：还有机会冲前四',LF('{0}: an outside shot at the top four',[N])):c.rel>=0.4?L(N+'：保级形势危险',LF('{0}: in serious relegation trouble',[N])):c.rel>=0.1?L(N+'：要小心保级',LF('{0}: not safe from relegation yet',[N])):L(N+'：中游，比较安全',LF('{0}: mid-table and fairly safe',[N]));\n  if(c&&!c.done)why.push(L('夺冠 '+pct0(c.p)+'，进前四 '+pct0(c.top4)+'，降级 '+pct0(c.rel)+'；预计最终 '+Math.round(c.proj)+' 分',LF('Title {0}, top four {1}, relegation {2}; projected {3} points',[pct0(c.p),pct0(c.top4),pct0(c.rel),Math.round(c.proj)])));\n  why.push(L('实力排第 '+t.rank+'（共 '+n+' 队）：进攻'+vsAvg(t.att)+'，防守'+vsAvg(t.def),LF('Rated #{0} of {1}: attack {2}, defence {3}',[t.rank,n,vsAvg(t.att),vsAvg(t.def)]))+go('power',L('走势','trend')));\n  why.push((t.diff>=3?L('积分偏高：比表现多拿约 '+Math.round(t.diff)+' 分，带有运气',LF('Flattered: about {0} points more than their play deserved',[Math.round(t.diff)])):t.diff<=-3?L('运气偏差：比表现少拿约 '+Math.round(-t.diff)+' 分，有机会反弹',LF('Unlucky: about {0} points fewer than their play deserved',[Math.round(-t.diff)])):L('积分和表现基本相符，没有明显的运气成分','Points match performances: no obvious luck either way'))+vdLink('#/l/'+k+'/power?t='+id,L('为什么','why')));\n  const lm=r.matches.filter(m=>m.league===k&&m.completed&&m.home_score!=null),pt=m=>{const me=m.home_id===id?m.home_score:m.away_score,op=m.home_id===id?m.away_score:m.home_score;return me>op?3:me===op?1:0};\n  if(lm.length>=8){const a=lm.slice(-5).reduce((s,m)=>s+pt(m),0),avg=5*t.pts/t.gp;why.push(a-avg>=3?L('近况在变好：最近 5 场联赛拿 '+a+' 分，平时约 '+avg.toFixed(0)+' 分',LF('Improving: {0} points from the last 5 league games, usually about {1}',[a,avg.toFixed(0)])):a-avg<=-3?L('近况在下滑：最近 5 场联赛拿 '+a+' 分，平时约 '+avg.toFixed(0)+' 分',LF('Slipping: {0} points from the last 5 league games, usually about {1}',[a,avg.toFixed(0)])):L('近况平稳：最近 5 场联赛拿 '+a+' 分，和平时差不多',LF('Steady: {0} points from the last 5 league games, about as usual',[a])))}\n  if(t.sosNext5!=null){const o=R.teams.filter(x=>x.sosNext5!=null).sort((a,b)=>b.sosNext5-a.sosNext5),i=o.findIndex(x=>x.id===id)+1;why.push((i<=o.length/4?L('接下来 5 场联赛很难（难度第 '+i+'）',LF('The next 5 league games are tough (#{0} hardest)',[i])):i>o.length*3/4?L('接下来 5 场联赛比较轻松','The next 5 league games are kind'):L('接下来 5 场联赛难度一般','The next 5 league games are about average'))+go('power',L('赛程','fixtures')))}\n  const s=S&&S.teams.find(x=>x.id===id);if(s&&s.ns){const tg=styleTags(s,styleRanks(S)).slice(0,3);if(tg.length)why.push(L('踢法：','Style: ')+tg.join(L('、',', '))+go('style',L('风格','style')))}\n  let h=vdCard(head,why,{kicker:L('这支球队现在怎么样','How are they doing?')})+keyCard(r.name,k,K);\n  const nx=r.matches.filter(m=>m.league===k&&m.state==='pre'&&Date.parse(m.kickoff)>Date.now())[0],p0=nx&&vdProb(nx,R),p=p0&&vdAdj(nx,R,p0,AV);\n  if(p)h+='<div class=\"card\"><h3>'+L('下一场联赛','Next league game')+'</h3><a class=\"vdn\" href=\"#/m/'+nx.id+'\"><div class=\"t\">'+md(nx.kickoff)+' '+hm(nx.kickoff)+'</div><div class=\"g\">'+logo(nx.home_id)+' '+tnm(nx.home_name)+' <span class=\"muted\">vs</span> '+logo(nx.away_id)+' '+tnm(nx.away_name)+'</div><div class=\"r\"><b>'+zs(pickHead(nx,p))+'</b></div>'+probBar(p[0],p[1],p[2],1)+availLine(nx,AV)+'</a></div>';\n  return h}\nconst plink=(id,n)=>'<a href=\"#/p/'+id+'\"><b>'+esc(n)+'</b></a>';\n// who is behind a trait: the top two players of a theme and their share\nfunction whoLines(K,keys){if(!K||!K.who)return [];const nm={create:L('机会主要由谁创造：','Who creates the chances: '),box:L('谁最常进对方禁区：','Who gets into the box most: '),press:L('谁在前场抢回球最多：','Who wins it back high up most: '),win:L('谁抢断和拦截最多：','Who tackles and intercepts most: ')};\n  return keys.filter(k=>K.who[k]&&K.who[k].length).map(k=>nm[k]+K.who[k].map(x=>plink(x[0],x[1])+L('（全队的 '+Math.round(100*x[2])+'%）',LF(' ({0}% of the team)',[Math.round(100*x[2])]))).join(L('、',', ')))}\nfunction outLine(K){const o=K&&K.av?K.av.filter(isOut):[];return o.length?[L('下一场可能缺：','May miss the next match: ')+o.slice(0,4).map(x=>plink(x.id,x.name)+L('（'+outShort(x)+'）',' ('+outShort(x)+')')).join(L('、',', '))]:[]}\nfunction styleVerdict(S,id,K){const t=S.teams.find(x=>x.id===id);if(!t||!t.ns)return '';const R=styleRanks(S),tg=styleTags(t,R),bad=[L('防守漏大机会','Concedes big chances'),L('远射偏多','Shoots from range')],N=tnm(t.name),good=tg.filter(x=>!bad.includes(x)),weak=tg.filter(x=>bad.includes(x));\n  return vdCard(good.length?L(N+'：'+good.slice(0,3).join('、'),LF('{0}: {1}',[N,good.slice(0,3).join(', ')])):L(N+' 没有特别突出的踢法',LF('{0} have no stand-out style',[N])),[...(weak.length?[L('要注意的弱点：','Weak spots: ')+weak.join(L('、',', '))]:[]),...whoLines(K,['create','press','win']),...outLine(K)])}\nfunction trendVerdict(D,id,K,k){const t=D.teams[id];if(!t||t.r.length<6)return '';const r=t.r,a=r[r.length-1],b=r[r.length-5],N=tnm(t.name),d=a[0]-b[0],n=Object.keys(D.teams).length,parts=[[L('进攻','attack'),a[1]-b[1]],[L('防守','defence'),a[2]-b[2]]].filter(x=>Math.abs(x[1])>=3);\n  const w=d>=0.08?L('最近在变强','getting stronger'):d<=-0.08?L('最近在变弱','getting weaker'):L('最近基本稳定','holding steady');\n  return vdCard(L(N+' 实力排第 '+a[3]+'（共 '+n+' 队），'+w,LF('{0} are rated #{1} of {2}, {3}',[N,a[3],n,w])),[...(parts.length?[L('最近 4 轮的变化：','Over the last 4 rounds: ')+parts.map(x=>x[0]+(x[1]>0?L('变强 ',' up '):L('变弱 ',' down '))+Math.abs(Math.round(x[1]))+'%').join(L('，',', '))]:[]),\n    ...(K&&K.pl&&K.pl.length?[L('进攻最依赖：','The attack leans on: ')+K.pl.slice(0,3).map(x=>plink(x.id,x.name)+' '+Math.round(100*x.sh)+'%').join(L('、',', '))]:[]),...outLine(K)])}\n// which players decided the shot count: the biggest wasters and the biggest single chance\nfunction xgWho(m){const P=(m.xgt&&m.xgt.pts||[]).filter(p=>!(p[3]&16)&&p[4]);if(!P.length)return [];const by={};for(const p of P){const q=by[p[1]+p[4]]??={n:p[4],s:p[1],x:0,g:0,c:0};q.x+=p[2];q.c++;if(p[3]&1)q.g++}\n  const l=Object.values(by),T=s=>tnm(s?m.away_name:m.home_name),w=l.filter(q=>q.x-q.g>=0.4).sort((a,b)=>(b.x-b.g)-(a.x-a.g))[0],c=l.filter(q=>q.g&&q.g-q.x>=0.4).sort((a,b)=>(b.g-b.x)-(a.g-a.x))[0],miss=P.filter(p=>!(p[3]&1)).sort((a,b)=>b[2]-a[2])[0],o=[];\n  if(c)o.push(L('把握机会最好：'+esc(c.n)+'（'+T(c.s)+'），机会值 '+c.x.toFixed(1)+' 球，进了 '+c.g+' 个',LF('Best finisher: {0} ({1}), {3} goals from chances worth {2}',[esc(c.n),T(c.s),c.x.toFixed(1),c.g])));\n  if(w)o.push(L('浪费最多：'+esc(w.n)+'（'+T(w.s)+'），'+w.c+' 次射门机会值 '+w.x.toFixed(1)+' 球，进了 '+w.g+' 个',LF('Most wasteful: {0} ({1}), {2} shots worth {3} goals, scored {4}',[esc(w.n),T(w.s),w.c,w.x.toFixed(1),w.g])));\n  if(miss&&miss[2]>=0.25)o.push(L('错过的最好机会：'+esc(miss[4])+' 第 '+miss[0]+' 分钟，进球概率约 '+Math.round(100*miss[2])+'%',LF('Best chance missed: {0}, minute {1}, about a {2}% chance',[esc(miss[4]),miss[0],Math.round(100*miss[2])])));return o}\n// the player page in one sentence, then what the side would lose and whether he can play next\n// plain words for the measures\nconst plainK=x=>({xg:L('跑出得分机会','Getting into scoring positions'),xa:L('给队友送出好机会','Setting up good chances'),kp:L('创造射门机会','Creating shots')})[x.k]||L(x.zh,E(x.en));\nfunction playerVerdict(r,K,lg){const V={hot:L('最近状态火热','in great form lately'),normal:L('状态正常','form is normal'),dip:L('最近状态不好，但像是暂时的','out of form, probably for a short spell'),decline:L('可能在走下坡','possibly in decline'),insufficient:L('出场太少，看不准状态','too few games to judge his form')},G={FWD:L('前锋','forwards'),MID:L('中场','midfielders'),DEF:L('后卫','defenders'),GK:L('门将','goalkeepers')},why=[];\n  const P=r.pctl&&r.pctl.rows?r.pctl.rows.filter(x=>x.k!=='tch'&&x.p!=null).sort((a,b)=>b.p-a.p):[],nm=plainK,top=P[0],bot=P[P.length-1],n=esc(r.name);\n  const head=top&&top.p>=60?L(n+'：'+nm(top)+'超过 '+top.p+'% 的'+G[r.grp]+'，'+V[r.verdict],LF('{0}: better than {2}% of {3} for {1}, {4}',[n,nm(top).toLowerCase(),top.p,G[r.grp],V[r.verdict]])):L(n+'：'+V[r.verdict],LF('{0}: {1}',[n,V[r.verdict]]));\n  const good=P.filter(x=>x.p>=80).slice(0,3),weak=P.filter(x=>x.p<=25).reverse().slice(0,2);\n  if(good.length)why.push(L('强项：','Strong at: ')+good.map(nm).join(L('、',', ')));if(weak.length)why.push(L('弱项：','Weak at: ')+weak.map(nm).join(L('、',', ')));\n  const N=tnm(r.tname||''),k=K&&K.pl?K.pl.findIndex(x=>x.id===String(r.id)):-1,a=K&&K.av?K.av.find(x=>x.id===String(r.id)):null;\n  if(k>=0){const x=K.pl[k];why.push(L('对'+N+'有多重要：参与全队 '+Math.round(100*x.sh)+'% 的机会，排第 '+(k+1)+(x.q<=-0.02?'；他不首发，进攻约减弱 '+Math.max(1,Math.round(-42*x.q))+'%':'；他不首发，影响不大'),LF('How much {0} need him: in on {1}% of the chances, #{2} in the team; {3}',[N,Math.round(100*x.sh),k+1,x.q<=-0.02?LF('without him the attack is about {0}% weaker',[Math.max(1,Math.round(-42*x.q))]):L('','little change without him')])))}\n  if(K&&K.av)why.push(a?L('下一场'+LZ[lg]+'：',LF('Next {0} match: ',[LZ[lg]]))+whyOut(a,lg):K.inj?L('下一场'+LZ[lg]+'：没有伤病、停赛，也没有黄牌停赛风险',LF('Next {0} match: no injury, ban or yellow-card risk',[LZ[lg]])):L('下一场'+LZ[lg]+'：没有停赛，也没有黄牌停赛风险（伤病未知）',LF('Next {0} match: no ban and no yellow-card risk (injuries unknown)',[LZ[lg]])));\n  return vdCard(head,why)}\n// two players side by side: same position → compare percentiles, otherwise only goals and assists\nfunction cmpVerdict(A,B,ra,rb){const na=esc(A.name),nb=esc(B.name),why=[];let head;\n  const pa=ra&&ra.pctl&&ra.pctl.rows,pb=rb&&rb.pctl&&rb.pctl.rows;\n  if(pa&&pb&&ra.grp===rb.grp){let a=[],b=[];for(const x of pa){const y=pb.find(z=>z.k===x.k);if(!y||x.k==='tch'||x.p==null||y.p==null)continue;if(x.p-y.p>=8)a.push(x);else if(y.p-x.p>=8)b.push(y)}\n    const w=a.length>b.length?[na,a,nb,b]:[nb,b,na,a],nm=l=>l.map(plainK).join(L('、',', '));\n    head=a.length===b.length?L('两人各有所长，总体持平','Different strengths, level overall'):!w[3].length?L(w[0]+' 更全面：有 '+w[1].length+' 项明显领先，没有一项明显落后',LF('{0} is the better all-round: clearly ahead in {1} areas, behind in none',[w[0],w[1].length])):L(w[0]+' 更全面：'+w[1].length+' 项领先，'+w[2]+' 领先 '+w[3].length+' 项',LF('{0} is the better all-round: ahead in {1} areas, {2} in {3}',[w[0],w[1].length,w[2],w[3].length]));\n    if(a.length)why.push(na+L(' 更强：',' is better at: ')+nm(a));if(b.length)why.push(nb+L(' 更强：',' is better at: ')+nm(b));why.push(L('按本赛季在同位置球员里的排名比，差距不到 8 个百分位的不算领先','Compared by this season\\'s ranking among players in the same position; gaps under 8 percentiles do not count'))}\n  else{const d=A.ga90-B.ga90;head=Math.abs(d)<0.1?L('进球加助攻的效率差不多','Similar output of goals plus assists'):L('进攻产出 '+(d>0?na:nb)+' 更高',LF('{0} produces more going forward',[d>0?na:nb]));if(ra&&rb&&ra.grp!==rb.grp)why.push(L('两人位置不同，只能比进球和助攻，不代表谁更好','They play different positions, so only goals and assists are compared; it does not say who is better'))}\n  if(A.mins>=270&&B.mins>=270)why.push(L('每 90 分钟进球加助攻：'+na+' '+A.ga90.toFixed(2)+'，'+nb+' '+B.ga90.toFixed(2),LF('Goals plus assists per 90: {0} {1}, {2} {3}',[na,A.ga90.toFixed(2),nb,B.ga90.toFixed(2)])));else why.push(L('这个时间段有人出场不到 270 分钟，每 90 分钟的数字不太可靠','Someone played under 270 minutes in this period, so per-90 figures are shaky'));\n  return vdCard(head,why)}\n// the ranking pages: who leads, who creates, who finishes well or badly\nfunction statsLead(g,xa,up,down){const a=g&&g[0],b=g&&g[1];if(!a||!a.goals)return '';const T=x=>plink(x.id,x.name)+L('（'+tnm(x.tname||'')+'）',' ('+tnm(x.tname||'')+')'),tie=b&&b.goals===a.goals,why=[];\n  if(b&&!tie)why.push(L('第二名 '+T(b)+' '+b.goals+' 球，差 '+(a.goals-b.goals)+' 球',LF('Second: {0} with {1}, {2} behind',[T(b),b.goals,a.goals-b.goals])));\n  const c=xa&&xa[0];if(c&&c.xa>=1)why.push(L('最会给队友创造机会：'+T(c)+'，'+c.assists+' 次助攻',LF('Best at setting up team-mates: {0}, {1} assists',[T(c),c.assists])));\n  const u=up&&up[0],w=down&&down[0],df=x=>(x.gx||0)-(x.xg||0);if(u&&df(u)>=1.5)why.push(L('把握机会最好：'+T(u)+'，比机会应得的多进约 '+df(u).toFixed(0)+' 球',LF('Best finisher: {0}, about {1} goals more than the chances were worth',[T(u),df(u).toFixed(0)])));\n  if(w&&df(w)<=-1.5)why.push(L('浪费机会最多：'+T(w)+'，比机会应得的少进约 '+(-df(w)).toFixed(0)+' 球',LF('Most wasteful: {0}, about {1} goals fewer than the chances were worth',[T(w),(-df(w)).toFixed(0)])));\n  return vdCard(tie?L(esc(a.name)+' 和 '+esc(b.name)+' 并列射手榜第一（'+a.goals+' 球）',LF('{0} and {1} share the lead with {2} goals',[esc(a.name),esc(b.name),a.goals])):L(esc(a.name)+' 领跑射手榜（'+a.goals+' 球）',LF('{0} leads the scorers with {1} goals',[esc(a.name),a.goals])),why)}\nfunction tacVerdict(D,K){\n  const G=D.games,V=[],W={ppda:[L('逼抢不算积极','They do not press much'),L('逼抢很凶','They press hard')],pwa:[L('经常在前场把球抢回来','They often win the ball high up'),L('很少在前场抢回球','They rarely win the ball high up')],poss:[L('控球多','They keep the ball'),L('控球少','They see little of the ball')],tib:[L('经常打进对方禁区','They get into the box a lot'),L('很难打进对方禁区','They struggle to reach the box')],xg:[L('创造的机会多','They create a lot'),L('创造的机会少','They create little')],xga:[L('防守容易给对手机会','They give up chances'),L('防守稳，给对手的机会少','They give little away')]};\n  for(const k of Object.keys(W)){const m=tacMean(G.map(g=>g[k])),a=D.avg&&D.avg[k];if(!m||!a||m.n<4)continue;const d=(m.m-a)/a;if(Math.abs(d)>=0.1)V.push([Math.abs(d),W[k][d>0?0:1],L('（场均 '+tfmt(k,+m.m.toFixed(2))+'，联赛平均 '+tfmt(k,+(+a).toFixed(2))+'）',LF(' ({0} a game, league average {1})',[tfmt(k,+m.m.toFixed(2)),tfmt(k,+(+a).toFixed(2))]))])}\n  if(G.filter(g=>g.tib!=null||g.poss!=null).length<4)return '';\n  V.sort((a,b)=>b[0]-a[0]);const why=V.slice(0,4).map(x=>x[1]+x[2]).concat(whoLines(K,['box','press']));\n  if(G.length>=9){const sid=G[G.length-5].id;for(const [k,nm] of TAC_M){const s=tacSplit(G,k,sid);if(s&&s.sig){why.push(L('最近 5 场有变化：'+nm+' 从 '+tfmt(k,+s.A.m.toFixed(2))+' 变成 '+tfmt(k,+s.B.m.toFixed(2)),LF('Changed in the last 5: {0} went from {1} to {2}',[nm,tfmt(k,+s.A.m.toFixed(2)),tfmt(k,+s.B.m.toFixed(2))])));break}}}\n  return vdCard(V.length?V.slice(0,2).map(x=>x[1]).join(L('，','; ')):L('各方面都接近联赛平均，没有特别突出的打法','Close to the league average across the board'),why)}\nfunction statsVerdict(m,A,B,v){const g=D=>D&&D.games&&D.games.find(x=>x.id===m.id),a=g(A),b=g(B);if(!a||!b||a.poss==null||a.tib==null||b.tib==null)return '';\n  const H=tnm(m.home_name),W=tnm(m.away_name),pd=a.poss-b.poss,td=a.tib-b.tib,big=Math.max(a.tib,b.tib)>=1.3*Math.max(1,Math.min(a.tib,b.tib)),P=pd>0?H:W,Q=td>0?H:W;\n  const X=a.xg!=null&&b.xg!=null&&Math.abs(a.xg-b.xg)>=0.3?(a.xg>b.xg?H:W):null;\n  const nums=L('控球率 '+Math.round(a.poss)+'% 比 '+Math.round(b.poss)+'%，对方禁区内触球 '+a.tib+' 次比 '+b.tib+' 次',LF('Possession {0}% to {1}%, touches in the opposition box {2} to {3}',[Math.round(a.poss),Math.round(b.poss),a.tib,b.tib]));\n  return vdCard(big&&X&&X!==Q?L(Q+' 压着打，但 '+X+' 的机会质量更好',LF('{0} did more of the attacking, but {1} had the better chances',[Q,X])):!big?L('双方威胁差不多','Both sides were about equally dangerous'):Math.abs(pd)>=8&&P!==Q?L(P+' 球拿得多，但 '+Q+' 更有威胁',LF('{0} had more of the ball, but {1} were more dangerous',[P,Q])):L(Q+' 更有威胁，场面占优',LF('{0} were on top',[Q])),[nums,...(X?[L('机会值（xG）'+a.xg.toFixed(1)+' 比 '+b.xg.toFixed(1),LF('Chance quality (xG) {0} to {1}',[a.xg.toFixed(1),b.xg.toFixed(1)]))]:[]),...(v&&v.best?[L('谁踢得最好：','Best player: ')+plink(v.best.pid,v.best.name)+(v.worst?L('；谁最差：','; worst: ')+plink(v.worst.pid,v.worst.name):'')+vdLink('#/m/'+m.id,L('为什么','why'))]:[])])}\nfunction roleVerdictLine(m,R){if(!R||!R.ready)return '';\n  const pr=['wasteful','pulled','notfound','teamstarved','quiet','clinical','chances'],l=[];\n  for(const k of pr)for(const p of R.players)if(p.v.includes(k)&&!l.some(x=>x[0]===p))l.push([p,k]);\n  if(R.players.every(p=>p.v.includes('few')))return '';\n  if(!l.length)return vdCard(L('没有人的踢法明显反常','Nobody played noticeably out of character'),[]);\n  return vdCard(L(l.length+' 名球员和平时不一样',LF('{0} players were unlike their usual selves',[l.length])),l.slice(0,4).map(([p,k])=>'<a href=\"#/m/'+m.id+'?tab=role&p='+p.pid+'\"><b>'+esc(p.name)+'</b></a>'+L('：',': ')+rchip(k)))}\nfunction recordVerdict(A){if(!A.n)return '';const h=A.hit/A.n;\n  return vdCard(L('每 10 场大约猜中 '+(10*h).toFixed(0)+' 场',LF('Right about {0} times in 10',[(10*h).toFixed(0)])),[L('胜平负三选一，瞎猜只能中 3 场多','A blind guess at win, draw or loss gets just over 3'),...(A.no?[L('同一批比赛，博彩公司猜中 '+(100*A.ohit/A.no).toFixed(0)+'%，我们 '+(100*A.mhitO/A.no).toFixed(0)+'%',LF('On the same games the bookmakers got {0}%, we got {1}%',[(100*A.ohit/A.no).toFixed(0),(100*A.mhitO/A.no).toFixed(0)]))]:[]),L('所以把概率当成参考：60% 的意思是 10 场里大约会错 4 场','So read the odds as odds: 60% still means wrong about 4 times in 10')],{kicker:L('这些预测能信多少','How far to trust it')})}\n// ---------- router ----------\nfunction route(){\n  const raw=location.hash.slice(1)||'/';const[path,qs]=raw.split('?');const q=new URLSearchParams(qs||'');const p=path.split('/').filter(Boolean);\n  window.scrollTo(0,0);\n  if(!p.length)return vHome();\n  if(p[0]==='d')return vHome(p[1]);\n  if(p[0]==='comps')return vComps();\n  if(p[0]==='l'&&LZ[p[1]])return vLeague(p[1],p[2]||'table',q);\n  if(p[0]==='m')return vMatch(p[1],q);\n  if(p[0]==='t')return vTeam(p[1],q);\n  if(p[0]==='p')return vPlayer(p[1],q);\n  if(p[0]==='stats')return vStats(q);\n  if(p[0]==='cmp')return vCompare(q);\n  if(p[0]==='record')return vRecord(q);\n  if(p[0]==='v')return vVerdict(q);\n  vHome();\n}\n// owner's browser fills the detailed stats the server can't fetch (ESPN refuses Cloudflare); needs localStorage 'fillk'\nwindow.__fill={run:false,px:0,xg:0,err:0,last:null};\nasync function fillRun(max){\n  const k=localStorage.getItem('fillk');if(!k||__fill.run)return __fill;__fill.run=true;__fill.stop=false;\n  const H={'x-fill-key':k};\n  const pool=async(items,fn,c)=>{const out=new Array(items.length);let i=0;await Promise.all(Array.from({length:Math.min(c,items.length)},async()=>{while(i<items.length){const j=i++;try{out[j]=await fn(items[j])}catch(e){out[j]=null}}}));return out};\n  const pick=(j,keys)=>{const o={};for(const c of (j.splits&&j.splits.categories)||[])for(const x of c.stats||[])if(keys.includes(x.name)&&x.value!=null)o[x.name]=x.value;return o};\n  const get=async u=>{for(let t=0;t<2;t++){const r=await fetch(u);if(r.ok)return r.json();if(r.status===404)return null;await new Promise(z=>setTimeout(z,800))}throw new Error('core '+u)};\n  try{let done=0;\n    while(done<max&&!__fill.stop){\n      const td=await fetch('/api/fill/todo?n=6',{headers:H}).then(r=>r.json());\n      if(!td.px||(!td.px.length&&!td.xg.length))break;\n      const body={px:[],xg:[]};\n      for(const m of td.px){const st={};const base=td.core+m.league+'/events/'+m.id+'/competitions/'+m.id+'/competitors/';\n        const rs=await pool(m.list,([t,p])=>get(base+t+'/roster/'+p+'/statistics/0'),6);\n        m.list.forEach(([t,p],i)=>{if(rs[i])st[t+'|'+p]=pick(rs[i],td.pxKeys)});body.px.push({id:m.id,stats:st})}\n      const xs=await pool(td.xg,async m=>{const b=td.core+m.league+'/events/'+m.id+'/competitions/'+m.id+'/competitors/';const[h,a]=await Promise.all([get(b+m.h+'/statistics/0'),get(b+m.a+'/statistics/0')]);return h&&a?{id:m.id,h:pick(h,td.xgKeys),a:pick(a,td.xgKeys)}:{id:m.id}},4);\n      body.xg=xs.map((x,i)=>x||{id:td.xg[i].id});\n      const r=await fetch('/api/fill',{method:'POST',headers:Object.assign({'content-type':'application/json'},H),body:JSON.stringify(body)}).then(r=>r.json());\n      __fill.last=r;__fill.px+=td.px.length;__fill.xg+=td.xg.length;done+=td.px.length+td.xg.length;\n      if(r.error){__fill.err++;__fill.msg=r.error;break}\n    }\n  }catch(e){__fill.err++;__fill.msg=String(e)}\n  __fill.run=false;return __fill}\nif(localStorage.getItem('fillk'))setTimeout(()=>fillRun(60),4000);\naddEventListener('hashchange',route);route();\n</script>\n</body>\n</html>\n";
