# 通达信智能体广场 · 每日签到自动化

自动领取通达信智能体广场的每日签到 AI 积分，支持多账户与定时运行。当前版本 **v1.0.0 正式版**（完成记录见 [CHANGELOG.md](CHANGELOG.md)，接口笔记见 [docs/api-notes.md](docs/api-notes.md)）。

## 背景与解决思路

- 通达信智能体广场的每日签到（AI 积分）原在**网页端** `https://agent.tdx.com.cn/tdx-mcp/agent.html` 完成。
- **自 2026-11-27 起**官方隐藏网页端签到入口，页面上不再能签到，**只能在通达信手机客户端手工点击领取**。
- 研究发现：入口只是被隐藏——网页源码保留官方注释「暂时关闭每日签到入口，保留功能实现便于恢复」，前端签到实现（`Points.sendAiDailyReward` 等 TQL 调用）与后端接口均正常。
- 本脚本在**已登录的页面上下文里直接调用原网页端隐藏的签到实现**完成查询与领取，把手机手工点击变成定时自动执行；若官方恢复 UI 入口，脚本优先走原 UI 路径。

## 主要特性

- **双路径**：UI 路径优先；弹窗不可用 / 报错 / 不完整 / 点击异常时改走直连接口兜底或复查。
- **多账户**：`--account N` 使用独立浏览器档案与日志，登录态物理隔离。
- **免下载 300MB 内核**：优先使用系统已安装的 Google Chrome（`channel: 'chrome'`），没有才回退/下载内置 Chromium。
- **代理支持**：读取 `TDX_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 并传给 Playwright（Chromium 不读环境变量代理）。
- **严格可靠**：未知命令/选项/参数直接报错退出；已签到幂等返回；失败不假成功；登录过期按 token 清理缓存以便重登。
- **隐私保护**：仓库不含任何手机号、TDXID、Token、Cookie、登录态或日志；运行日志不打印 `tdxid`/token；仅失败截图且 14 天自动清理；日志超 5MB 轮转。

## 快速开始

要求 **Node.js 20+**（Playwright 1.63 要求 `node >= 20`）。

1. 双击 `scripts\install.bat`（等价 `node scripts/signin.js setup`）：按 `package-lock.json` 执行 `npm ci`；检测到系统 Chrome 则跳过内核下载，否则下载 Chromium（约 300MB）
2. 双击 `scripts\login.bat`，在弹出的浏览器中用**手机号 + 短信验证码**登录一次；脚本自动保存登录态并校验签到链路
3. 双击 `scripts\check.bat` 查看今日状态，`scripts\signin-now.bat` 验证一次签到（幂等）
4. 多账户：`login2.bat` / `check2.bat` / `signin-now2.bat`（对应 `--account 2`）

> `.browser-profile*/` 含登录 Token，**切勿提交或外传**（已在 `.gitignore` 中排除）。

## 命令行

```bash
node scripts/signin.js setup     # 初始化：npm ci + 浏览器（系统 Chrome 优先）+ 自检
node scripts/signin.js login     # 人工登录 + 校验签到链路（过期缓存会先清理以便重登）
node scripts/signin.js check     # 只读查询今日状态（UI 弹窗不可用时走直连查询）
node scripts/signin.js signin    # 执行签到（未指定命令时的默认行为）
node scripts/signin.js doctor    # 自检：依赖/浏览器/登录态/今日状态（失败退出码非 0）
node scripts/signin.js --help    # 用法说明
npm test                         # 55 条回归测试（CLI 17 + 纯函数 38）
```

任意命令可加 `--account <id>`。**退出码**：`0` 成功/今日已签；`1` 失败（含未登录、未确认）；`2` 用法错误（不会执行签到）；`3` 跳过（入口隐藏且直连兜底也失败）。

## 定时执行

Windows 任务计划（管理员 PowerShell 一次）：

```powershell
schtasks /Create /TN "TDX-Daily-Signin" /SC DAILY /ST 01:30 ^
  /TR "cmd /c cd /d C:\Tools\tdx-signin && node scripts\signin.js signin >> logs\cron.log 2>&1"
