# 接口与页面结构笔记

整理时间：2026-12-27。来源：对智能体广场网页公开前端静态资源（`common.js` 等）的分析与运行验证。不含任何账号数据。

## 背景

通达信智能体广场的每日签到原先在网页端完成；自 2026-11-27 起官方隐藏了网页端签到入口，只能在手机客户端手工点击。调查发现：入口只是被隐藏——网页源码保留注释「暂时关闭每日签到入口，保留功能实现便于恢复」，签到 TQL 接口也仍然有效。因此脚本在已登录的页面里直接调用原网页端代码隐藏的签到实现，恢复自动领取。

## 页面与登录

- 入口：`https://agent.tdx.com.cn/` → 跳转 `https://agent.tdx.com.cn/tdx-mcp/agent.html`
- 登录：通达信账号（手机号 + 短信验证码）。登录成功后前端把状态写入 `localStorage["MCP_AUTH_STATE_CACHE"]`（含 `userId`/`tdxid`、`token` 等）；脚本以「两者同时存在」作为已登录判据。
- 登录态与浏览器档案绑定；把 `?Token=...` 链接或 localStorage 复制到别的浏览器不可复用（站点 `POST /TQL?Entry=ACL.checkuser` 会返回 `[-5162,"登录过期,请重新登录"]`）。

## 签到相关 TQL 方法

前端 `callTql(entry, params)` 调用：

| 方法 | 参数 | 返回业务字段（`tables[0][0]`） |
|---|---|---|
| `Points.getAiDailyRewardStatus` | `[{}]` | `isSent`（`"1"` 已签）、`points`、`rewardDate`、`sentTime`、`balanceType` |
| `Points.getAiWeeklySignStatus` | `[{}]` | `weekJson`、`todayIndex`、`streak`、`todayChecked` |
| `Points.sendAiDailyReward` | `[{}]` | `points`、`rewardDate`、`isSent`、`balanceType`；当日重复领取会报「今天已领取」 |

TQL 响应外层：`ErrorCode`（0 为成功，其余为错误码与 `ErrorInfo`）、`tables`（二维数组）。

传输层是 **protobuf over WebSocket → `pul.tdx.com.cn`**，没有可直接 `curl` 的 HTTP 接口（匿名访问 miniapp HTTP 桥 `/api/auth/miniapp/tql` 只会得到 `MINIAPP_AUTH_DISABLED`）。

## 页面 DOM（UI 自动化用到的选择器）

| 元素 | 选择器 |
|---|---|
| 左下角用户菜单入口 | `.user-details` |
| 菜单里的「每日签到」项 | `.user-menu-sign-label`（已签时带 `signed` 类） |
| 签到弹窗容器 | `.sign-modal`（标题 `.sign-modal__title`） |
| 领取按钮 | `button.sign-btn--large`（已签时带 `sign-btn--large--done` 且 `disabled`） |
| 周历格子 | `.sign-day--checked` / `--today` / `--missed` / `--future` |
| 弹窗错误态 | `.sign-error-state__title` / `.sign-error-state__desc` |

## 直连接口兜底（官方隐藏 UI 入口时）

站点可能用注释隐藏签到入口（页面源码里保留「暂时关闭每日签到入口，保留功能实现便于恢复」），但后端 TQL 仍正常。`scripts/signin.js` 的 `doDirectApiSignin(page)` 在页面上下文内：

1. 找到 `window` 上 `webpackChunk*` 数组，`push([['__probe__'], {}, cb])` 取回 webpack `require`；
2. 遍历 `req.m` 模块源码，找到包含 `callTql:` 的模块并 `req(id)`，取导出的 `callTql` 函数；
3. 调 `callTql("Points.getAiDailyRewardStatus", [{}])` 查状态；未签则 `callTql("Points.sendAiDailyReward", [{}])` 领取，再查一次确认 `isSent === "1"`。

该方式复用站点自身的登录态、鉴权与协议，无需额外 Cookie；模块 id 与混淆名会随构建变化，因此全部按源码特征动态解析。

## 备注

- 签到入口是否展示由官方开关控制；入口恢复后 UI 路径自动优先。
- 如官方调整 TQL 方法名或 DOM，请对照最新前端资源更新脚本。

## 错误映射与可靠性（脚本实现约定）

