# 完成记录 · v1.0.0 / v1.0.1（2026-12-27）

## v1.0.1（补丁）

- **UI 失败文案识别补齐「登陆」写法**：`isAuthExpiredMessage()` 早已兼容服务端 `ErrorCode=-1「账号未登陆，功能禁止调用」`（v1.0.0 前提交 `6428abd`）；本次排查发现 `doSignin` 点击领取后的弹窗失败判断仍是内联 `/失败|错误|异常|请登录|未登录/`，只认「登录」不认「登陆」。已抽取为 `isSigninFailureText()`：`失败|错误|异常|请(?:重新)?登[录陆]|未登[录陆]`，并导出供测试。
- **测试**：`tests/unit.test.js` 新增 9 条 UI 失败文案用例（共 38 条；含 CLI 17 共 **55 条全过**）。
- 其余功能与 v1.0.0 完全一致。

## 版本信息（v1.0.0 基线）

| 项 | 值 |
|---|---|
| 版本 | **v1.0.0** |
| 仓库 | https://github.com/ssirgeek/tdx-agent-daily-checkin |
| 主程序 | `scripts/signin.js`（Node.js + Playwright 1.63.0，锁定依赖） |
| 运行方式 | Windows 批处理入口 / 命令行 / 计划任务 |
| 测试 | `npm test` = `tests/cli.test.js`（17）+ `tests/unit.test.js`（29）= **46 条全过** |

## 目标与结论

- **问题**：通达信智能体广场每日签到（AI 积分）原在网页端完成；**自 2026-11-27 起**官方隐藏网页端入口，只能在通达信手机客户端手工点击领取。
- **发现**：网页端只是隐藏了入口——页面源码保留官方注释「暂时关闭每日签到入口，保留功能实现便于恢复」，前端签到实现（TQL `Points.getAiDailyRewardStatus` / `Points.sendAiDailyReward`）与后端接口仍然有效。
- **解法**：脚本在已登录的浏览器页面上下文里直接调用原网页端隐藏的签到实现（找不到 UI 弹窗时改走直连；UI 恢复后优先 UI），把每日手工领取变成定时自动执行。

## 交付内容

```
scripts/signin.js       主程序：setup / login / check / signin / doctor
scripts/*.bat           7 个入口：install、login/login2、check/check2、signin-now/signin-now2（GBK+CRLF）
tests/cli.test.js       CLI 参数回归测试（17 条）
tests/unit.test.js      纯函数测试：过期文案识别、代理、浏览器偏好（29 条）
docs/api-notes.md       接口、DOM 选择器、直连原理、实现约定
CHANGELOG.md            本完成记录
package.json / lock     依赖仅 playwright 1.63.0（npm ci 精确安装）
LICENSE                 MIT
```

## 最终能力清单

- **签到双路径**：UI 弹窗路径优先；弹窗不可用/报错/不完整/点击异常 → 直连 TQL 兜底或复查；领取报错（含 25s 超时）先复查最终 `isSent`，已签即成功。
- **多账户**：`--account N` 独立浏览器档案（`.browser-profile[-N]`）与日志（`signin[-N].log`）。
- **登录维护**：`login` 以直连验证缓存有效性；过期/未登录（含站点真实文案「账号未登陆」「-5162 登录过期」）自动清理缓存并刷新重登；降频探测（20s × 3 次约 40s 宽限），不把直连探针当唯一闸门（超时后 `LOGGED_IN_UNVERIFIED` 告警接受）。
- **状态查询 / 自检**：`check`/`doctor` 在 UI 不可用时走直连只读查询；`doctor` 未登录或查询失败退出码非 0。
- **免下载 300MB 内核**：优先系统 Google Chrome（`channel:'chrome'`），没有才下载内置 Chromium；`TDX_BROWSER=auto|chrome|chromium` 可覆盖；`setup` 检测到 Chrome 跳过内核下载。
- **代理支持**：`TDX_PROXY` → `HTTPS_PROXY` → `HTTP_PROXY` → `ALL_PROXY`（http/https/socks5/socks4，`user:pass@` 认证），传给 Playwright。
- **严格 CLI**：未知命令/未知选项/多余位置参数/非法·缺失·重复·命令名 `--account` 一律退出 2（不建目录/不启动浏览器/不签到）；`--help` 退出 0。
- **隐私**：仓库无手机号/TDXID/Token/Cookie/登录态/截图；日志白名单字段（不含 `tdxid`/token）；仅失败截图保留 14 天自动清理；日志 5MB 轮转（仅当前账户）。
- **幂等与退出码**：已签返回 `ALREADY_SIGNED*`；`0` 成功/已签、`1` 失败、`2` 用法错误、`3` 跳过（入口隐藏且直连也失败）。

## 验证记录

**自动化（本地与远端克隆复验）**
- `node --check scripts/signin.js` 通过
- `node tests/cli.test.js`：17/17；`node tests/unit.test.js`：29/29
- 历史全部 blob 敏感信息扫描：手机号/TDXID/昵称/邮箱/Token 等 0 命中；`.bat` 为源文件原样 GBK+CRLF（`.gitattributes -text`），clone 与 raw 下载一致

**真实环境（用户沙箱实测）**
- `npm ci` 精确装好 Playwright 1.63；Playwright 下载器在 ~90% 被 CDN 断连时 `setup` 如实报错（未假装成功）；系统 Chrome 复用（`channel:'chrome'`）测试成功，免下载内核
- 站点真实页面：标题「智能体广场」、app 挂载；未登录时 `doctor` 退出码 1、`check`/`signin` 返回 `NOT_LOGGED_IN` 退出码 1；直连在 38 个 webpack 模块中唯一定位到 `callTql`，未登录调用返回 `ErrorCode=-1`
- 假 token 注入后站点自行清缓存；日志 6MB 正确轮转 `.old`；20 天前脚本命名截图被删、非脚本文件保留；`--account 2` 生成独立 profile 与日志
- 代理：沙箱带认证代理下经测试副本（代理配置）可访问站点，`doctor`/`check` 行为正确

## 过程修复摘要（按主题）

- 初版 UI 自动化 + 直连兜底（利用原网页端隐藏实现）
- 直连只读状态接入 `check`/`doctor`/`login`；严格 CLI 与退出码；`npm ci` 锁定依赖；日志脱敏、截图/日志留存策略
- 登录验证状态机：降频探测、过期清缓存可重复清、非鉴权失败回退轻量 UI 探测、约 40s 宽限、验证失败不假成功
- 真实站点文案 `ErrorCode=-1 账号未登陆`（“登陆”）纳入识别；环境变量代理支持
- 系统 Chrome 复用免下载内核；`tests/unit.test.js` 与纯函数导出

## 已知限制与运维

- 首次登录需人工在浏览器输入**手机号 + 短信验证码**（脚本不接触、不保存）；登录态过期需重跑 `login.bat`
- 无需 GitHub Actions：公共 runner 无法完成交互式登录，自行部署本机/自托管计划任务
- 同账户并发运行未加文件锁，请勿同时多进程操作同一账户
- 站点前端改版时可能需要更新：DOM 选择器、`doDirectApiSignin()` / `readDirectStatus()` 的源码特征定位、TQL 方法名
- 无系统 Chrome 且网络阻断 Playwright CDN 时，可手动下载内核放入 `%LOCALAPPDATA%\ms-playwright\` 或设 `PLAYWRIGHT_DOWNLOAD_HOST`

## 复验命令

```bash
npm test                      # 46 条回归测试（无需 Playwright/网络）
node scripts/signin.js --help
node scripts/signin.js doctor # 看 browser / proxy 字段与实际登录态
```
