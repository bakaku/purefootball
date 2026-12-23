# Feature tour

**English** · [中文](FEATURES.md) · [Español](FEATURES.es.md)

All screenshots are from the live site (13 December 2026, phone size). Every page can be switched between Chinese, English and Spanish with 中 / EN / ES in the top-right corner.

- [Verdicts](#verdicts): who played best and worst, who will win the title, who should win next: the conclusion first, then the reasons
- [Matches](#matches): daily fixtures, previews, match pages, xG timeline, shot map, role analysis, tactical match-up
- [Leagues](#leagues): tables, team strength, why points differ from strength, remaining schedule difficulty
- [Teams](#teams): strength trend, team style, season tactics with before/after comparison
- [Players](#players): leaderboards, match ratings, system rating, percentile radar, similar players, comparison
- [UEFA competitions](#uefa-competitions): qualification odds, knockout bracket
- [Other](#other): prediction record, followed teams and calendar subscription

---

## Verdicts

### The conclusion first

<img src="images/en/00a_verdict_home.jpg" width="300" align="right">

The "💡 Verdict" tab turns the numbers into plain sentences: who should win each of the eight competitions, who is favoured in the next matches, and who stood out in the latest ones.

Tap any line to see the reasons.

<br clear="right">

### Who will win the league, and why

<img src="images/en/00b_verdict_league.jpg" width="300" align="right">

Title odds come from simulating the remaining fixtures 10,000 times from team strength. The reasons are listed below: current points, attack and defence, projected total, and the risk (for example, points that owe something to luck).

The league summary says who is flattered by the table, who is underrated, who has the hardest run-in and who is most likely to go down.

<br clear="right">

### Player of the match, best of each side, worst on the pitch

<img src="images/en/00c_verdict_match.jpg" width="300" align="right">

The player of the match has the highest rating on the pitch, win or lose; the top-rated player of the other side is that team's best. The worst on the pitch is someone with concrete errors (a red card, an own goal, wasted chances, lost balls) or, if there is nobody like that, the lowest-rated regular.

There are also 23 labels fans use, such as late winner, super sub, defensive wall and anonymous, each backed by match data. The data cannot see movement or defensive positioning, so treat it as a guide.

<br clear="right">

### Who wins next, and who may be missing

Every forecast names a win, a draw or a loss, followed by how confident it is. The page lists:

- **Who the attack depends on**: each key player's share of the team's chances. Untick him and the odds are worked out again.
- **Who may be missing**: bans worked out from card records and league rules, plus regulars who have not appeared lately, already included in the odds.
- **Who is one yellow card from a ban.**

Premier League injuries come from the official Fantasy Premier League list; the 20 LaLiga clubs and the 36 Champions League clubs come from the Biwenger fantasy game. Other clubs have no free injury list, so their pages say injuries are unknown instead of assuming everyone is fit. Doubtful players who already missed the last round count as out: in LaLiga this season only 28% of them (23 of 81) played the next round. Announced line-ups are used once they are out. Only the effect on attack is counted.

## Matches

### Daily fixtures

<img src="images/en/01_home.jpg" width="300" align="right">

The app opens on today's matches, grouped by competition. Swipe the date strip to change day. The winning side is shown in bold.

No ads, no live streams, no pop-ups.

<br clear="right">

### Preview: win / draw / loss odds and recent form

<img src="images/en/05_preview.jpg" width="300" align="right">

Upcoming matches show the model's home win / draw / away win probabilities, based on both teams' attack and defence this season plus home advantage.

Below that: both teams' league positions, their last five results, and head-to-head games among the matches the site has recorded.

<br clear="right">

### Match page: events and player of the match

<img src="images/en/04a_match_events.jpg" width="300" align="right">

After the final whistle: a timeline of goals, assists, substitutions and cards.

At the top is the highest-rated player and the top five. Ratings run from 0 to 10 with 6.0 as a pass mark, computed from the player's stats in this match: goals, assists, xG, key passes, tackles, saves and more.

<br clear="right">

### xG timeline: was the result fair?

<img src="images/en/04b_match_xg.jpg" width="300" align="right">

xG (expected goals) measures how likely each shot was to go in. The timeline adds up each team's shot xG over the match; dots are goals.

The bar below answers "if these chances were replayed many times, how often would each side win?" In this 3-3 between Manchester City and Chelsea, City's chances would have won it 94% of the time.

<br clear="right">

### Shot map and every shot

<img src="images/en/04c_match_shots.jpg" width="300" align="right">

Where every shot was taken. Bigger circles are better chances; filled circles are goals.

The table lists each shot's minute, player, type (header, set piece, …), result and xG.

<br clear="right">

### Role analysis: how was this game different for each player?

<img src="images/en/04f_match_role_list.jpg" width="300" align="right">

Each player's touches, touches in the box, shots and xG in this match are compared with his other games this season, and summed up in one line: "Dropped deeper, box touches held up", "Pulled out of the box", "Got the chances, didn't finish". Players with too few comparable games get no verdict.

<br clear="right">

<img src="images/en/04d_match_role.jpg" width="300" align="right">

Tap a player for the details. The question it answers is "did he get no chances, or miss the ones he had?" Haaland had 1.98 xG here against his usual 0.69 a game: the team served him more than usual, but he scored once and missed two big chances.

Further down: the xG of each of his shots, first-half vs second-half numbers, and post-match reports that mention him.

<br clear="right">

### Team stats and tactical match-up

<img src="images/en/04e_match_stats.jpg" width="300" align="right">

The tactical match-up puts each team's pressing (PPDA), possession, box entries, touches and shots in the box, and xG for this match (bold) next to its season average (grey), so you can see which side played true to form.

Below it are the usual team stats: possession, shots, corners, passes, tackles, fouls and so on.

Match pages also have Line-ups, Player stats and Reports (ESPN preview and recap headlines with a summary and a link to the full story).

<br clear="right">

---

## Leagues

### Table

<img src="images/en/02_table.jpg" width="300" align="right">

Tables for the top five leagues, with coloured bars for European places and relegation. Tap a team to open its page.

Each league also has fixtures (week by week) and its own player leaderboard.

<br clear="right">

### Team strength and how accurate it is

<img src="images/en/03b_power_table.jpg" width="300" align="right">

"Rating" uses a Poisson model on goals and xG to estimate each team's attack and defence (100 = league average), expressed as points per game against an average opponent.

"xPts" is the points the rating says a team should have; the +/- column is actual points minus that; the last column projects final points.

<br clear="right">

<img src="images/en/03a_power_accuracy.jpg" width="300" align="right">

Every prediction is made **before** the match, using only data available at the time (walk-forward backtest, round by round). It is compared with simply picking the team higher in the table, using hit rate and Brier score.

<br clear="right">

### Why don't the points match the strength?

<img src="images/en/03c_luck.jpg" width="300" align="right">

The gap is split into measurable parts: points gained relative to chance quality, record in one-goal games, PDO (shot conversion + save rate), goals after the 85th minute, penalties and more.

The aim is to explain the gap with evidence instead of just calling it luck. Tap a team for a match-by-match breakdown.

<br clear="right">

### Remaining schedule difficulty

<img src="images/en/03d_sos.jpg" width="300" align="right">

From the strength of the remaining opponents and home/away, how much harder (in points per game) each team's run-in is than average. Sort by difficulty, games left or average opponent strength.

<br clear="right">

---

## Teams

<img src="images/en/06a_team.jpg" width="300" align="right">

Team pages have Fixtures, Squad, Player stats, Strength, Style and Tactics tabs, and a ☆ Follow button.

<br clear="right">

### Strength trend and remaining fixtures

<img src="images/en/06b_team_trend.jpg" width="300" align="right">

How the team's rating moved after every round, optionally against another team, for overall rating, attack or defence. Each point uses only the matches played by that date.

Below it: every remaining league fixture with its difficulty and win / draw / loss odds.

<br clear="right">

### Team style

<img src="images/en/06c_team_style.jpg" width="300" align="right">

Possession, passing, pressing, long balls, crosses, shot quality, share of shots inside the box, average shot distance, set-piece goals, shots conceded and more, each with its league rank and the league average. Labels such as "Possession side" and "High-quality chances" are added automatically.

<br clear="right">

### Season tactics and before/after comparison

<img src="images/en/06d_team_tactics.jpg" width="300" align="right">

Match-by-match pressing, high regains, possession, box entries, touches and shots in the box, xG and xG against, with a 5-game average and the league average. Filled dots are league games, hollow dots are European games.

<br clear="right">

<img src="images/en/06e_team_beforeafter.jpg" width="300" align="right">

Tap "from here" on any match to compare everything before and after it, for example a manager change, a new formation or a key injury.

It only calls it a change of style when the difference is clearly beyond normal noise, and gives no verdict with fewer than 4 games on either side.

<br clear="right">

---

## Players

### Leaderboards

<img src="images/en/07a_stats.jpg" width="300" align="right">

Filter by any date range and competition; sort by goals, assists, xG, xA, per-90 numbers, shots, minutes and more.

"Goals above xG" shows whose finishing is clearly better than their chances; ⚑ marks gaps too large to put down to luck alone.

<br clear="right">

### Player page

<img src="images/en/08a_player.jpg" width="300" align="right">

Basic numbers plus "Finishing: goals vs xG": how far actual goals are from expected goals, and whether that is within normal variation.

"Add to compare" lines the player up against another.

<br clear="right">

### Match ratings and system rating

<img src="images/en/08b_player_rating.jpg" width="300" align="right">

Rating trend across the player's matches and his best game.

The system rating looks at current form, level, team fit and career stage, and lists which numbers have recently got clearly better or worse.

<br clear="right">

### Percentile radar

<img src="images/en/08c_player_radar.jpg" width="300" align="right">

Where the player ranks, metric by metric, among every regular player in the same position this season. Haaland is in the 95th percentile of forwards for goals but only the 3rd for touches.

<br clear="right">

### Similar players

<img src="images/en/08d_player_similar.jpg" width="300" align="right">

The five players in the same position whose radar percentiles are closest, with the biggest single difference for each. Filter to the top five leagues, the same league or other clubs.

<br clear="right">

### Compare players

<img src="images/en/08e_compare.jpg" width="300" align="right">

Two players side by side over the same date range; the better value is highlighted.

<br clear="right">

---

## UEFA competitions

### League-phase qualification odds

<img src="images/en/09a_ucl_sim.jpg" width="300" align="right">

The remaining matches are simulated 10,000 times from team strength, giving each team's chances of a top-8 finish, a play-off place or elimination, and of reaching the round of 16, quarter-finals, semi-finals, final and winning it. Available for the Champions League, Europa League and Conference League.

<br clear="right">

### Knockout bracket

<img src="images/en/09b_bracket.jpg" width="300" align="right">

From the knockout play-offs to the final, with aggregate and per-leg scores; tap a date to open the match. Previous seasons are available too.

<br clear="right">

---

## Other

### Prediction record: model vs bookmakers

<img src="images/en/10_record.jpg" width="300" align="right">

The model's pre-match prediction for every game is saved and, once the match is over, scored against bookmaker closing odds by hit rate and Brier score (lower is better). Filter by league or view week by week.

The results are shown as they are: closing odds are currently slightly more accurate than the model.

<br clear="right">

### Followed teams and calendar subscription

<img src="images/en/11_follow.jpg" width="300" align="right">

Followed teams appear at the top of the home page with their last and next match.

"Add to calendar" puts your teams' fixtures in your phone's calendar, with an alert 30 minutes before kick-off. Follow or unfollow teams later and the calendar updates by itself.

<br clear="right">