- **直连触发**：`doSignin` 里只要签到弹窗打不开（`opened.ok === false`）就立即尝试直连兜底，不再依赖「页面是否出现签到二字」判断；`isSigninEntryDisabled` 仅用于失败后区分「官方隐藏入口（跳过，退出码 3）」与「页面异常（失败，退出码 1）」。
- **只读状态**：`readDirectStatus()` 只调 `Points.getAiDailyRewardStatus`，供 `check` / `doctor` 在 UI 不可用时使用，不领取积分。
- **超时**：页面内每次 `callTql` 调用加 25 秒超时（`Promise.race`），超时返回 `DIRECT_API_TIMEOUT`，避免 WebSocket 卡死拖垮 `page.evaluate`。
- **登录过期识别**：TQL 错误信息匹配 `-5162`、`登录过期`、`请重新登录`、`未登录` 等时映射为 `NOT_LOGGED_IN`（退出码 1，提示重新登录），不再归类为“跳过”。
- **严格退出码**：`0` 成功/已签；`1` 失败（含 `CLAIM_UNCONFIRMED`）；`2` 用法错误（未知命令/非法 `--account`）；`3` 跳过。
- **日志不含账号标识**：`readAuthState` 的 `tdxid` 不进入日志与返回值（统一经 `publicAuth()` 脱敏）；token 本就不打印。
- **留存策略**：仅失败现场截图；截图保留 14 天后自动清理；日志单文件超过 5MB 轮转为 `.old`。

## 2026-12-27 第二轮加固

- **严格 CLI**：`--help/-h` 打印用法退出 0；未知命令/未知选项/多余位置参数/非法或缺失 `--account`（含 `TDX_ACCOUNT`）一律退出 2，在创建目录、启动浏览器之前拦截。
- **登录缓存校验**：`login` 不再只看 localStorage 是否有 token；先用 `readDirectStatus()` 直连验证，若服务端判定过期（`NOT_LOGGED_IN`）则清除 `MCP_AUTH_STATE_CACHE` 并刷新页面以便重新输入验证码；仅当直连验证通过才视为已登录。
- **UI 异常回退**：`openSigninModal` 内部三处点击都经 `safeClick()` 包裹，失败返回 `{ok:false,error}`，不会抛异常绕过直连兜底。
- **UI 错误态**：弹窗存在 `errorTitle` 时 `signin`/`check`/`doctor` 均按失败处理（含登录过期文本映射 `NOT_LOGGED_IN`），不再因“弹窗能打开”就报成功。
- **领取后置判定**：`doDirectApiSignin` 在领取调用报错（含超时）后先看复查状态 `isSent === "1"`，已签即返回 `SIGNED_API`；`pickRow` 把数字 `ErrorCode` 拼进异常信息，使 `-5162` 等可被识别。
- **日志白名单**：直连结果（`before/after/claim/data`）只保留 `isSent/points/rewardDate/sentTime/balanceType` 五个字段再进日志。
- **清理范围**：日志轮转只轮转当前账户的日志文件；截图清理只删本脚本命名规则（`*-<timestamp>.png`）且超过 14 天的文件。
- **setup 可用性检查**：除版本号一致外还会实际 `require('playwright')` 验证 `chromium.launchPersistentContext` 存在，文件损坏会触发 `npm ci`。
- **测试**：`tests/cli.test.js`（`npm test`）覆盖 11 条 CLI 参数用例。

## 2026-12-27 第三轮加固（登录验证不再单点依赖直连）

- **login 验证策略**：每 5s 只读 `localStorage` 判是否存在凭据；仅在「首次进入 / tokenTag 变化 / 降频重试点（20s 间隔，最多 3 次）」才发 TQL 读取探针。
  - 直连读状态成功 → 有效（`via=direct`）；
  - 直连返回 `NOT_LOGGED_IN` → 过期：清 `MCP_AUTH_STATE_CACHE` 并刷新页面等待重新登录；同一 token 只清一次（`clearedTags`），检测到新 token 后可再次清；
  - 直连非鉴权失败（改版/超时/无 webpack）→ 回退轻量 `probeUiStatus()`（不 openApp/不刷新页面，避免打断登录），通过即有效（`via=ui-check`）；若 UI 明确返回 `NOT_LOGGED_IN` 同样归为过期并清缓存；
  - `doCheck()` 也失败 → 不立即判死：每 20s 重试、最多 3 次（约 40s 宽限），之后若凭据仍存在按 `LOGGED_IN_UNVERIFIED` 接受并告警，避免只读探针成为登录唯一闸门。
- **领取按钮保护**：`doSignin` 的领取按钮点击改用 `safeClick()`；点击异常返回 `CLAIM_UNCONFIRMED` 前先走 `doDirectApiSignin` 兜底；UI 点击后未确认同样先直连复查/补领。
- **check 弹窗完整性**：弹窗打开但 `buttonText/buttonDoneClass/buttonDisabled` 全无时判 `MODAL_ERROR_STATE`（`MODAL_INCOMPLETE`），不再 `ok: true`。
- **CLI 一致性**：错误优先于 `--help`（顺序无关）；重复 `--account` 报错退出 2；新增 4 条测试（共 15 条）。
- **setup 模块缓存**：Playwright 可用性检查改用子进程 `node -e` 实际加载，避免本进程缓存旧模块。