```

Linux / macOS cron：

```
30 1 * * * cd /path/to/tdx-signin && node scripts/signin.js signin >> logs/cron.log 2>&1
```

多账户为每个账户各配一条（`--account 2` …）。

## 环境变量

| 变量 | 说明 |
|---|---|
| `TDX_ACCOUNT` | 账户编号（等同 `--account`，命令行优先） |
| `TDX_BROWSER` | `auto`（默认，优先系统 Chrome）/ `chrome`（强制系统 Chrome）/ `chromium` 或 `bundled`（强制内置 Chromium） |
| `TDX_PROXY` | 代理地址，优先于 `HTTPS_PROXY` → `HTTP_PROXY` → `ALL_PROXY`；支持 `http://host:port`、`http://user:pass@host:port`、`socks5://host:port`、`socks4://` |
| `TDX_NO_AUTO_INSTALL` | 设为 `1` 时禁用内置 Chromium 缺失自动补装（仅报 `BROWSER_NOT_INSTALLED`） |

`doctor` 报告的 `browser` / `proxy` 字段分别显示实际使用的浏览器与代理地址（不含账密）。

## 常见错误速查

日志：`logs/signin.log`（账户 N 为 `logs/signin-<N>.log`），失败截图：`logs/screenshots/`。

| 错误码 | 处理 |
|---|---|
| `PLAYWRIGHT_NOT_INSTALLED` / `BROWSER_NOT_INSTALLED` | 运行 `node scripts/signin.js setup`；内核下载被 CDN 断开时可重试、用 `curl` 手动放入 `%LOCALAPPDATA%\ms-playwright\` 或设置 `PLAYWRIGHT_DOWNLOAD_HOST` 镜像；装有系统 Chrome 时不受影响 |
| `SYSTEM_CHROME_NOT_FOUND` | 设置了 `TDX_BROWSER=chrome` 但系统 Chrome 不可用：安装 Chrome 或去掉该变量 |
| `NOT_LOGGED_IN` | 登录态缺失或过期（站点文案含「账号未登陆」「登录过期」等）：运行 `login.bat` 重登 |
| `LOGIN_CHECK_FAILED` | 登录态已保存但签到链路校验失败：看附带 `check` 结果 |
| `LOGGED_IN_UNVERIFIED` | 凭据存在但直连与 UI 查询均不可用（约 40s 宽限后接受并告警，退出码 0）：关注后续 `check`/`doctor` |
| `SIGNIN_MODAL_NOT_FOUND` / `MODAL_ERROR_STATE` | 弹窗不可用且直连兜底失败 / 弹窗报错或不完整：看截图与日志 |
| `CLAIM_UNCONFIRMED` / `CLAIM_FAILED` | 领取未确认或失败（已先直连复查）：看截图，次日复查 |
| `DIRECT_API_TIMEOUT` / `DIRECT_API_*` | 直连 25s 超时或站点改版导致模块特征变化：需更新直连定位逻辑 |
| `SKIPPED_ENTRY_DISABLED` | 入口隐藏且直连兜底失败，记为跳过（退出码 3） |

## 目录结构

```
scripts/signin.js       主程序：setup / login / check / signin / doctor
scripts/*.bat           安装、登录、查询、立即签到入口（GBK+CRLF）
tests/cli.test.js       CLI 参数回归测试（17）
tests/unit.test.js      纯函数测试：过期文案 / UI 失败文案 / 代理 / 浏览器偏好（38）
docs/api-notes.md       TQL 接口、DOM 选择器与直连原理笔记
CHANGELOG.md            v1.0.0 完成记录
```

运行后本地生成（已 gitignore）：`.browser-profile*/`、`logs/`。

## 隐私与免责声明

- 仓库不含任何手机号、通达信账号（TDXID）、密码、Token、Cookie、登录态文件或截图；登录态仅存本机 `.browser-profile*/`。
- 非官方项目，与深圳市财富趋势科技股份有限公司无关；接口与 DOM 来自公开前端代码分析，官方调整后脚本可能需同步更新。
- 请仅用于自己的账号并合理使用，因使用本脚本产生的后果由使用者自行承担。

[MIT](LICENSE)
