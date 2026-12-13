// 纯净球讯 自动补数据（由 GitHub Actions 运行）
// ESPN 的 core 接口拒绝 Cloudflare 的服务器，但允许 GitHub 的服务器，所以由这里取数据再交给你的 Worker。
// 做的事和网页里的 fillRun() 完全一样：
//   GET  /api/fill/todo  拿待补的比赛 -> 去 ESPN core 取球员统计和 xG -> POST /api/fill 提交
// 密钥从环境变量 FILL_KEY 读取（GitHub 仓库的 Secret），代码里没有密钥。
const SITE = (process.env.SITE || '').replace(/\/$/, '');  // 你的网站地址，例如 https://xxx.workers.dev
if (!/^https:\/\//.test(SITE)) { console.error('缺少 SITE（你的网站地址）'); process.exit(1); }
const KEY = process.env.FILL_KEY;
const MAX = +process.env.MAX || 200;          // 每次最多补多少场
const DEADLINE = Date.now() + 8 * 60 * 1000;  // 最多跑 8 分钟，省 Actions 分钟数
if (!KEY) { console.error('缺少 FILL_KEY'); process.exit(1); }

const H = { 'x-fill-key': KEY };
const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', accept: 'application/json' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let coreCalls = 0, core403 = 0;

const pool = async (items, fn, c) => {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(c, items.length) }, async () => {
    while (i < items.length) { const j = i++; try { out[j] = await fn(items[j]); } catch (e) { out[j] = null; } }
  }));
  return out;
};
const pick = (j, keys) => {
  const o = {};
  for (const c of (j.splits && j.splits.categories) || []) for (const x of c.stats || []) if (keys.includes(x.name) && x.value != null) o[x.name] = x.value;
  return o;
};
const get = async u => {
  for (let t = 0; t < 2; t++) {
    coreCalls++;
    const r = await fetch(u, { headers: UA });
    if (r.ok) return r.json();
    if (r.status === 404) return null;
    if (r.status === 403) core403++;
    await sleep(800);
  }
  throw new Error('core ' + u);
};
const site = async (path, opt = {}) => {
  const r = await fetch(SITE + path, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
  if (!r.ok || j.error) throw new Error(path + ' -> ' + r.status + ' ' + (j.error || ''));
  return j;
};

// 先探测一次 ESPN core，确认这台机器没被拦
{
  const r = await fetch('https://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1', { headers: UA });
  console.log('ESPN core 探测：HTTP ' + r.status);
  if (r.status === 403) { console.error('ESPN core 对这台机器返回 403，这个中转不可用。'); process.exit(2); }
}

let done = 0, rounds = 0;
const sum = { pxOk: 0, xgOk: 0, xgFail: 0 };
while (done < MAX && Date.now() < DEADLINE) {
  const td = await site('/api/fill/todo?n=6');
  if (!td.px || (!td.px.length && !td.xg.length)) break;
  rounds++;
  const body = { px: [], xg: [] };
  for (const m of td.px) {
    const st = {};
    const base = td.core + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/';
    const rs = await pool(m.list, ([t, p]) => get(base + t + '/roster/' + p + '/statistics/0'), 6);
    m.list.forEach(([t, p], i) => { if (rs[i]) st[t + '|' + p] = pick(rs[i], td.pxKeys); });
    body.px.push({ id: m.id, stats: st });
  }
  const xs = await pool(td.xg, async m => {
    const b = td.core + m.league + '/events/' + m.id + '/competitions/' + m.id + '/competitors/';
    const [h, a] = await Promise.all([get(b + m.h + '/statistics/0'), get(b + m.a + '/statistics/0')]);
    return h && a ? { id: m.id, h: pick(h, td.xgKeys), a: pick(a, td.xgKeys) } : { id: m.id };
  }, 4);
  body.xg = xs.map((x, i) => x || { id: td.xg[i].id });
  // ESPN 整轮都拒绝（403）时不要提交，否则服务端会把这些比赛记为失败
  if (coreCalls > 0 && core403 === coreCalls) {
    console.error('ESPN core 对这台机器返回 403，这个中转不可用。');
    process.exit(2);
  }
  const r = await site('/api/fill', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const x of r.px || []) if (x[1] === 1) sum.pxOk++;
  for (const x of r.xg || []) { if (x[1] === 'ok') sum.xgOk++; else if (x[1] === 'fail') sum.xgFail++; }
  done += td.px.length + td.xg.length;
  console.log(`第 ${rounds} 轮：球员 ${td.px.length} 场，xG ${td.xg.length} 场 ->`, JSON.stringify(r));
}
console.log(`完成：${rounds} 轮，处理 ${done} 场；球员数据写入 ${sum.pxOk} 场，xG 写入 ${sum.xgOk} 场，xG 失败 ${sum.xgFail} 场；ESPN 请求 ${coreCalls} 次，其中 403 共 ${core403} 次。`);