## 2026-12-27 第四轮修正

- **未验证宽限计数位置**：`nonAuthTries` 只在真正发起探测且直连+UI 均为非鉴权失败时递增（不再每 5s 自增），实际节奏为首探 + 20s + 20s（约 40s）后按 `LOGGED_IN_UNVERIFIED` 接受。
- **UI 未登录结论处理**：直连非鉴权失败回退 `probeUiStatus()` 时，若返回 `NOT_LOGGED_IN` 归为 `expired`（清缓存重登），不再被当作未验证放行。
- **弹窗报错/不完整也走直连**：`doSignin` 的 `errorTitle`/缺按钮分支与 `doCheck` 的 `errorTitle`/`MODAL_INCOMPLETE` 分支都会先调用直连（领取或只读查询）复查/兜底，直连失败才按 `NOT_LOGGED_IN` 或 `MODAL_ERROR_STATE` / `CLAIM_UNCONFIRMED` 退出。
- **轻量登录探测**：`login` 探针回退不再调用会 `openApp` 刷新页面的 `doCheck()`，改用 `probeUiStatus()`（仅尝试打开弹窗读取状态），避免在用户登录过程中重载页面。
- **错误信息截断**：`safeClick` 返回/记录的点击错误仅保留首行、≤300 字符，避免 Playwright 长堆栈进日志。
- **保留命令名**：`--account` 值不允许等于命令名（`setup/login/check/signin/doctor/selftest`），`--account check` 报错退出 2（防止漏写账户号导致默认签到）。
- **测试**：`tests/cli.test.js` 增至 17 条。

## 2026-12-27 实测修正（真实站点验证反馈）

- **未登录错误文案**：站点未登录时 TQL 返回 `ErrorCode=-1`、文案「账号未登陆，功能禁止调用」（用「登陆」不是「登录」）。`isAuthExpiredMessage()` 正则已改为 `登[录陆](?:已)?过期 / 登[录陆](?:已)?失效 / 未登[录陆] / 请重新登[录陆] / -5162 / not logged in / token expired`，同时覆盖两种写法。
- **代理支持**：Chromium 不读 `HTTP(S)_PROXY` 环境变量，必须经 Playwright `proxy` 选项传入。`resolveProxyConfig()` 依次读取 `TDX_PROXY → HTTPS_PROXY/https_proxy → HTTP_PROXY/http_proxy → ALL_PROXY/all_proxy`，`parseProxyString()` 支持 `http/https/socks5/socks4` 及 `user:pass@` 认证（URL 编码会解码），只把 `server` 与是否带认证写日志，`doctor` 报告 `proxy` 字段为 server。
- **setup 下载器已知形态**：Playwright 下载器在部分网络于 ~90% 被 CDN 断开并重试失败（curl 下同一文件可成功）；`setup` 会如实以 `BROWSER_INSTALL_FAILED` 报错不假装成功，可重试 / 手动放入 `%LOCALAPPDATA%\ms-playwright\` / 设置 `PLAYWRIGHT_DOWNLOAD_HOST` 镜像。
- **纯函数导出**：`scripts/signin.js` 末尾改为 `require.main === module` 守卫并 `module.exports`（`parseCli / isAuthExpiredMessage / parseProxyString / resolveProxyConfig`），`tests/unit.test.js` 覆盖文案识别与代理解析；`npm test` 依次运行 cli + unit 两套测试。

## 2026-12-27 浏览器选择：优先系统 Chrome（免下载内核）

- `launchBrowser()` 在 `auto` 模式下先以 `chromium.launchPersistentContext(PROFILE_DIR, { ...opts, channel: 'chrome' })` 启动**系统已安装的 Google Chrome**；成功则记 `LAST_BROWSER='system-chrome (channel=chrome)'`。
- 系统 Chrome 不可用（未安装/启动失败）时记录原因并回退 `chromium.launchPersistentContext(PROFILE_DIR, opts)`（内置 Chromium，缺失时按原自愈逻辑补装）。
- 环境变量 `TDX_BROWSER`：`chrome` 强制系统 Chrome（失败直接 `SYSTEM_CHROME_NOT_FOUND`）；`chromium`/`bundled` 强制内置；缺省/其它为 `auto`。
- `setup`：`canLaunchSystemChrome()`（`chromium.launch({channel:'chrome', headless:true})` 探测）为真则跳过 `playwright install chromium`，免去约 300MB 下载；否则下载。
- `doctor` / `setup` 报告新增 `browser` 字段标记实际使用的浏览器；`tests/unit.test.js` 新增 `browserPreference()` 用例（默认 auto、chrome、大小写空格、chromium/bundled、未知值）。
