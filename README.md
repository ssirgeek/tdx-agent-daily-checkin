# 通达信智能体广场 · 每日签到自动化

> 把「只能每天在手机 App 里手工点一下」的通达信积分签到，恢复成定时自动领取。

## 背景：网页端入口下线，手工点击成了每日负担

- 原来的通达信智能体广场每日签到（领取 AI 积分）是在**网页端**（`https://agent.tdx.com.cn`）完成的，打开页面点一下即可。
- **自 2026-11-27 起**，官方隐藏了网页端的「每日签到」入口，网页上不再能签到，**只能在通达信手机客户端里手工点击领取**。
- 本项目对此做了研究，结论是：**网页端只是把入口藏了起来，签到功能本身并没有下线**——原网页端的前端代码里仍完整保留着签到实现（页面源码里留着官方注释「暂时关闭每日签到入口，保留功能实现便于恢复」），后端 TQL 接口 `Points.sendAiDailyReward` 也照常可用。
- 因此本项目的解决方法是：**在已登录的页面上下文里，直接调用原网页端代码中隐藏的签到实现**，复用站点自身的登录态与协议完成查询与领取，把「每天拿手机手工点」变成定时自动执行。

> 这就是本项目存在的意义：不是重新实现签到逻辑，而是找回并利用原网页端被隐藏的签到能力。

## 特性

- **双路径**：优先走原 UI 路径（用户菜单 → 「每日签到」→ 领取按钮，官方一旦恢复入口即自动恢复使用）；入口被隐藏时改走**原网页端隐藏实现的直连兜底**（调用页面内 webpack 模块导出的 `Points.getAiDailyRewardStatus` / `Points.sendAiDailyReward`）。
- **多账户**：`--account 1`（默认）用 `.browser-profile/`，`--account N` 用 `.browser-profile-<N>/`，登录态物理隔离，互不影响。
- **幂等**：今天已签到返回 `ALREADY_SIGNED` / `ALREADY_SIGNED_API`，重复运行无副作用，可安全配置多个补签时间点。
- **自愈**：Playwright 浏览器内核缺失时（依赖升级导致 revision 漂移）自动补装并重试一次。
- **免下载 300MB 内核**：优先探测并使用系统已安装的 Google Chrome（Playwright `channel: 'chrome'`），有 Chrome 时无需下载 Chromium；没有 Chrome 才下载内置 Chromium（`TDX_BROWSER=chrome|chromium` 可强制指定，默认 `auto`）。`setup` 检测到 Chrome 会直接跳过内核下载，`doctor` 报告 `browser` 字段标明实际用的哪个。
- **可观测**：每个模式输出 `{ok, code, ...}`；日志按账户分文件（超过 5MB 自动轮转），失败现场自动截图（保留 14 天后清理）。
- **状态查询与自检同样走直连兜底**：`check` / `doctor` 在 UI 弹窗不可用时改调 `Points.getAiDailyRewardStatus` 只读查询，不再必然失败；`doctor` 未登录或查询失败会返回非 0 退出码。
- **失败不会被掩盖**：`CLAIM_UNCONFIRMED`、Token 过期（TQL `-5162` 等）均判为失败（退出码 1），提示重新登录而不是记为“跳过”；直连领取报错（含 25s 超时）会先复查最终 `isSent`，已领则算成功；UI 弹窗报错、内容不完整（缺按钮）或点击异常时，`signin`/`check` 会先直连复查/兜底再判失败；`doctor` 同样校验弹窗错误态与可识别按钮。
- **严格参数校验**：未知命令、未知选项、多余位置参数、非法/缺失/重复的 `--account`（含环境变量 `TDX_ACCOUNT`）全部退出码 2，绝不会默认去签到或静默切到账户 1；`--account` 的值不能是命令名（如 `--account check` 会报错提示疑似漏写账户号）；错误优先于 `--help`（`--help --bogus` 与 `--bogus --help` 都退出 2）；单独 `--help` / `-h` 打印用法并退出 0。
- **过期登录缓存可重登**：`login` 只在发现新凭据（或首次进入/降频重试）时才探测，平时仅每 5s 读一次 localStorage；先用直连查询验证缓存，服务端或 UI 判定过期则清除旧缓存并刷新页面，让浏览器回到登录界面重新输入验证码（每个 token 只清一次，检测到新 token 后可再次清）；直连因非鉴权原因失败时回退轻量 UI 探测 `probeUiStatus()`（不刷新页面、不打断操作），仍无法验证则按 **20s 间隔最多探测 3 次（约 40s 宽限）** 后按 `LOGGED_IN_UNVERIFIED` 接受并告警，不把只读探针作为唯一闸门。
- **回归测试**：`npm test` 依次运行 `tests/cli.test.js`（17 条 CLI 参数用例）与 `tests/unit.test.js`（登录过期文案识别、代理解析等纯函数用例），均无需 Playwright/网络。

