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

