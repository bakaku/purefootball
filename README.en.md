# Pure Football 纯净球讯

**English** · [中文](README.md) · [Español](README.es.md)

An **ad-free** football stats web app for your phone: previews and predictions before the match, data and analysis after it. Covers the Premier League, LaLiga, Bundesliga, Serie A and Ligue 1, plus the Champions League, Europa League and Conference League. Chinese, English and Spanish interface.

The whole app is one Cloudflare Worker and one D1 database. It runs on the free tier, with no server to manage.

[Feature tour (with screenshots)](docs/FEATURES.en.md) · [Deployment guide](docs/DEPLOY.en.md)

![Pure Football screenshots](docs/images/en/hero.jpg)

## Features

See the **[feature tour](docs/FEATURES.en.md)** for a screenshot and explanation of each one.

**Verdicts**
- Plain-language conclusions with the data behind them: best and worst players of each match, who an attack depends on, who is banned or missing, title predictions for leagues and UEFA cups, and who should win next

**Matches**
- Fixtures, results, league tables and UEFA knockout brackets
- Match pages: goals and cards timeline, line-ups, team stats, xG timeline and shot map
- Previews: recent form, head-to-head, and the model's win / draw / loss probabilities
- Player match ratings (0–10) and player of the match
- Role analysis: was a player's involvement in this match different from usual? Did he get no chances, or miss the ones he had?
- Tactical match-up: each team's pressing, possession, box entries and xG in this match against its season average
- Pre- and post-match news (ESPN headlines and summaries)

**Teams**
- Strength ratings (Poisson model on goals and xG, backtested round by round)
- "Why don't the points match the rating?": the gap broken down into chance quality, finishing, goalkeeping, one-goal games, late goals, red cards and penalties
- Strength trend, remaining schedule difficulty, team style profile, season tactics with before/after comparison (e.g. around a manager change)
- UEFA league-phase qualification odds

**Players**
- Leaderboards for goals, assists, xG, xA and more, including per-90 sorting
- Rating card, percentile radar against players in the same position, similar players, head-to-head comparison

**Other**
- Prediction record: the model's pre-match predictions against bookmaker closing odds (hit rate and Brier score)
- Follow teams and subscribe to their fixtures in your phone's calendar

## How it's built

| Path | Contents |
|---|---|
| `src/01_config.js` … `src/13_router.js` | Back end, one file per area: data import, scheduled jobs, API endpoints, ratings and models |
| `src/app.html` | The whole front end (single-page app: HTML + CSS + JS) |
| `build.mjs` | Joins `src/` into a single file, `dist/worker.js` (no dependencies: `node build.mjs`) |
| `dist/worker.js` | The built Worker. Paste this file when you deploy |
| `fill/fill.mjs` + `.github/workflows/fill.yml` | Optional: fetches detailed player stats and xG with GitHub Actions |

- Data comes from ESPN's public (unofficial) API. The Worker runs every minute, imports fixtures, scores and match details, and stores them in D1.
- ESPN's API for detailed player stats refuses requests from Cloudflare's servers, so a GitHub Actions job fetches that data and hands it to the Worker (step 4 of the deployment guide).
- All models and ratings are computed inside the Worker and cached in D1.

## Deploy

See **[docs/DEPLOY.en.md](docs/DEPLOY.en.md)**. Everything is done in the browser; no coding needed.

## Support this project

If you find it useful, you can buy me a coffee:

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20me-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/bakaku) [![Afdian](https://img.shields.io/badge/Afdian-WeChat%20%2F%20Alipay-946CE6)](https://afdian.com/a/bakaku)

A ⭐ on the repository helps too.

## Disclaimer

- This project is **not affiliated** with ESPN or any league or club. Data comes from ESPN's unofficial public API, which may change or stop at any time; accuracy and availability are not guaranteed.
- For **learning and personal use only**. If you deploy your own copy, it is your responsibility to make sure your use of the data complies with ESPN's terms and your local law.
- Probabilities and ratings are statistical estimates, not betting advice.
- Club crests and names in the screenshots belong to their clubs.

## License

[MIT](LICENSE)
