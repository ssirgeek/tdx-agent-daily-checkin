# 接口与实现笔记

整理时间：2026-12-27（v1.0.0）。来源：对 `https://agent.tdx.com.cn/tdx-mcp/agent.html` 公开前端资源的分析与真实站点验证；不含任何账号数据。

## 背景

原网页端每日签到入口自 2026-11-27 起被隐藏，仅手机客户端可手工领取。网页源码保留注释「暂时关闭每日签到入口，保留功能实现便于恢复」，签到实现与后端 TQL 接口仍然有效；脚本据此在已登录页面内直调原实现。

## 页面与登录

- 入口：`https://agent.tdx.com.cn/` → 跳转 `.../tdx-mcp/agent.html`
- 登录：通达信账号（手机号 + 短信验证码），登录态写入 `localStorage["MCP_AUTH_STATE_CACHE"]`（含 `userId`/`tdxid`、`token`）
- 未登录时站点也会写入该缓存但 `userId`/`token` 为空；脚本以两者同时存在作为已登录前提
- 跨浏览器复用 `?Token=` 链接无效（`ACL.checkuser` 返回 `-5162` 登录过期）

## 签到 TQL 方法

| 方法 | 参数 | 返回字段（`tables[0][0]`） |
|---|---|---|
| `Points.getAiDailyRewardStatus` | `[{}]` | `isSent`（`"1"` 已签）、`points`、`rewardDate`、`sentTime`、`balanceType` |
| `Points.getAiWeeklySignStatus` | `[{}]` | `weekJson`、`todayIndex`、`streak`、`todayChecked` |
| `Points.sendAiDailyReward` | `[{}]` | `points`、`rewardDate`、`isSent`、`balanceType`（当日重复领取提示「今天已领取」） |

响应外层：`ErrorCode`（0 成功）、`ErrorInfo`、`tables`。传输层为 protobuf over WebSocket → `pul.tdx.com.cn`，无可直接 curl 的 HTTP 接口（匿名访问 `/api/auth/miniapp/tql` 返回 `MINIAPP_AUTH_DISABLED`）。

**错误文案（实测）**：未登录 `ErrorCode=-1`「账号未登陆，功能禁止调用」（用「登陆」）；过期 `-5162`「登录过期,请重新登录」。脚本匹配 `登[录陆](?:已)?过期|失效`、`未登[录陆]`、`请重新登[录陆]` 等，统一映射 `NOT_LOGGED_IN`。UI 点击后的弹窗失败判断同样经 `isSigninFailureText()` 兼容「登陆 / 登录」两种写法。

## 页面 DOM（UI 路径选择器）

| 元素 | 选择器 |
|---|---|
| 用户菜单入口 | `.user-details` |
| 每日签到菜单项 | `.user-menu-sign-label`（已签带 `signed` 类） |
| 签到弹窗 / 标题 | `.sign-modal` / `.sign-modal__title` |
| 领取按钮 | `button.sign-btn--large`（已签带 `--done` 且 `disabled`） |
| 周历格 | `.sign-day--checked` / `--today` / `--missed` / `--future` |
| 弹窗错误态 | `.sign-error-state__title` / `.sign-error-state__desc` |

## 直连兜底原理

1. 页面上下文取 `window` 上 `webpackChunk*` 的 `push` 回调拿到 `require`；
2. 遍历 `req.m` 模块源码，定位含 `callTql:` 的模块并取导出 `callTql`；
3. `callTql("Points.getAiDailyRewardStatus",[{}])` 查状态，未签则 `callTql("Points.sendAiDailyReward",[{}])`，再查一次确认 `isSent==="1"`；
4. 模块 id/混淆名随构建变化，故全部按源码特征动态解析；`readDirectStatus()` 为只读版本供 `check`/`doctor` 使用。

## 脚本实现约定（可靠性）

- 页面内每次 `callTql` 调用 25s 超时；直连领取报错（含超时）先复查最终 `isSent`，已签即成功。
- 登录验证仅在凭据变化/首次/20s 降频重试点探测；直连非鉴权失败回退轻量 `probeUiStatus()`（不刷新页面），UI 判定未登录同样归过期清缓存；宽限约 40s 后按 `LOGGED_IN_UNVERIFIED` 接受。
- 日志只输出白名单字段（`isSent/points/rewardDate/sentTime/balanceType`）与登录态布尔结论，不含 `tdxid`/token；失败截图保留 14 天；日志 5MB 轮转（仅当前账户）。
- 严格 CLI：未知命令/选项、多余位置参数、非法/重复/命令名 `--account` 一律退出 2；`--help` 退出 0。
- 浏览器：优先系统 Chrome（`channel:'chrome'`），不可用回退内置 Chromium；代理经 `TDX_PROXY`/`HTTPS_PROXY` 等环境变量传入 Playwright。