## 工作原理

| 项 | 结论 |
|---|---|
| 签到接口 | 通达信私有 TQL 协议：`Points.sendAiDailyReward`（领取）、`Points.getAiDailyRewardStatus`（查询）、`Points.getAiWeeklySignStatus`（周历） |
| 传输层 | protobuf over WebSocket → `pul.tdx.com.cn`，没有可直接 curl 的 HTTP 接口 |
| 鉴权 | 通达信账号登录（手机号 + 短信验证码）；登录态存于页面 `localStorage` 的 `MCP_AUTH_STATE_CACHE`（`tdxid` + `token`），由持久化浏览器档案保存 |
| 网页端 UI | 左下角 `.user-details` → `.user-menu-sign-label` → 弹窗 `.sign-modal` → `button.sign-btn--large`（入口隐藏后这些节点不再渲染） |
| 隐藏实现 | 网页端 JS bundle 仍导出 `callTql`（函数不在 `window` 上，需在页面上下文取回 webpack `require` 按源码特征定位），其 `Points.*` 调用即原签到逻辑 |
| 奖励 | 每日 100 AI 积分，与交易日无关；连续签到按天累计 |

**直连兜底怎么工作**：`scripts/signin.js` 的 `doDirectApiSignin()` 在页面上下文里找到 `webpackChunk*` 的 `push` 回调拿到 `require`，遍历模块源码定位导出 `callTql:` 的模块，然后按原网页端代码相同的调用方式执行 `callTql("Points.getAiDailyRewardStatus", [{}])` → 未签则 `callTql("Points.sendAiDailyReward", [{}])` → 再查一次确认 `isSent === "1"`。模块 id 与混淆名随构建变化，因此全部动态解析、不写死。

更细的接口字段、TQL 响应结构与 DOM 选择器见 [docs/api-notes.md](docs/api-notes.md)。

## 目录结构

```
.
├── package.json              # 依赖：playwright 1.63.0（锁定版本）
├── package-lock.json
├── scripts/
│   ├── signin.js             # 主脚本：setup / login / check / signin / doctor
│   ├── install.bat           # 一键安装（依赖 + 浏览器内核）
│   ├── login.bat             # 账户 1 首次 / 重新登录
│   ├── login2.bat            # 账户 2 首次 / 重新登录
│   ├── check.bat             # 账户 1 查状态（只读）
│   ├── check2.bat            # 账户 2 查状态（只读）
│   ├── signin-now.bat        # 账户 1 立即签到一次（人工验证）
│   └── signin-now2.bat       # 账户 2 立即签到一次（人工验证）
└── docs/api-notes.md         # 接口 / 选择器 / 响应结构笔记
```

运行后会在本地生成（已被 `.gitignore` 忽略，不会入库）：`.browser-profile*/`（登录态）、`logs/`（日志与截图）。

## 安装与部署（新机器）

