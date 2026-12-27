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
