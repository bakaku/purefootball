# 功能介绍

[English](FEATURES.en.md) · **中文** · [Español](FEATURES.es.md)

下面的截图都来自真实运行中的网站（2026 年 12 月 13 日，手机尺寸）。每个页面右上角都可以切换中文 / English。

- [结论](#结论)：每场谁最好谁最差、谁会夺冠、接下来谁会赢，先给结论再给依据
- [比赛](#比赛)：每日赛程、赛前预测、比赛详情、xG 走势、射门图、定位评估、战术对位
- [联赛](#联赛)：积分榜、球队实力、积分和实力的差距、剩余赛程难度
- [球队](#球队)：实力走势、球队风格、战术走势和前后对比
- [球员](#球员)：数据榜、单场评分、能力评分、百分位雷达图、相似球员、对比
- [欧战](#欧战)：出线模拟、淘汰赛对阵
- [其他](#其他)：预测战绩、关注球队和日历订阅、英文界面

---

## 结论

### 先看结论

<img src="images/00a_verdict_home.jpg" width="300" align="right">

底部的「💡 结论」把复杂数据变成一句话：五大联赛和三项欧战谁会夺冠，接下来的比赛谁更可能赢，最近的比赛谁踢得最好。

每一条都可以点开看理由。

<br clear="right">

### 谁会夺冠，为什么

<img src="images/00b_verdict_league.jpg" width="300" align="right">

冠军概率来自按球队实力把剩余比赛模拟 1 万次。下面列出依据：现在的积分、攻防实力、预计最终积分，以及风险（比如积分里有运气成分）。

「联赛形势」告诉你谁的积分虚高、谁被低估、谁的剩余赛程最难、谁最可能降级。

<br clear="right">

### 全场最佳、全队最佳和全场最差

<img src="images/00c_verdict_match.jpg" width="300" align="right">

「全场最佳」是全场评分最高的人，不分输赢；另一方评分最高的人是该队最佳。「全场最差」优先选有具体失误的人，比如红牌、乌龙、浪费机会、丢失球权，没有的话就是评分最低的首发。

另外还有 23 种球迷常用的标签，比如绝杀、超级替补、后防铁闸、隐身，每个都附本场数据。数据看不到跑位和防守站位，所以这只是参考。

<br clear="right">

### 下一场谁会赢，谁上不了

每场预测都明确写胜、平或负，把握大小写在后面。页面会列出：

- **进攻靠谁**：每名主要球员参与了全队多少机会，点掉他就重新算胜平负。
- **谁可能上不了**：根据红黄牌记录和联赛规则推算停赛，再加上连续缺阵的主力，已经自动算进概率。
- **谁再吃一张黄牌就停赛**。

英超的伤停来自英超官方 Fantasy 游戏的名单。其他联赛没有免费的伤病名单，页面会写「伤病未知」，不会当成没有伤病。首发公布后会按实际名单重新算。只算了对进攻的影响。

## 比赛

### 每日赛程

<img src="images/01_home.jpg" width="300" align="right">

打开就是今天的比赛，按联赛分组。顶部左右滑动切换日期。比分加粗的一方是赢球方。

没有广告，没有直播，也没有弹窗。

<br clear="right">

### 赛前：胜平负概率和两队近况

<img src="images/05_preview.jpg" width="300" align="right">

还没开始的比赛会显示模型算出的主胜 / 平 / 客胜概率，依据是两队本赛季的进攻、防守实力和主场优势。

下面是两队的积分榜位置、近 5 场结果，以及本站收录比赛里的交手记录。

<br clear="right">

### 比赛详情：事件和全场最佳

<img src="images/04a_match_events.jpg" width="300" align="right">

完场后可以看进球、助攻、换人、红黄牌的时间线。

最上面是本场评分最高的球员和评分前五。评分是 0–10 分，6.0 是及格线，按进球、助攻、xG、关键传球、抢断、扑救等本场数据计算。

<br clear="right">

### xG 走势：比分公平吗？

<img src="images/04b_match_xg.jpg" width="300" align="right">

xG（预期进球）衡量每脚射门有多大可能进球。走势图把两队每脚射门的 xG 累加起来，圆点是进球。

下方的百分比回答「如果按两队的机会质量重踢很多次，各有多大概率赢」。比如这场曼城 3-3 切尔西，按机会曼城有 94% 的概率赢。

<br clear="right">

### 射门图和每脚射门

<img src="images/04c_match_shots.jpg" width="300" align="right">

每脚射门在球场上的位置，圆越大机会越好，实心是进球。

下面的表列出每脚射门的时间、球员、类型（头球、定位球等）、结果和 xG。

<br clear="right">

### 定位评估：球员这场和平时比有什么不同

<img src="images/04f_match_role_list.jpg" width="300" align="right">

把每名球员这场的触球、禁区内触球、射门、xG 和他本赛季其他比赛比较，给出一句结论，比如「回撤更多，但禁区内拿球没少」「被拉离禁区」「机会够，没把握住」。本赛季比赛太少的球员不下结论。

<br clear="right">

<img src="images/04d_match_role.jpg" width="300" align="right">

点开一名球员看明细。它回答的是「他是没拿到机会，还是有机会没把握住」：比如哈兰德这场 xG 1.98，平时一场一般只有 0.69，球队给他的机会比平时多，但只进了 1 球，错失 2 次绝佳机会。

下面还有他每脚射门的 xG、上下半场数据，以及提到他的赛后报道。

<br clear="right">

### 技术统计和战术对位

<img src="images/04e_match_stats.jpg" width="300" align="right">

战术对位把两队这场的逼抢强度（PPDA）、控球、进入禁区、禁区内触球、禁区内射门、xG 和各自的赛季平均放在一起（粗体是本场，灰字是平均），一眼看出哪队踢出了平时的样子。

下面是常规技术统计：控球率、射门、角球、传球、抢断、犯规等。

比赛页还有「阵容」「球员数据」和「报道」（ESPN 的赛前赛后新闻标题和摘要，点开看原文）。

<br clear="right">

---

## 联赛

### 积分榜

<img src="images/02_table.jpg" width="300" align="right">

五大联赛积分榜，左侧色条标出欧战资格和降级区。点球队进入球队页。

联赛页还有赛程（按周翻页）和本联赛的球员数据榜。

<br clear="right">

### 球队实力和预测准确率

<img src="images/03b_power_table.jpg" width="300" align="right">

「实力」用泊松模型按进球和 xG 估算每队的进攻、防守能力（100 = 联赛平均），换算成「对阵联赛平均对手每场能拿几分」。

「应得」是按实力该拿的分，「差值」是实际积分和应得的差，「预测」是赛季结束时的预计积分。

<br clear="right">

<img src="images/03a_power_accuracy.jpg" width="300" align="right">

模型的预测都是**比赛前**做的（只用比赛前已有的数据，逐轮回测），并和「按积分榜高低猜」比较，用命中率和 Brier 分数衡量准不准。

<br clear="right">

### 积分和实力为什么对不上

<img src="images/03c_luck.jpg" width="300" align="right">

把差值拆成可以量化的几部分：比机会多拿了多少分、一球以内的胜平负、PDO（射门转化率 + 扑救率）、85 分钟后的进球、点球等。

目的是尽量用证据解释差距，而不是一句「运气」带过。点球队可以看逐场明细。

<br clear="right">

### 剩余赛程难度

<img src="images/03d_sos.jpg" width="300" align="right">

按剩余对手的实力和主客场，算出每队剩下的比赛比平均难多少（分/场），可以按难度、场数、对手平均实力排序。

<br clear="right">

---

## 球队

<img src="images/06a_team.jpg" width="300" align="right">

球队页有赛程、阵容、球员数据、实力、风格、战术六个标签，可以点「☆ 关注」。

<br clear="right">

### 实力走势和剩余赛程

<img src="images/06b_team_trend.jpg" width="300" align="right">

整个赛季每一轮之后的实力变化，可以选另一支球队一起对比，也可以只看进攻或防守。每个点只用当时为止的比赛计算。

下面是本队每一场剩余联赛的难度和胜平负概率。

<br clear="right">

### 球队风格

<img src="images/06c_team_style.jpg" width="300" align="right">

控球、传球、逼抢、长传、传中、射门质量、禁区内射门占比、平均射门距离、定位球进球占比、被射门次数等，每项都标出在联赛里排第几、联赛平均是多少，并自动给出「控球型」「机会质量高」之类的标签。

<br clear="right">

### 战术走势和前后对比

<img src="images/06d_team_tactics.jpg" width="300" align="right">

逼抢强度、前场抢回球权、控球率、进入禁区、禁区内触球和射门、xG、被对手 xG 的逐场走势，带近 5 场平均线和联赛平均线。实心点是联赛，空心点是欧战。

<br clear="right">

<img src="images/06e_team_beforeafter.jpg" width="300" align="right">

在逐场数据里点任意一场「从这场起」，就能比较那之前和之后的数据，比如换帅、换阵型、核心伤缺的时间点。

只有差异明显超过正常波动时才会判断「风格变了」，两边各不到 4 场时不下结论。

<br clear="right">

---

## 球员

### 数据榜

<img src="images/07a_stats.jpg" width="300" align="right">

按任意时间段、任意赛事筛选，按进球、助攻、xG、xA、每 90 分钟数据、射门、出场时间等排序。

「进球超出 xG」可以看出谁的终结能力明显好于机会质量，⚑ 标记的是差距大到很难只用运气解释的球员。

<br clear="right">

### 球员页

<img src="images/08a_player.jpg" width="300" align="right">

基础数据，以及「射术：进球 vs xG」：实际进球和预期进球差多少，在不在正常波动范围内。

点「⚖ 加入对比」可以和另一名球员对比。

<br clear="right">

### 单场评分和系统评分

<img src="images/08b_player_rating.jpg" width="300" align="right">

每场比赛的评分走势和最佳一场。

系统评分从近期状态、能力水平、球队适配、生涯阶段几个方面评价球员，并列出最近有哪些数据明显变好或变差。

<br clear="right">

### 同位置百分位雷达图

<img src="images/08c_player_radar.jpg" width="300" align="right">

和本赛季同位置的所有常规出场球员比较，每项数据排在多少百分位。比如哈兰德的进球排在前锋的第 95 百分位，触球只排第 3。

<br clear="right">

### 风格相似的球员

<img src="images/08d_player_similar.jpg" width="300" align="right">

按雷达图各项百分位的差距，找出同位置最像的 5 名球员，并说明差别最大的一项。可以只看五大联赛、同联赛或其他球队。

<br clear="right">

### 球员对比

<img src="images/08e_compare.jpg" width="300" align="right">

两名球员在同一时间段的数据并排比较，较好的一方标绿。

<br clear="right">

---

## 欧战

### 联赛阶段出线模拟

<img src="images/09a_ucl_sim.jpg" width="300" align="right">

用球队实力把剩余比赛模拟 1 万次，算出每队进前 8、进附加赛、出局的概率，以及打进 16 强、8 强、4 强、决赛和夺冠的概率。欧冠、欧联、欧协联都有。

<br clear="right">

### 淘汰赛对阵

<img src="images/09b_bracket.jpg" width="300" align="right">

从附加赛到决赛的对阵图，显示两回合总比分和每回合比分，点日期进入单场。可以切换查看上赛季。

<br clear="right">

---

## 其他

### 预测战绩：模型 vs 博彩公司

<img src="images/10_record.jpg" width="300" align="right">

模型每场的赛前预测都会保存下来，比赛结束后和博彩公司收盘赔率比较命中率和 Brier 分数（越低越准），可以按联赛筛选、按周查看。

结果如实显示：收盘赔率目前比模型略准。

<br clear="right">

### 关注球队和日历订阅

<img src="images/11_follow.jpg" width="300" align="right">

关注的球队会出现在首页最上方，显示上一场和下一场。

点「订阅到日历」，关注球队的比赛会自动出现在手机日历里，开赛前 30 分钟提醒。以后增减关注的球队，日历会自动跟着变。

<br clear="right">

### English / Español

<img src="images/12_english.jpg" width="300" align="right">

每个页面都有英文版和西班牙语版，点右上角的 中 / EN / ES 切换。

<br clear="right">
