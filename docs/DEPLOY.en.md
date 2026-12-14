# Deployment guide

**English** · [中文](DEPLOY.md) · [Español](DEPLOY.es.md)

No coding needed: everything is done in a web browser and takes about 15 minutes, all on free tiers.

You need a [Cloudflare](https://dash.cloudflare.com/sign-up) account (free). For detailed player stats and xG you also need a GitHub account (step 4).

> Cloudflare sometimes renames dashboard menus. If you can't find one, use the search box at the top of the dashboard.

## Step 1: Create the database

1. In the Cloudflare dashboard, open **Storage & Databases → D1 SQL Database**.
2. Click **Create database**, name it `purefootball` (any name works) and create it.

You don't need to create any tables. The Worker creates them the first time it runs.

## Step 2: Create the Worker and paste the code

1. Open **Workers & Pages**, click **Create → Worker**, pick the Hello World template, give it a name (it becomes part of the URL, e.g. `purefootball`) and deploy.
2. Click **Edit code**. Delete the sample code and paste the entire contents of [`dist/worker.js`](../dist/worker.js) from this repository (open the file on GitHub and use the copy button in the top-right corner). Click **Deploy**.

## Step 3: Connect the database and turn on the schedule

Go back to the Worker's page and open **Settings**:

1. **Bindings → Add → D1 database**: the variable name must be `DB`; choose the database from step 1.
2. **Triggers → Cron Triggers → Add**: enter `* * * * *` (every minute).

That's it. Open the Worker's URL (`https://<name>.<your-subdomain>.workers.dev`); fixtures and scores appear within a few minutes.

**Data fills in gradually.** Match details for the current season take a few hours. Past seasons are imported slowly, a little every minute, to stay within the D1 free tier (100,000 rows written per day), so they take a few days. Check progress at `/api/status`.

## Step 4 (optional): Detailed player stats and xG

Without this step the site still works, but detailed data such as xG, passes and tackles stays empty, and the features that rely on it (xG leaderboards, player radars, role analysis, tactics, …) show "No data".

**Why the extra step:** this data comes from another ESPN API that refuses requests from Cloudflare's servers but accepts GitHub's. So a GitHub Actions job fetches the data every hour and hands it to your Worker. GitHub Actions is free for public repositories.

### 4.1 Make a fill key

Generate a random string of 20+ characters. For example, press F12 in your browser to open the console, type `crypto.randomUUID()`, press Enter and copy the result (without quotes). You will paste the same value in two places below; you don't need to remember it afterwards.

### 4.2 Give the key to the Worker

In the Worker, open **Settings → Variables and Secrets → Add**: type **Secret**, name `FILL_KEY`, value = the string from 4.1. Save and deploy.

### 4.3 Fork this repository and configure it

1. Click **Fork** at the top-right of this repository to copy it to your GitHub account.
2. In your fork, open **Settings → Secrets and variables → Actions**:
   - **Secrets** tab → New repository secret: name `FILL_KEY`, same value as 4.1.
   - **Variables** tab → New repository variable: name `SITE`, value = your site URL, e.g. `https://purefootball.xxx.workers.dev` (no trailing `/`).
3. Open the **Actions** tab. Actions are disabled by default on forks; click the green button to enable them.
4. Select **fill** on the left and click **Run workflow**. When it finishes, open the run: if the last log line starts with `完成：` ("done"), it works.

### 4.4 Run it every hour

Pick one:

- **Simple:** edit `.github/workflows/fill.yml` and remove the `#` in front of the `schedule` and `cron` lines. Downside: GitHub's scheduled jobs are often late and sometimes skip an hour.
- **More reliable (recommended):** let the Worker ask GitHub to run it every hour.
  1. On GitHub, create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new): Repository access → **Only select repositories** → your fork; Permissions → Repository permissions → **Actions: Read and write**. Copy the token.
  2. In the Worker's **Settings → Variables and Secrets**, add:
     - Secret `GH_DISPATCH_TOKEN` = the token;
     - Text variable `GH_FILL_REPO` = `your-github-username/repo-name`.
  3. At about minute 23 of every hour (UTC) the Worker triggers the job. At `/api/status`, `ghDispatch.status` = `204` means it worked.

## Notes for users in mainland China

**`workers.dev` addresses are often unreachable from mainland China.** The free `xxx.workers.dev` address Cloudflare gives you is blocked on most mainland networks (DNS poisoning or no connection). For people there to open the site without a VPN, give the Worker your own domain.

**Using your own domain**

1. **Buy a domain.** A common one costs roughly US$10 a year (`.com` about US$10–12; `.xyz`, `.top` and similar are often under US$2 for the first year but renew at a higher price). You can buy it from Cloudflare's own registrar (sold at cost) or any other registrar. Chinese registrars such as Alibaba Cloud or Tencent Cloud require a one-off real-name verification for the domain; that is not the same as an ICP filing.
2. **Let Cloudflare manage the domain.** In the Cloudflare dashboard click **Add a domain**, pick the free plan and change the domain's nameservers to the two Cloudflare gives you, at the registrar where you bought it. It takes minutes to a few hours. Skip this if you bought the domain from Cloudflare.
3. **Attach the domain to the Worker.** Open the Worker → **Settings → Domains & Routes → Add → Custom domain**, enter a subdomain such as `football.yourdomain.com` and save. Cloudflare sets up DNS and the HTTPS certificate; the new address works after a few minutes.
4. Change the GitHub variable `SITE` from step 4 to the new address.

**No ICP filing (备案) needed.** ICP filing only applies to sites hosted on servers inside mainland China. Cloudflare's free plan serves from outside the mainland, so a filing is neither needed nor possible.

**Caveats**

- With your own domain the site opens, but speed isn't guaranteed. Free-plan traffic is routed through Hong Kong, Japan or the US, so evenings can be slow and some networks occasionally can't connect. Reliable acceleration inside China needs Cloudflare's China Network (with JD Cloud), which requires an Enterprise plan and an ICP filing; that is usually beyond a personal project.
- The Cloudflare dashboard (`dash.cloudflare.com`) can be slow to load or stall from the mainland. Give it time, or try another network.
- Team crests and ESPN news links are served by ESPN and may not load in mainland China; the rest of the data is unaffected.

## Updating

Take the latest `dist/worker.js` from this repository and paste it into the editor as in step 2. New tables and columns are added automatically; existing data is kept.

## Deploying from the command line

```bash
cp wrangler.toml.example wrangler.toml   # fill in your D1 database ID
npx wrangler secret put FILL_KEY          # optional
npm run deploy                            # = node build.mjs && wrangler deploy
```

## Changing the code

The source is in `src/`, split by feature; `src/app.html` is the whole front end. After editing, run `node build.mjs` (Node.js 18+, no dependencies) to join them into `dist/worker.js`. Don't edit `dist/worker.js` directly; the next build overwrites it.

## Troubleshooting

- **Blank page or `no such table` error:** the database binding from step 3 is missing, or its variable name isn't `DB`.
- **No scores ever appear:** check the cron trigger from step 3. The Worker's **Logs** show a run every minute.
- **The fill job log says 403:** ESPN has started refusing GitHub's servers too. Nothing can be done for now; the rest of the site is unaffected.
- **Free tier limits:** D1's free tier allows 100,000 rows written and 5 million rows read per day. Normal use stays far below that, even if you redeploy many times in a day.
