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

