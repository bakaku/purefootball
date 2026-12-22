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

