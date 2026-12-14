# 部署说明

[English](DEPLOY.en.md) · **中文** · [Español](DEPLOY.es.md)

不需要会写代码，全程在网页上操作，大约 15 分钟。全部用免费额度。

你需要：一个 [Cloudflare](https://dash.cloudflare.com/sign-up) 账号（免费）。想要球员详细数据和 xG 的话，还需要一个 GitHub 账号（第 4 步）。

> 后台菜单的名字 Cloudflare 偶尔会改，找不到时用后台顶部的搜索框搜。

## 第 1 步：建数据库

1. 登录 Cloudflare 后台，左侧菜单进入 **存储和数据库 → D1 SQL 数据库**（Storage & Databases → D1 SQL Database）。
2. 点 **创建数据库**，名字填 `purefootball`（随便起也行），点创建。

表不用手动建，Worker 第一次运行时会自动建好。

## 第 2 步：建 Worker 并粘贴代码

1. 左侧菜单进入 **Workers 和 Pages**，点 **创建 → Worker**，选 Hello World 模板，起个名字（会成为网址的一部分，例如 `purefootball`），点部署。
2. 部署完点 **编辑代码**。把左边自带的代码全部删掉，换成本仓库 [`dist/worker.js`](../dist/worker.js) 的全部内容（在 GitHub 上打开这个文件，点右上角的「复制」按钮），然后点右上角 **部署**。

## 第 3 步：连上数据库、打开定时任务

回到这个 Worker 的页面，进入 **设置（Settings）**：

1. **绑定（Bindings）→ 添加 → D1 数据库**：变量名必须填 `DB`，数据库选第 1 步建的那个。
2. **触发事件（Triggers）→ Cron 触发器 → 添加**：填 `* * * * *`（每分钟一次）。

完成。打开 Worker 的网址（`https://<名字>.<你的子域>.workers.dev`），几分钟后就会出现赛程和比分。

**数据是慢慢补齐的**：本赛季全部比赛详情需要几个小时；往季数据为了不超过 D1 免费额度（每天写入 10 万行），每分钟只补一点，需要几天。进度可以打开 `/api/status` 查看。

## 第 4 步（可选）：自动补球员详细数据和 xG

不做这一步，网站也能用，只是 xG、传球、抢断这类详细数据会是空的，依赖它们的功能（xG 榜、球员雷达图、定位评估、战术页等）会显示「暂无数据」。

**为什么要多这一步**：这些数据来自 ESPN 的另一个接口，它拒绝 Cloudflare 的服务器访问，但允许 GitHub 的服务器。所以让 GitHub Actions 每小时去取一次数据，再交给你的 Worker。公开仓库的 GitHub Actions 是免费的。

### 4.1 生成一个补数密钥

随便生成一串 20 位以上的随机字符，例如在浏览器里按 F12 打开控制台，输入 `crypto.randomUUID()` 回车，复制结果（不要引号）。下面两处要填同一个值，填完不用记住它。

### 4.2 告诉 Worker 这个密钥

Worker 的 **设置 → 变量和机密（Variables and Secrets）→ 添加**：类型选 **密钥（Secret）**，名字 `FILL_KEY`，值填上一步的随机串，保存并部署。

### 4.3 Fork 本仓库并设置

1. 在本仓库页面右上角点 **Fork**，复制一份到你自己的 GitHub 账号下。
2. 在你 fork 出来的仓库里，进入 **Settings → Secrets and variables → Actions**：
   - **Secrets** 标签页 → New repository secret：名字 `FILL_KEY`，值同 4.1。
   - **Variables** 标签页 → New repository variable：名字 `SITE`，值是你的网址，例如 `https://purefootball.xxx.workers.dev`（结尾不要 `/`）。
3. 进入仓库的 **Actions** 标签页。fork 出来的仓库默认关闭 Actions，点绿色按钮启用。
4. 左边选 **fill**，点 **Run workflow** 手动跑一次。跑完点进去看日志，最后一行是「完成：……」就说明通了。

### 4.4 让它每小时自动跑

二选一：

- **简单做法**：编辑 `.github/workflows/fill.yml`，把 `schedule` 和 `cron` 两行前面的 `#` 删掉。缺点是 GitHub 的定时任务经常延迟，偶尔整小时不跑。
- **更准时的做法（推荐）**：让 Worker 每小时叫 GitHub 跑一次。
  1. 在 GitHub 打开 [新建细粒度令牌](https://github.com/settings/personal-access-tokens/new)：Repository access 选 **Only select repositories**，只选你 fork 的仓库；Permissions → Repository permissions → **Actions** 选 **Read and write**；生成后复制令牌。
  2. Worker 的 **设置 → 变量和机密** 添加两项：
     - 密钥（Secret）`GH_DISPATCH_TOKEN`，值是刚才的令牌；
     - 文本变量（Text）`GH_FILL_REPO`，值是 `你的GitHub用户名/仓库名`。
  3. 每小时第 23 分（UTC）左右 Worker 会触发一次。打开 `/api/status`，`ghDispatch` 里的 `status` 是 `204` 就是成功。

## 大陆用户注意事项

**`workers.dev` 网址在中国大陆经常打不开。** Cloudflare 免费给的 `xxx.workers.dev` 地址在大陆多数网络下被屏蔽（DNS 污染或直接连不上），不开代理基本访问不了。想让大陆的朋友直接打开，需要给 Worker 绑一个自己的域名。

**绑自己的域名**

1. **买一个域名。** 普通后缀一年大约几十元人民币（`.com` 约 70–90 元；`.xyz`、`.top` 等首年常常只要几块钱，但续费会贵一些）。可以在 Cloudflare 自己的域名注册（按成本价卖，不加价），也可以在阿里云、腾讯云等国内平台买。国内平台买域名要做一次「实名认证」，这和「备案」不是一回事。
2. **把域名交给 Cloudflare 管理。** 在 Cloudflare 控制台点 **Add a domain**（添加域名），选免费套餐，按提示把域名的 DNS 服务器（nameserver）改成 Cloudflare 给的两个地址。在哪买的就去哪的控制台改，一般几分钟到几小时生效。在 Cloudflare 买的域名不用这一步。
3. **把域名绑到 Worker。** 打开 Worker 页面 → **Settings → Domains & Routes → Add → Custom domain**，填 `football.你的域名.com` 这样的子域名，保存。Cloudflare 会自动配好 DNS 和 HTTPS 证书，几分钟后就能用新地址打开。
4. 第 4 步里 GitHub 的变量 `SITE` 也要改成新地址。

**不需要备案。** 备案（ICP 备案）只针对服务器在中国大陆的网站。Cloudflare 免费套餐的服务器都在大陆以外，所以不用、也没法备案。

**几点实话：**

- 绑了域名能打开，但不保证一直快。免费套餐的访问会绕到香港、日本或美国的机房，晚高峰可能偏慢，个别网络偶尔打不开。想在大陆稳定加速，要用 Cloudflare 和京东云合作的「中国网络」，但那需要企业版套餐加上备案，个人项目一般用不上。
- Cloudflare 控制台（`dash.cloudflare.com`）在大陆有时加载很慢，或者转圈进不去。部署的时候多等一会儿，或者换个网络试试。
- 网页里的球队队徽、ESPN 新闻链接来自 ESPN 的服务器，在大陆可能加载不出来，不影响其他数据。

## 更新到新版本

在本仓库拿最新的 `dist/worker.js`，按第 2 步粘贴到编辑器里部署即可。数据库新增的表和列会自动补上，已有数据不会丢。

## 用命令行部署（会用终端的话）

```bash
cp wrangler.toml.example wrangler.toml   # 填上你的 D1 数据库 ID
npx wrangler secret put FILL_KEY          # 可选
npm run deploy                            # = node build.mjs && wrangler deploy
```

## 修改代码

源码在 `src/` 里，按功能分成多个文件；`src/app.html` 是整个前端页面。改完运行 `node build.mjs`（需要 Node.js 18 以上，不用装任何依赖），会把它们拼成 `dist/worker.js`。不要直接改 `dist/worker.js`，下次构建会被覆盖。

## 常见问题

- **打开网页是空的 / 报错 `no such table`**：多半是第 3 步的数据库绑定没填，或变量名不是 `DB`。
- **一直没有比分**：检查第 3 步的 Cron 触发器；Worker 页面的「日志」里能看到每分钟的运行记录。
- **fill 任务日志里提示 403**：说明 ESPN 也开始拒绝 GitHub 的服务器了，暂时没有办法，网站其他功能不受影响。
- **超出免费额度**：D1 免费版每天写入 10 万行、读取 500 万行，正常运行远低于这个数。一天之内连续重新部署很多次不会有问题。
