# 纯净球讯 Pure Football

一个**没有广告**的足球数据手机网页：赛前看对位和预测，赛后看数据和复盘。覆盖英超、西甲、德甲、意甲、法甲，以及欧冠、欧联、欧协联。中英双语。

整个应用只是一个 Cloudflare Worker 加一个 D1 数据库，免费额度就够用，不需要服务器。

[English](#english) · [功能介绍（带截图）](docs/FEATURES.md) · [部署说明](docs/DEPLOY.md)

![纯净球讯截图](docs/images/hero.jpg)

## 功能

每个功能的截图和说明见 **[功能介绍](docs/FEATURES.md)**。

**比赛**
- 赛程、比分、积分榜、欧战淘汰赛对阵图
- 比赛详情：进球和红黄牌事件、首发阵容、技术统计、xG 走势
- 赛前：两队近况、交手记录、模型给出的胜平负概率
- 球员单场评分（0–10 分）和全场最佳
- 定位评估：球员这场的跑位和拿球跟他平时比有没有变化，是没机会还是没把握住
- 战术对位：两队这场的逼抢、控球、进攻禁区等数据和各自赛季平均对比
- 赛前赛后报道（ESPN 新闻标题和摘要）

**球队**
- 实力评分（基于进球和 xG 的泊松模型，按赛季逐轮回测）
- 「积分和实力为什么对不上」：把机会质量、终结能力、门将、一球小胜、读秒进球、红牌、点球等拆开解释
- 实力走势、剩余赛程难度、球队风格、战术走势（可以按某一场前后对比，比如换帅前后）
- 欧战联赛阶段出线模拟

**球员**
- 进球、助攻、xG、xA 等数据榜，支持每 90 分钟排序
- 球员评分卡、同位置百分位雷达图、相似球员、两名球员对比

**其他**
- 预测战绩：模型的赛前预测和博彩公司收盘赔率比准确率（Brier 分数）
- 关注球队，并生成日历订阅链接（手机日历里自动出现比赛）

## 技术结构

| 路径 | 内容 |
|---|---|
| `src/01_config.js` … `src/13_router.js` | 后端，按功能分文件：数据导入、定时任务、各个 API、评分和模型 |
| `src/app.html` | 整个前端（单页应用，HTML + CSS + JS） |
| `build.mjs` | 把 `src/` 拼成一个文件 `dist/worker.js`（无依赖，`node build.mjs`） |
| `dist/worker.js` | 构建好的 Worker，部署时直接粘贴这个文件 |
| `fill/fill.mjs` + `.github/workflows/fill.yml` | 可选：用 GitHub Actions 补球员详细数据和 xG |

- 数据来源：ESPN 的公开接口（非官方）。Worker 每分钟运行一次，导入赛程、比分和比赛详情，存进 D1。
- ESPN 提供球员详细数据的接口拒绝 Cloudflare 服务器访问，所以这部分由 GitHub Actions 取回后交给 Worker（见部署说明第 4 步）。
- 所有模型和评分都在 Worker 里计算，结果缓存在 D1。

## 部署

见 **[docs/DEPLOY.md](docs/DEPLOY.md)**，全程网页操作，不需要写代码。

## 支持这个项目

如果这个项目对你有用，欢迎请我喝杯咖啡，支持我继续维护：

[![爱发电](https://img.shields.io/badge/%E7%88%B1%E5%8F%91%E7%94%B5-%E5%BE%AE%E4%BF%A1%20%2F%20%E6%94%AF%E4%BB%98%E5%AE%9D-946CE6)](https://afdian.com/a/bakaku) [![Ko-fi](https://img.shields.io/badge/Ko--fi-%E4%BF%A1%E7%94%A8%E5%8D%A1%20%2F%20PayPal-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/bakaku)

给仓库点个 ⭐ 也是很大的鼓励。

## 免责声明

- 本项目与 ESPN 以及任何联赛、俱乐部**没有任何关系**。数据来自 ESPN 的非官方公开接口，接口随时可能变化或停止服务，数据的准确性和可用性没有保证。
- 本项目**仅供学习和个人使用**。如果你部署自己的副本，请自行确认使用这些数据符合 ESPN 的服务条款和当地法律，责任由部署者自行承担。
- 模型给出的概率和评分只是统计估计，不构成任何投注建议。
- 截图中的球队队徽和名称归各俱乐部所有。

## 许可证

[MIT](LICENSE)

---

## English

**Pure Football** is an ad-free, mobile-first football stats web app covering the Premier League, LaLiga, Bundesliga, Serie A, Ligue 1, and the Champions League, Europa League and Conference League. Chinese and English UI.

It runs entirely on one Cloudflare Worker plus a D1 database, within the free tier.

**Features:** fixtures, results, tables and knockout brackets; match pages with events, line-ups, team stats, xG timeline, player match ratings, player role analysis, tactical match-up and pre/post-match news; team strength ratings (Poisson model on goals + xG, walk-forward backtested) with a breakdown of why points differ from the rating, strength trend, remaining schedule difficulty, team style and season tactics with before/after comparison; UEFA league-phase qualification odds; player leaderboards (per-90), rating cards, percentile radars, similar players and comparison; a prediction record against bookmaker closing odds; followed teams with a calendar (.ics) subscription.

**Screenshots:** see [docs/FEATURES.md](docs/FEATURES.md) (in Chinese, with an English UI example at the end).

**Deploy:** create a D1 database, create a Worker, paste `dist/worker.js`, bind the database as `DB`, add a cron trigger `* * * * *`. Optional: detailed player stats and xG are fetched by a GitHub Actions job (`fill/`) because ESPN's core API blocks Cloudflare. Full steps (in Chinese): [docs/DEPLOY.md](docs/DEPLOY.md). Configuration: secret `FILL_KEY`, optional secret `GH_DISPATCH_TOKEN` and variable `GH_FILL_REPO`.

**Develop:** edit files in `src/`, run `node build.mjs` (Node 18+, no dependencies) to produce `dist/worker.js`.

**Disclaimer:** not affiliated with ESPN or any league or club. Data comes from ESPN's unofficial public API, which may change or stop at any time. For learning and personal use only; if you deploy a copy, you are responsible for complying with ESPN's terms and local law. Probabilities and ratings are statistical estimates, not betting advice.

Support: [Ko-fi](https://ko-fi.com/bakaku) · [Afdian 爱发电](https://afdian.com/a/bakaku)

License: [MIT](LICENSE)