1. 安装 [Node.js](https://nodejs.org/) 20+（Playwright 1.63 要求 `node >= 20`）
2. 双击 `scripts\install.bat`（等价 `node scripts/signin.js setup`：按 `package-lock.json` 执行 `npm ci` 安装锁定依赖；**检测到系统 Google Chrome 则直接使用、跳过内核下载**，否则下载 Chromium，约 300MB）
3. 双击 `scripts\login.bat`，在弹出的浏览器窗口完成**手机号 + 短信验证码**登录；登录成功后脚本会自动用直连/UI 路径校验签到链路，校验通过才返回成功
4. 双击 `scripts\check.bat` 确认可读取今日签到状态（UI 入口隐藏时自动改走直连只读查询）
5. 双击 `scripts\signin-now.bat` 验证一次签到（幂等，已签会返回 ALREADY_SIGNED）

> `.browser-profile*/` 含登录 Token，**切勿提交或外传**；换机器需重新登录。

## 命令行用法

```bash
node scripts/signin.js setup     # 初始化：npm ci + 浏览器内核 + 建目录
node scripts/signin.js login     # 人工登录 + 校验签到链路（过期缓存会先清理便于重登）
node scripts/signin.js check     # 只读：查询今日签到状态（UI 弹窗不可用时自动直连查询）
node scripts/signin.js signin    # 签到（定时任务调用这个）
node scripts/signin.js doctor    # 自检：依赖/浏览器/登录态/今日签到状态；未登录或查询失败退出码非 0
node scripts/signin.js --help    # 用法说明（退出码 0）
node tests/cli.test.js           # CLI 参数校验回归测试（npm test 会连同 unit.test.js 一起跑）
node tests/unit.test.js          # 纯函数测试：登录过期文案 / 代理解析
```

多账户加 `--account <id>`（或环境变量 `TDX_ACCOUNT`）：

```bash
node scripts/signin.js login  --account 2
node scripts/signin.js signin --account 2
```

**退出码**：`0` 成功 / 今日已签；`1` 失败（含 `NOT_LOGGED_IN`、`CLAIM_UNCONFIRMED` 等）；`2` 命令或参数用法错误（未知命令、非法 `--account`，不会执行任何签到）；`3` 跳过（站点入口隐藏且直连兜底也失败，非故障）。

## 定时执行

Windows 任务计划程序每日固定时间运行：

```powershell
schtasks /Create /TN "TDX-Daily-Signin" /SC DAILY /ST 01:30 ^
  /TR "cmd /c cd /d C:\Tools\tdx-signin && node scripts\signin.js signin >> logs\cron.log 2>&1"
```

Linux / macOS cron：

```
30 1 * * * cd /path/to/tdx-signin && node scripts/signin.js signin >> logs/cron.log 2>&1
```

多账户时对每个账户各配一条（`--account 2` …），或包一层循环。

## 失败排查

日志：`logs/signin.log`（账户 N 为 `logs/signin-<N>.log`），失败截图：`logs/screenshots/`。

| 错误码 | 含义 | 处理 |
|---|---|---|
| `PLAYWRIGHT_NOT_INSTALLED` | 依赖未装 | `node scripts/signin.js setup`（`npm ci`） |
| `BROWSER_NOT_INSTALLED` | 浏览器内核缺失，自动补装也失败 | 手动 `node node_modules/playwright/cli.js install chromium`；若下载器在 90% 左右被 CDN 断开（实测过），可重试或用 `curl` 手动下同版本文件放入 `%LOCALAPPDATA%\ms-playwright\` 对应目录，或设置镜像环境变量 `PLAYWRIGHT_DOWNLOAD_HOST` |
| `NOT_LOGGED_IN` | 登录态缺失，或直连/UI 返回登录过期（实测未登录文案为 `ErrorCode=-1 账号未登陆，功能禁止调用`——注意站点用「登陆」；另有 `-5162 登录过期,请重新登录`） | 重新执行 `login.bat`（账户 N 用 `login<N>.bat`）；正则已同时匹配「登录 / 登陆」 |
| `LOGIN_CHECK_FAILED` | 登录态已保存但签到链路校验失败 | 按附带 `check` 结果的错误码处理 |
| `LOGGED_IN_UNVERIFIED` | 登录凭据已保存，但直连与 UI 状态查询都不可用（约 40s 宽限后仍未验证），按已登录接受并告警 | 退出码 0；请关注后续 `check` / `doctor` 结果，多为站点改版或网络受限 |
| `SIGNIN_MODAL_NOT_FOUND` | 弹窗不可用、直连兜底也失败，且页面并非入口隐藏状态 | 看失败截图与日志 |
| `MODAL_ERROR_STATE` | 弹窗内报错，或弹窗打开但按钮/状态不可识别（`MODAL_INCOMPLETE`） | 看截图与日志 `errorTitle`；含登录过期文案时映射为 `NOT_LOGGED_IN` |
| `CLAIM_BUTTON_NOT_FOUND` | 领取按钮改名 | 更新选择器（`.sign-btn--large`） |
| `CLAIM_UNCONFIRMED` | UI 点击后状态未确认（现在按失败退出） | 看截图确认是否已领；次日复查 |
| `SKIPPED_ENTRY_DISABLED` | 入口被隐藏且直连兜底失败 | 退出码 3，记为跳过 |
| `DIRECT_API_TIMEOUT` | 直连 TQL 调用 25s 超时 | 检查网络后重试 |
| `DIRECT_API_*` | 直连兜底失败（`NO_WEBPACK` / `CALLTQL_NOT_FOUND` / `STATUS_FAILED` / `CLAIM_FAILED` …） | 站点重新构建后模块特征变化，需更新 `doDirectApiSignin()` / `readDirectStatus()` 的定位逻辑 |

## 环境注意事项

- **`.bat` 必须 GBK + CRLF**：cmd.exe 按代码页 936 解码批处理。仓库中 `.bat` 按原始 GBK 字节保存（`.gitattributes` 设为 `-text`），`git clone` 与 GitHub “Download ZIP” 拿到的都是 GBK+CRLF；网页预览 `.bat` 中文乱码属正常。
- **`signin.js` 注释只用 `//`**：部分 Node 构建只把首行 `#!/` 当 hashbang，`#` 注释会报 `SyntaxError`。改完跑 `node --check scripts/signin.js`。
- **Playwright 锁定 `1.63.0`**：`setup` 使用 `npm ci` 严格按 `package-lock.json` 安装，不升级依赖也不改写 lock；改依赖后重跑 `node scripts/signin.js doctor` 确认内核可用；不要随意清理 `%LOCALAPPDATA%\ms-playwright`。
- **Node 版本**：要求 Node 20+（`setup` 会检查主版本并在过低时报 `NODE_VERSION_TOO_OLD`）。

## 浏览器选择：优先用系统 Chrome（免下载内核）

Playwright 默认要求下载约 300MB 的 Chromium 内核；如果你机器上已经装了 **Google Chrome**，可以直接复用，省掉这一步（也避开 Playwright 下载器在部分网络 ~90% 被 CDN 断连的问题）。

- 默认 `auto`：启动浏览器时先用 Playwright `channel: 'chrome'` 尝试系统 Chrome，成功即用；不可用（没装/启动失败）则自动回退 Playwright 内置 Chromium（缺失时按原逻辑补装内核）。
- `setup` 检测到系统 Chrome 可用时**直接跳过** `playwright install chromium`。
- 环境变量 `TDX_BROWSER` 可覆盖：`chrome` = 强制系统 Chrome（找不到直接报 `SYSTEM_CHROME_NOT_FOUND`）；`chromium` / `bundled` = 强制内置 Chromium；不设置或其它值 = `auto`。
- `doctor` / `setup` 报告里的 `browser` 字段会显示实际使用的 `system-chrome (channel=chrome)` 或 `playwright-chromium (bundled)`。

```powershell
# 强制只用系统 Chrome，不下载内核
$env:TDX_BROWSER = 'chrome'
node scripts/signin.js setup
```

## 网络与代理

Chromium **不会读取** `HTTP(S)_PROXY` 环境变量（Playwright 启动的浏览器默认直连），在必须走代理的网络里会 `ERR_TUNNEL_CONNECTION_FAILED`。脚本已做适配：启动浏览器前读取代理环境变量并传给 Playwright 的 `proxy` 选项。

支持的环境变量（按优先级）：`TDX_PROXY` → `HTTPS_PROXY`/`https_proxy` → `HTTP_PROXY`/`http_proxy` → `ALL_PROXY`/`all_proxy`。

支持的形式：`http://host:port`、`http://user:pass@host:port`（账号密码可 URL 编码）、`socks5://host:port`、`socks4://host:port`；省略协议默认 `http://`。示例：

```powershell
# 仅本脚本走代理（不设置系统代理）
$env:TDX_PROXY = 'http://127.0.0.1:7890'
node scripts/signin.js doctor
```

`doctor` 报告的 `proxy` 字段会显示实际生效的代理地址（不含账号密码）；日志中的「使用代理」也只打印 `server` 与是否带认证。

## 隐私与安全

- 本仓库不含任何手机号、通达信账号（TDXID）、密码、Token、Cookie、登录态文件、运行日志或截图。
- 登录态只存在本机 `.browser-profile*/`（Chromium 用户目录），已在 `.gitignore` 排除。
- 日志与返回值只包含登录态布尔结论、签到状态与积分字段；**不输出 tdxid、Token 或 Cookie**（`readAuthState` 的账号标识已从日志/结果中剔除）。
- **仅在失败现场截图**（成功签到不再截图）；截图可能包含页面上的账号信息，保留 **14 天**后由脚本自动清理；日志超过 **5MB** 自动轮转为 `.old`。

## 免责声明

- 非官方项目，与深圳市财富趋势科技股份有限公司无关。
- 接口、DOM 与页面注释均来自公开前端代码（截至 2026-12），官方调整后脚本可能需同步更新。
- 请仅用于自己的账号并合理使用；因使用本脚本产生的任何后果由使用者自行承担。

## License

[MIT](LICENSE)
