#!/usr/bin/env node
// 通达信智能体广场 · 每日签到（AI 积分）
//
// 机制说明（2026-10-04 实测逆向站点 JS 结论）：
//   - 签到接口为通达信私有 TQL 协议：Points.sendAiDailyReward（领取）/ Points.getAiDailyRewardStatus（查询）
//   - 传输层是 protobuf over WebSocket -> pul.tdx.com.cn，不存在可直接 curl 的 HTTP 接口
//   - 站点 webpack 打包为闭包 IIFE，callTql 未挂到 window，页面外无法直接调用 TQL
//   - 因此本脚本以 UI 自动化为主路径：完整复用站点自身逻辑与提示，最稳妥
//
// UI 结构（逆向 common.js 得到的精确选择器）：
//   入口：左下角用户菜单 .user-details -> 菜单项 .user-menu-sign-label
//   弹窗：.sign-modal（标题 .sign-modal__title）
//   领取：button.sign-btn--large（已签到时带 .sign-btn--large--done 且 disabled）
//   周历：.sign-day--checked / --today / --missed / --future
//
// 用法：
//   node signin.js setup    // 一键初始化（装依赖 + 浏览器内核 + 建目录）
//   node signin.js login    // 首次人工登录（浏览器保持打开，完成短信验证后自动保存）
//   node signin.js check    // 仅查询今日签到状态（只读诊断）
//   node signin.js signin   // 每日签到（定时任务调用）
//   node signin.js doctor   // 环境自检：浏览器/依赖/登录态
//
// 多账户：
//   在任意模式后加 --account <id>（或环境变量 TDX_ACCOUNT），默认 1。
//   账户 1 沿用 .browser-profile 与 logs/signin.log；
//   账户 N 使用 .browser-profile-<id> 与 logs/signin-<id>.log，互不干扰。
//   例：node signin.js login  --account 2
//       node signin.js signin --account 2
//
// 退出码：0 成功 / 1 失败（含未登录、未确认）/ 2 用法错误（未知命令/非法 --account）/ 3 跳过（入口隐藏且直连兜底失败）
//   2026-12-04：站点源码保留注释「暂时关闭每日签到入口，保留功能实现便于恢复。」，
//   .user-menu-sign-label 与 .sign-modal 已从 DOM 移除，全站无「签到」文案。
//   2026-12-27：确认后端接口仍可用（手机端可领），新增 doDirectApiSignin() 直连兜底，
//   入口关闭时直接调用站点 webpack 模块的 Points.sendAiDailyReward，恢复每日自动领取。
//
// 注意（本机约束）：Node 22.12+ 只把 #!/ 开头识别为 hashbang，
//   本文件注释一律使用 //，禁止 #，改完须跑 node --check 验证。

const path = require('path');
const fs = require('fs');
const { appendFileSync, mkdirSync, existsSync } = require('fs');

const ROOT = path.resolve(__dirname, '..');

// ---------- 参数解析（严格模式） ----------
// 账户 1（默认）沿用历史 profile 与日志；账户 N 使用 .browser-profile-<id> 与 logs/signin-<id>.log。
// 任何未知选项、多余位置参数、非法 --account 一律报错退出（退出码 2），
// 绝不默认去签到，也不静默回退到账户 1。--help 打印用法后退出 0。
function parseCli(argv) {
  const res = { mode: null, account: '1', help: false, error: null };
  let rawAccount;
  let accountProvided = false;
  const positionals = [];
  for (let i = 2; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '-h' || a === '--help') { res.help = true; continue; }
    if (a === '--account' || a === '-a') {
      if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('-')) {
        res.error = '选项 --account 缺少值';
        return res;
      }
      rawAccount = argv[++i];
      accountProvided = true;
      continue;
    }
    if (a.startsWith('--account=')) {
      rawAccount = a.slice('--account='.length);
      accountProvided = true;
      continue;
    }
    if (a.startsWith('-')) {
      res.error = `未知选项：${a}`;
      return res;
    }
    positionals.push(a);
  }
  if (positionals.length > 1) {
    res.error = `多余的位置参数：${positionals.slice(1).join(' ')}（一次只能指定一个命令）`;
    return res;
  }
  if (positionals.length === 1) res.mode = positionals[0].toLowerCase();

  if (!accountProvided && process.env.TDX_ACCOUNT !== undefined && String(process.env.TDX_ACCOUNT).trim() !== '') {
    rawAccount = process.env.TDX_ACCOUNT;
    accountProvided = true;
  }
  if (accountProvided) {
    const s = String(rawAccount == null ? '' : rawAccount).trim();
    if (/^[A-Za-z0-9_-]{1,16}$/.test(s)) {
      res.account = s;
    } else {
      const shown = rawAccount == null || String(rawAccount) === '' ? '(empty)' : String(rawAccount);
      res.error = `无效的 --account 值：${shown}（只允许 1-16 位字母、数字、下划线、短横线）`;
    }
  }
  return res;
}

const CLI = parseCli(process.argv);
const ACCOUNT = CLI.account;
const IS_ACCOUNT_1 = ACCOUNT === '1';
const ACCOUNT_TAG = IS_ACCOUNT_1 ? '' : `[账户${ACCOUNT}] `;
const PROFILE_DIR = path.join(ROOT, IS_ACCOUNT_1 ? '.browser-profile' : `.browser-profile-${ACCOUNT}`);
const LOG_DIR = path.join(ROOT, 'logs');
const SHOT_DIR = path.join(LOG_DIR, 'screenshots');
const LOG_FILE = path.join(LOG_DIR, IS_ACCOUNT_1 ? 'signin.log' : `signin-${ACCOUNT}.log`);
const AUTH_KEY = 'MCP_AUTH_STATE_CACHE';

const PAGE_URL = 'https://agent.tdx.com.cn/tdx-mcp/agent.html';
const NAV_TIMEOUT = 60000;
const SETTLE_MS = 4000;

function ensureDirs() {
  for (const d of [LOG_DIR, SHOT_DIR]) {
    if (!fs.existsSync(d)) mkdirSync(d, { recursive: true });
  }
}

const SHOT_RETENTION_DAYS = 14;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const SHOT_NAME_RE = /^(?:acct[A-Za-z0-9_-]+-)?(?:modal-not-found|modal-error|claim-failed|claim-unconfirmed|login-timeout|doctor-failed|doctor|doctor-no-modal|after-claim)-\d+\.png$/;

/** 日志轮转（仅当前账户的日志文件，>5MB 改名为 .old）+ 本脚本失败截图过期清理（保留 14 天） */
function maintainArtifacts() {
  try {
    if (fs.existsSync(LOG_FILE)) {
      const st = fs.statSync(LOG_FILE);
      if (st.isFile() && st.size > LOG_MAX_BYTES) {
        const old = LOG_FILE + '.old';
        if (fs.existsSync(old)) fs.unlinkSync(old);
        fs.renameSync(LOG_FILE, old);
      }
    }
  } catch (e) {}
  try {
    const cutoff = Date.now() - SHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(SHOT_DIR)) {
      if (!SHOT_NAME_RE.test(f)) continue;
      const p = path.join(SHOT_DIR, f);
      try {
        if (fs.statSync(p).isFile() && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch (e) {}
    }
  } catch (e) {}
}

function log(level, message, detail) {
  ensureDirs();
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  let line = `[${ts}] [${level}] ${ACCOUNT_TAG}${message}`;
  if (detail !== undefined) {
    line += detail === null ? '' : `\n    ${JSON.stringify(detail)}`;
  }
  try {
    appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {
    // 日志写入失败不应影响主流程
  }
  console.log(line);
}

// 延迟加载 playwright，缺依赖时给出可执行的修复提示而非崩溃
let chromium = null;
function getChromium() {
  if (!chromium) {
    try {
      ({ chromium } = require('playwright'));
    } catch (e) {
      throw new Error(
        'PLAYWRIGHT_NOT_INSTALLED: 未找到 playwright 模块，请先在项目根目录运行 `node scripts/signin.js setup`'
      );
    }
  }
  return chromium;
}

// ---------- 浏览器内核缺失自愈 ----------
// 2026-10-25 故障复盘：node_modules 里的 playwright 被升级到 1.63（要求 chromium revision 1243），
// 而本机 ms-playwright 缓存里没有任何内核，导致 10-24 / 10-25 两次定时签到直接异常退出。
// 现策略：首次启动若报「Executable doesn't exist」，自动补装一次内核后重试，避免静默失效。
// 禁用自愈：设置环境变量 TDX_NO_AUTO_INSTALL=1。
function isMissingBrowserError(err) {
  const msg = String((err && err.message) || err || '');
  return /Executable doesn't exist|download new browsers/i.test(msg);
}

function installBrowserRuntime() {
  const { spawnSync } = require('child_process');
  const cli = path.join(ROOT, 'node_modules', 'playwright', 'cli.js');
  if (!existsSync(cli)) return { ok: false, reason: 'PLAYWRIGHT_CLI_NOT_FOUND' };
  log('WARN', '检测到浏览器内核缺失，尝试自动安装 chromium（首次约 300MB）...');
  const r = spawnSync(process.execPath, [cli, 'install', 'chromium'], { cwd: ROOT, stdio: 'inherit' });
  return { ok: r.status === 0, status: r.status, error: r.error ? r.error.message : null };
}

async function launchBrowser({ headless }) {
  ensureDirs();
  const launchOpts = {
    headless,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  };

  try {
    return await getChromium().launchPersistentContext(PROFILE_DIR, launchOpts);
  } catch (e) {
    if (!isMissingBrowserError(e)) throw e;
    if (process.env.TDX_NO_AUTO_INSTALL === '1') {
      throw new Error('BROWSER_NOT_INSTALLED: 浏览器内核缺失，请运行 node node_modules/playwright/cli.js install chromium');
    }
    const ins = installBrowserRuntime();
    if (!ins.ok) {
      throw new Error(
        'BROWSER_NOT_INSTALLED: 自动安装浏览器内核失败（' +
          (ins.reason || ins.error || 'exit ' + ins.status) +
          '），请手动运行 node node_modules/playwright/cli.js install chromium'
      );
    }
    log('INFO', '浏览器内核补装完成，重试启动');
    return await getChromium().launchPersistentContext(PROFILE_DIR, launchOpts);
  }
}

function firstPage(ctx) {
  return ctx.pages()[0] || ctx.newPage();
}

/** 读取页面 localStorage 中的登录态 */
async function readAuthState(page) {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { loggedIn: false, reason: 'NO_AUTH_CACHE' };
    try {
      const parsed = JSON.parse(raw);
      const st = parsed && parsed.state ? parsed.state : parsed;
      const tdxid = st.userId || st.tdxid || null;
      const token = st.token || null;
      // tokenTag 仅用于内部判断登录凭据是否变化，publicAuth() 不会输出
      const tokenTag = token ? `${String(token).length}:${String(token).slice(0, 3)}…${String(token).slice(-3)}` : null;
      return {
        loggedIn: !!(tdxid && token),
        tdxid,
        hasToken: !!token,
        tokenTag,
        reason: tdxid && token ? 'OK' : 'INCOMPLETE_AUTH',
      };
    } catch (e) {
      return { loggedIn: false, reason: 'BAD_AUTH_CACHE' };
    }
  }, AUTH_KEY);
}

// 日志 / 返回值中只暴露登录态结论，不输出 tdxid（账号标识）或 token
function publicAuth(auth) {
  if (!auth || typeof auth !== 'object') return auth;
  return { loggedIn: !!auth.loggedIn, hasToken: !!auth.hasToken, reason: auth.reason || null };
}

// 登录态过期 / 未登录类错误（TQL ErrorCode -5162 等）
function isAuthExpiredMessage(msg) {
  return /-5162|登录过期|登录失效|请重新登录|未登录|not\s*log(?:ged)?\s*in|unauthor|token.{0,16}(expired|invalid)/i.test(
    String(msg || '')
  );
}

// 直连/UI 返回给日志的数据只保留白名单字段（即使服务端将来多返回账号字段也不会进日志）
const STATUS_FIELDS = ['isSent', 'points', 'rewardDate', 'sentTime', 'balanceType'];
function pickStatusFields(row) {
  if (!row || typeof row !== 'object') return row == null ? null : row;
  const out = {};
  for (const k of STATUS_FIELDS) if (k in row) out[k] = row[k];
  return out;
}
function sanitizeDirectResult(res) {
  if (!res || typeof res !== 'object') return res;
  const out = { ...res };
  for (const k of ['before', 'after', 'claim', 'data']) {
    if (k in out) out[k] = pickStatusFields(out[k]);
  }
  return out;
}

async function openApp(page) {
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
  await page.waitForSelector('#app > *', { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(SETTLE_MS);
}

async function shoot(page, name) {
  const tag = IS_ACCOUNT_1 ? '' : `acct${ACCOUNT}-`;
  const file = path.join(SHOT_DIR, `${tag}${name}-${Date.now()}.png`);
  await page.screenshot({ path: file }).catch(() => {});
  return file;
}

/**
 * 检测站点是否已关闭「每日签到」入口。
 * 判据（按可靠性排序）：
 *   1) 站点源码中的官方注释「暂时关闭每日签到入口」
 *   2) 菜单项 .user-menu-sign-label 与弹窗 .sign-modal 均不存在，且全站正文无「签到」二字
 * 命中时签到在站点侧不可执行，应判定为「跳过」而非「失败」。
 */
async function isSigninEntryDisabled(page) {
  return page.evaluate(() => {
    const html = document.documentElement.outerHTML;
    if (html.indexOf('暂时关闭每日签到入口') >= 0) return true;
    const hasMenuEntry = !!document.querySelector('.user-menu-sign-label');
    const hasModal = !!document.querySelector('.sign-modal');
    const hasSigninText = (document.body.innerText || '').indexOf('签到') >= 0;
    return !hasMenuEntry && !hasModal && !hasSigninText;
  }).catch(() => false);
}

/**
 * 2026-12-27 新增：站点关闭 UI 入口时的「直连接口」兜底。
 * 背景：官方隐藏了网页签到入口（仅保留注释），但前端 bundle 仍保留完整签到实现，
 *   且后端 TQL 接口仍可用（手机端可正常领取）。
 * 原理：在页面上下文内取回 webpack require，定位签到模块（导出 l_=Points.sendAiDailyReward、
 *   Yx=Points.getAiDailyRewardStatus），直接调用，复用站点自身的登录态、鉴权与协议。
 * 注意：模块 id 与导出别名会随构建变化，故全部按源码特征动态解析，不写死。
 */
async function doDirectApiSignin(page) {
  const r = await page.evaluate(async () => {
    const TQL_SEND = 'Points.sendAiDailyReward';
    const TQL_STATUS = 'Points.getAiDailyRewardStatus';
    const TQL_TIMEOUT_MS = 25000;
    const callWithTimeout = (fn) => Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => setTimeout(() => reject(new Error('TQL_TIMEOUT')), TQL_TIMEOUT_MS)),
    ]);
    const key = Object.keys(window).find((k) => /webpackChunk/.test(k));
    if (!key) return { ok: false, code: 'DIRECT_API_NO_WEBPACK' };
    let req = null;
    try {
      window[key].push([['__tdx_probe__'], {}, (x) => { req = x; }]);
    } catch (e) {
      return { ok: false, code: 'DIRECT_API_NO_REQUIRE', error: e.message };
    }
    if (!req) return { ok: false, code: 'DIRECT_API_NO_REQUIRE' };

    // 动态定位导出 callTql 的传输模块（导出名 callTql 稳定，不依赖压缩后的内部函数名）
    const mods = req.m || {};
    let callTql = null;
    for (const id of Object.keys(mods)) {
      let src = '';
      try { src = String(mods[id]); } catch (e) { continue; }
      if (src.indexOf('callTql:') < 0) continue;
      try {
        const m = req(id);
        if (m && typeof m.callTql === 'function') { callTql = m.callTql; break; }
      } catch (e) {}
    }
    if (!callTql) return { ok: false, code: 'DIRECT_API_CALLTQL_NOT_FOUND' };

    const pickRow = (res) => {
      if (!res) return null;
      if (res.ErrorCode !== undefined && Number(res.ErrorCode) !== 0) {
        // 把数字 ErrorCode 拼进异常信息，便于上层识别 -5162 等登录过期码
        const err = new Error((res.ErrorInfo || 'TQL_ERROR') + ' (ErrorCode=' + res.ErrorCode + ')');
        err.tqlError = true;
        throw err;
      }
      const rows = res.tables && res.tables[0];
      return rows && rows[0] ? rows[0] : null;
    };

    let before = null;
    try {
      before = pickRow(await callWithTimeout(() => callTql(TQL_STATUS, [{}])));
    } catch (e) {
      const timeout = /TQL_TIMEOUT/.test(e.message);
      return { ok: false, code: timeout ? 'DIRECT_API_TIMEOUT' : 'DIRECT_API_STATUS_FAILED', error: e.message };
    }
    if (before && String(before.isSent) === '1') {
      return { ok: true, code: 'ALREADY_SIGNED_API', before };
    }

    let claimRow = null;
    let claimErr = null;
    try {
      claimRow = pickRow(await callWithTimeout(() => callTql(TQL_SEND, [{}])));
    } catch (e) {
      claimErr = e.message;
    }

    let after = null;
    let afterErr = null;
    try { after = pickRow(await callWithTimeout(() => callTql(TQL_STATUS, [{}]))); } catch (e) { afterErr = e.message; }

    // 先看最终状态：即使领取调用报错（含超时），只要服务端已记录今日签到就按成功处理
    if (after && String(after.isSent) === '1') {
      return { ok: true, code: 'SIGNED_API', claim: claimRow, before, after, claimErr: claimErr || null };
    }
    if (claimErr && /已领取|已签到/.test(claimErr)) {
      return { ok: true, code: 'ALREADY_SIGNED_API', before, after, claimErr };
    }
    if (claimErr) return { ok: false, code: 'DIRECT_API_CLAIM_FAILED', error: claimErr, before, after, afterErr };
    return { ok: false, code: 'DIRECT_API_UNCONFIRMED', claim: claimRow, before, after };
  }).catch((e) => ({ ok: false, code: 'DIRECT_API_EVAL_ERROR', error: e.message }));

  if (r && !r.ok && (r.code === 'DIRECT_API_STATUS_FAILED' || r.code === 'DIRECT_API_CLAIM_FAILED') && isAuthExpiredMessage(r.error || '')) {
    return sanitizeDirectResult({ ...r, authExpired: true, code: 'NOT_LOGGED_IN' });
  }
  return sanitizeDirectResult(r);
}

/** 只读：走页面内直连接口查询今日签到状态（不领取），供 check / doctor 在 UI 入口不可用时使用 */
async function readDirectStatus(page) {
  const r = await page.evaluate(async () => {
    const TQL_STATUS = 'Points.getAiDailyRewardStatus';
    const TQL_TIMEOUT_MS = 25000;
    const key = Object.keys(window).find((k) => /webpackChunk/.test(k));
    if (!key) return { ok: false, code: 'DIRECT_API_NO_WEBPACK' };
    let req = null;
    try {
      window[key].push([['__tdx_probe__'], {}, (x) => { req = x; }]);
    } catch (e) {
      return { ok: false, code: 'DIRECT_API_NO_REQUIRE', error: e.message };
    }
    if (!req) return { ok: false, code: 'DIRECT_API_NO_REQUIRE' };

    const mods = req.m || {};
    let callTql = null;
    for (const id of Object.keys(mods)) {
      let src = '';
      try { src = String(mods[id]); } catch (e) { continue; }
      if (src.indexOf('callTql:') < 0) continue;
      try {
        const m = req(id);
        if (m && typeof m.callTql === 'function') { callTql = m.callTql; break; }
      } catch (e) {}
    }
    if (!callTql) return { ok: false, code: 'DIRECT_API_CALLTQL_NOT_FOUND' };

    try {
      const res = await Promise.race([
        Promise.resolve().then(() => callTql(TQL_STATUS, [{}])),
        new Promise((_, reject) => setTimeout(() => reject(new Error('TQL_TIMEOUT')), TQL_TIMEOUT_MS)),
      ]);
      if (!res) return { ok: false, code: 'DIRECT_API_STATUS_FAILED', error: 'EMPTY_RESPONSE' };
      if (res.ErrorCode !== undefined && Number(res.ErrorCode) !== 0) {
        return { ok: false, code: 'DIRECT_API_STATUS_FAILED', error: res.ErrorInfo || ('ErrorCode=' + res.ErrorCode) };
      }
      const rows = res.tables && res.tables[0];
      const row = rows && rows[0] ? rows[0] : null;
      if (!row) return { ok: false, code: 'DIRECT_API_STATUS_FAILED', error: 'EMPTY_ROW' };
      return { ok: true, code: 'STATUS_DIRECT', data: row };
    } catch (e) {
      const timeout = /TQL_TIMEOUT/.test(e.message);
      return { ok: false, code: timeout ? 'DIRECT_API_TIMEOUT' : 'DIRECT_API_STATUS_FAILED', error: e.message };
    }
  }).catch((e) => ({ ok: false, code: 'DIRECT_API_EVAL_ERROR', error: e.message }));

  if (r && !r.ok && (r.code === 'DIRECT_API_STATUS_FAILED' || r.code === 'DIRECT_API_EVAL_ERROR') && isAuthExpiredMessage(r.error || '')) {
    return sanitizeDirectResult({ ...r, authExpired: true, code: 'NOT_LOGGED_IN' });
  }
  return sanitizeDirectResult(r);
}

/**
 * 打开签到弹窗。
 * 入口在不同页面版本中位置不同（侧边栏 / 设置面板），故按多策略依次尝试。
 */
/** 安全点击：元素被遮挡 / 不可点 / 超时都不抛异常，返回错误信息字符串（成功返回 null） */
async function safeClick(locator, timeout = 10000) {
  try {
    await locator.click({ timeout });
    return null;
  } catch (e) {
    return e && e.message ? e.message : String(e);
  }
}

async function openSigninModal(page) {
  // 策略 1（实测主路径）：点开左下角用户菜单 .user-details，再点「每日签到」菜单项
  const userEntry = page.locator('.user-details').first();
  if ((await userEntry.count().catch(() => 0)) > 0) {
    const e1 = await safeClick(userEntry);
    if (e1) return { ok: false, via: 'user-menu', error: e1 };
    await page.waitForTimeout(2000);

    // 菜单里的每日签到项：文案「每日签到」+ 右侧状态（已签到 / 未签到）
    const menuItem = page
      .locator('.user-menu-sign-label, [class*="user-menu"] [class*="sign"]')
      .first();
    const hasMenuItem = (await menuItem.count().catch(() => 0)) > 0;

    if (hasMenuItem) {
      const e2 = await safeClick(menuItem);
      if (e2) return { ok: false, via: 'user-menu', error: e2 };
      await page.waitForSelector('.sign-modal', { timeout: 15000 }).catch(() => {});
      return { ok: (await page.locator('.sign-modal').count()) > 0, via: 'user-menu' };
    }
    await page.keyboard.press('Escape').catch(() => {});
  }

  // 策略 2：直接找可见的「每日签到」按钮（其他页面版本）
  const direct = page.locator('button:has-text("每日签到")').first();
  if ((await direct.count().catch(() => 0)) > 0 && (await direct.isVisible().catch(() => false))) {
    const e3 = await safeClick(direct);
    if (e3) return { ok: false, via: 'direct-button', error: e3 };
    await page.waitForSelector('.sign-modal', { timeout: 15000 }).catch(() => {});
    return { ok: (await page.locator('.sign-modal').count()) > 0, via: 'direct-button' };
  }

  return { ok: false, via: 'not-found' };
}

/**
 * 从用户菜单直接读签到状态（无需打开弹窗，最快路径）。
 * 菜单项状态类名：user-menu-sign-label signed / 未签到时无 signed
 */
async function readMenuSignState(page) {
  return page.evaluate(() => {
    const label = document.querySelector('.user-menu-sign-label');
    const balance = Array.from(document.querySelectorAll('span')).find((s) =>
      (s.textContent || '').trim() === '积分余额'
    );
    const balanceVal = balance && balance.parentElement
      ? (balance.parentElement.textContent || '').replace('积分余额', '').trim()
      : null;
    return {
      labelText: label ? (label.textContent || '').trim() : null,
      signed: label ? label.className.includes('signed') : null,
      balance: balanceVal,
    };
  });
}

/** 从签到弹窗读取当前签到状态与积分信息 */
async function readModalState(page) {
  return page.evaluate(() => {
    const pick = (sel) => {
      const el = document.querySelector(sel);
      return el ? (el.textContent || '').trim() : null;
    };
    const days = Array.from(document.querySelectorAll('.sign-day')).map((d) => ({
      cls: d.className,
      text: (d.textContent || '').trim(),
    }));
    const btn = document.querySelector('button.sign-btn--large');
    return {
      title: pick('.sign-modal__title'),
      rewardAmount: pick('.sign-modal__reward-amount'),
      hint: (() => {
        const btnEl = document.querySelector('.sign-modal .sign-btn--large');
        const foot = btnEl && btnEl.parentElement ? btnEl.parentElement.textContent : null;
        return foot ? foot.trim().slice(0, 200) : null;
      })(),
      errorTitle: pick('.sign-error-state__title'),
      errorDesc: pick('.sign-error-state__desc'),
      buttonText: btn ? (btn.textContent || '').trim() : null,
      buttonDisabled: btn ? btn.disabled : null,
      buttonDoneClass: btn ? btn.className.includes('sign-btn--large--done') : null,
      days,
    };
  });
}

/** 核心：执行签到（打开弹窗 -> 点领取 -> 读取结果） */
async function doSignin(page) {
  const auth = await readAuthState(page);
  log('INFO', '登录态检查', publicAuth(auth));
  if (!auth.loggedIn) {
    return { ok: false, code: 'NOT_LOGGED_IN', auth: publicAuth(auth) };
  }

  const opened = await openSigninModal(page);
  log('INFO', `签到弹窗打开结果：${JSON.stringify(opened)}`);
  if (!opened.ok) {
    // 弹窗打不开（入口隐藏 / 页面改版 / 加载超时）→ 直接尝试原网页端隐藏的 TQL 实现
    log('WARN', '签到弹窗不可用，改走直连接口兜底（Points.sendAiDailyReward）');
    const direct = await doDirectApiSignin(page);
    log(direct.ok ? 'INFO' : 'WARN', '直连接口结果', direct);
    if (direct.ok) return { ...direct, via: 'direct-api' };
    const shot = await shoot(page, 'modal-not-found');
    if (direct.code === 'NOT_LOGGED_IN') {
      log('ERROR', '直连接口提示登录态已失效，请重新登录（login.bat）');
      return { ok: false, code: 'NOT_LOGGED_IN', opened, shot, direct, auth: publicAuth(auth) };
    }
    if (await isSigninEntryDisabled(page)) {
      log('WARN', '站点已关闭「每日签到」入口，且直连接口兜底失败，本次判定为跳过');
      return { ok: false, skipped: true, code: 'SKIPPED_ENTRY_DISABLED', opened, shot, direct };
    }
    return { ok: false, code: 'SIGNIN_MODAL_NOT_FOUND', opened, shot, direct };
  }

  const before = await readModalState(page);
  log('INFO', '签到前弹窗状态', before);

  // 弹窗报错（登录态失效 / 网络异常）：优先按错误处理，不能因为按钮状态误判为成功
  if (before.errorTitle) {
    const shot = await shoot(page, 'modal-error');
    const errText = [before.errorTitle, before.errorDesc].filter(Boolean).join(' ');
    const code = isAuthExpiredMessage(errText) ? 'NOT_LOGGED_IN' : 'MODAL_ERROR_STATE';
    return { ok: false, code, state: before, shot };
  }

  // 已签到：按钮 disabled 或带 done 类
  if (before.buttonDisabled || before.buttonDoneClass) {
    return { ok: true, code: 'ALREADY_SIGNED', state: before };
  }

  const btn = page.locator('button.sign-btn--large').first();
  if ((await btn.count().catch(() => 0)) === 0) {
    const shot = await shoot(page, 'claim-btn-not-found');
    return { ok: false, code: 'CLAIM_BUTTON_NOT_FOUND', state: before, shot };
  }

  log('INFO', `点击领取（按钮文案：${before.buttonText}）`);
  await btn.click();
  await page.waitForTimeout(SETTLE_MS);

  const after = await readModalState(page);
  log('INFO', '签到后弹窗状态', after);

  // 判定结果（成功后不再截图，避免积累含账号信息的图片；仅失败现场留证）
  const failText = [after.errorTitle, after.errorDesc, after.buttonText].filter(Boolean).join(' ');
  const failed = /失败|错误|异常|请登录|未登录/.test(failText);
  if (failed) {
    const shot = await shoot(page, 'claim-failed');
    const code = isAuthExpiredMessage(failText) ? 'NOT_LOGGED_IN' : 'CLAIM_FAILED';
    return { ok: false, code, state: after, shot };
  }

  const done = after.buttonDoneClass || after.buttonDisabled;
  if (!done) {
    const shot = await shoot(page, 'claim-unconfirmed');
    return {
      ok: false,
      code: 'CLAIM_UNCONFIRMED',
      rewardAmount: after.rewardAmount,
      buttonText: after.buttonText,
      state: after,
      shot,
    };
  }
  return {
    ok: true,
    code: 'SIGNED',
    rewardAmount: after.rewardAmount,
    buttonText: after.buttonText,
    state: after,
  };
}

/** 只读诊断：查询今日签到状态 */
async function doCheck(page) {
  await openApp(page);
  const auth = await readAuthState(page);
  const safeAuth = publicAuth(auth);
  if (!auth.loggedIn) return { ok: false, code: 'NOT_LOGGED_IN', auth: safeAuth };

  const opened = await openSigninModal(page);
  if (opened.ok) {
    const state = await readModalState(page);
    const errText = [state.errorTitle, state.errorDesc].filter(Boolean).join(' ');
    if (state.errorTitle) {
      const shot = await shoot(page, 'modal-error');
      const code = isAuthExpiredMessage(errText) ? 'NOT_LOGGED_IN' : 'MODAL_ERROR_STATE';
      return { ok: false, code, source: 'ui', auth: safeAuth, errorTitle: state.errorTitle, errorDesc: state.errorDesc, shot };
    }
    const menu = await readMenuSignState(page).catch(() => null);
    const signed = state.buttonDoneClass || state.buttonDisabled;
    return {
      ok: true,
      code: 'STATUS',
      source: 'ui',
      auth: safeAuth,
      signedToday: !!signed,
      rewardAmount: state.rewardAmount,
      buttonText: state.buttonText,
      errorTitle: state.errorTitle,
      balance: menu ? menu.balance : null,
      days: state.days,
    };
  }

  // 弹窗不可用（如官方隐藏网页入口）：走页面内直连接口只读查询状态
  const direct = await readDirectStatus(page);
  if (direct.ok) {
    const d = direct.data || {};
    return {
      ok: true,
      code: 'STATUS',
      source: 'direct-api',
      auth: safeAuth,
      signedToday: String(d.isSent) === '1',
      rewardDate: d.rewardDate || null,
      sentTime: d.sentTime || null,
      points: d.points,
      balanceType: d.balanceType || null,
      opened,
    };
  }
  if (direct.code === 'NOT_LOGGED_IN') {
    return { ok: false, code: 'NOT_LOGGED_IN', auth: safeAuth, opened, direct };
  }
  return { ok: false, code: 'SIGNIN_MODAL_NOT_FOUND', opened, direct };
}

/** 探测当前登录态是否真正有效：localStorage 有 token 只是前提，还要直连查询成功 */
async function probeLoginState(page) {
  const state = await readAuthState(page);
  if (!state.loggedIn) return { state, valid: false, reason: state.reason || 'NOT_LOGGED_IN' };
  const probe = await readDirectStatus(page);
  if (probe.ok) return { state, valid: true, probe };
  return { state, valid: false, reason: probe.code || 'PROBE_FAILED', probe };
}

/** 清除已判定无效的本地登录缓存并刷新页面，让站点重新展示登录入口 */
async function clearStaleLogin(page) {
  await page.evaluate((key) => { try { window.localStorage.removeItem(key); } catch (e) {} }, AUTH_KEY).catch(() => {});
  await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
  await page.waitForTimeout(SETTLE_MS);
}

/** 首次人工登录 / 过期后重新登录 */
async function interactiveLogin() {
  ensureDirs();
  log('INFO', '=== 登录流程启动（浏览器窗口将保持打开）===');
  log('INFO', '请在弹出的浏览器中完成通达信账号登录（手机号 + 短信验证码）');
  log('INFO', '登录成功后本窗口会自动检测并保存登录态，无需手动确认');

  const ctx = await launchBrowser({ headless: false });
  const page = firstPage(ctx);

  try {
    await openApp(page);

    log('INFO', '检查现有登录态是否真正有效（localStorage 缓存 + 直连查询验证）...');
    let pv = await probeLoginState(page);
    let last = publicAuth(pv.state);
    let lastTag = pv.state.tokenTag || null;
    let clearedStale = false;
    let done = pv.valid;

    if (done) {
      log('INFO', '检测到有效登录态，无需重新登录');
    } else if (pv.state.loggedIn && pv.reason === 'NOT_LOGGED_IN') {
      // 缓存还在但服务端已判定过期：清掉旧缓存，让页面回到未登录态，用户才有机会输入验证码重登
      clearedStale = true;
      log('WARN', '检测到已过期的登录缓存（服务端判定未登录），已清除过期缓存，请在浏览器中重新登录');
      await clearStaleLogin(page);
    }

    if (!done) {
      log('INFO', '等待登录完成（最长 10 分钟）...');
      const deadline = Date.now() + 10 * 60 * 1000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(5000);
        pv = await probeLoginState(page);
        const safeState = publicAuth(pv.state);
        const tag = pv.state.tokenTag || null;
        if (tag && tag !== lastTag) {
          lastTag = tag;
          log('INFO', '检测到新的登录凭据，正在验证有效性...');
        }
        if (JSON.stringify(safeState) !== JSON.stringify(last)) {
          log('INFO', '登录态变化', safeState);
          last = safeState;
        }
        if (pv.valid) { done = true; break; }
        if (pv.state.loggedIn && pv.reason === 'NOT_LOGGED_IN' && !clearedStale) {
          clearedStale = true;
          log('WARN', '缓存的登录态已过期，已清除过期缓存，请重新登录');
          await clearStaleLogin(page);
          last = publicAuth(await readAuthState(page));
        }
      }
    }

    if (!done) {
      await shoot(page, 'login-timeout');
      log('ERROR', '登录超时或未检测到有效登录态');
      return { ok: false, code: 'LOGIN_TIMEOUT', last };
    }

    // 登录有效后校验签到链路（check 支持 UI 与直连接口两种状态查询）
    log('INFO', '登录有效，验证签到链路...');
    const check = await doCheck(page);
    log('INFO', '签到链路验证', check);

    if (!check.ok) {
      log('ERROR', '登录态已保存，但签到链路验证失败（见上方错误码），本次登录不算成功');
      return { ok: false, code: 'LOGIN_CHECK_FAILED', check };
    }

    log('INFO', '登录态已持久化至', PROFILE_DIR);
    return { ok: true, code: 'LOGGED_IN', check };
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 一键初始化（新机器部署 / 依赖损坏恢复）
 * 检测 node 版本、安装 playwright、下载浏览器内核、验证浏览器可用性
 */
async function setup() {
  const { execSync, spawnSync } = require('child_process');
  log('INFO', '=== 开始初始化 ===');
  log('INFO', `项目根目录：${ROOT}`);
  log('INFO', `Node 版本：${process.version}`);

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    log('ERROR', `Node 版本过低（${process.version}），Playwright 1.63 需要 Node 20+，请升级 Node 后重试`);
    return { ok: false, code: 'NODE_VERSION_TOO_OLD', version: process.version };
  }

  let installedVer = null;
  let pwUsable = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'playwright', 'package.json'), 'utf8'));
    installedVer = pkg.version || null;
    // 版本号正确不代表文件完好：实际加载一次并检查 chromium 启动入口
    const pw = require(path.join(ROOT, 'node_modules', 'playwright'));
    pwUsable = !!(pw && pw.chromium && typeof pw.chromium.launchPersistentContext === 'function');
  } catch (e) {
    pwUsable = false;
  }
  let pinnedVer = null;
  try {
    pinnedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies.playwright || null;
  } catch (e) {}

  if (!pwUsable || (pinnedVer && installedVer !== pinnedVer)) {
    log('INFO', `playwright 未安装、文件损坏或版本与 package.json 不一致（当前 ${installedVer || '无'}，锁定 ${pinnedVer || '未知'}），按 package-lock.json 执行 npm ci（可能需要几分钟）...`);
    try {
      // 用 npm ci 严格按 package-lock.json 安装，禁止改写 package.json / lock（避免依赖漂移导致浏览器内核 revision 不匹配）
      execSync('npm ci', { cwd: ROOT, stdio: 'inherit' });
      log('INFO', 'playwright 安装完成（按 lock 精确版本）');
    } catch (e) {
      log('ERROR', 'npm ci 失败：' + e.message);
      return { ok: false, code: 'NPM_INSTALL_FAILED', error: e.message };
    }
  } else {
    log('INFO', `playwright 已安装（${installedVer}，与锁定版本一致）`);
  }

  log('INFO', '检查浏览器内核（首次需下载约 300MB，请耐心等待）...');
  const pwCli = path.join(ROOT, 'node_modules', 'playwright', 'cli.js');
  const inst = spawnSync(process.execPath, [pwCli, 'install', 'chromium'], { cwd: ROOT, stdio: 'inherit' });
  if (inst.status !== 0) {
    log('ERROR', '浏览器内核安装失败：' + (inst.error ? inst.error.message : 'exit ' + inst.status));
    return { ok: false, code: 'BROWSER_INSTALL_FAILED', error: inst.error ? inst.error.message : ('exit ' + inst.status) };
  }
  log('INFO', '浏览器内核就绪');

  const report = { browserOk: false, error: null, pageTitle: null };
  try {
    const ctx = await launchBrowser({ headless: true });
    const page = firstPage(ctx);
    await openApp(page);
    report.pageTitle = await page.title();
    report.browserOk = true;
    await ctx.close();
  } catch (e) {
    report.error = e.message;
  }

  log(report.browserOk ? 'INFO' : 'ERROR', '=== 初始化完成 ===', report);
  if (report.browserOk) {
    log('INFO', '下一步：双击运行 scripts\\login.bat 完成首次登录');
  }
  return { ok: report.browserOk, code: report.browserOk ? 'SETUP_OK' : 'SETUP_BROWSER_FAILED', ...report };
}

/** 环境自检：依赖 / 浏览器 / 登录态 / 签到状态（UI 或直连接口） */
async function doctor() {
  const report = {
    node: process.version,
    platform: process.platform,
    root: ROOT,
    account: ACCOUNT,
    profileDir: PROFILE_DIR,
    profileExists: fs.existsSync(PROFILE_DIR),
    ok: false,
  };

  let installedVer = null;
  try {
    installedVer = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'node_modules', 'playwright', 'package.json'), 'utf8')
    ).version;
  } catch (e) {}
  if (!installedVer) {
    report.playwright = false;
    report.hint = '运行 node scripts/signin.js setup';
    log('ERROR', '=== 环境自检 ===', report);
    return report;
  }
  report.playwright = true;
  report.playwrightVersion = installedVer;

  try {
    const ctx = await launchBrowser({ headless: true });
    const page = firstPage(ctx);
    await openApp(page);
    report.pageTitle = await page.title();
    report.appMounted = (await page.locator('#app > *').count()) > 0;
    const auth = await readAuthState(page);
    report.auth = publicAuth(auth);
    const opened = await openSigninModal(page);
    report.signinModal = opened;
    let statusOk = false;
    if (opened.ok) {
      report.statusSource = 'ui';
      const st = await readModalState(page);
      const errText = [st.errorTitle, st.errorDesc].filter(Boolean).join(' ');
      if (st.errorTitle) {
        report.modalError = errText;
        if (isAuthExpiredMessage(errText)) {
          report.auth = { ...report.auth, loggedIn: false, reason: 'AUTH_EXPIRED' };
        }
        await shoot(page, 'doctor-failed');
      } else {
        report.signedToday = !!(st.buttonDoneClass || st.buttonDisabled);
        report.buttonText = st.buttonText;
        // 必须有可识别的按钮/已签标记才算状态有效
        statusOk = !!(st.buttonText || st.buttonDoneClass || st.buttonDisabled);
      }
    } else if (auth.loggedIn) {
      // 弹窗不可用（入口隐藏）时走直连接口只读查询
      const direct = await readDirectStatus(page);
      report.statusSource = 'direct-api';
      if (direct.ok) {
        const d = direct.data || {};
        report.signedToday = String(d.isSent) === '1';
        report.rewardDate = d.rewardDate || null;
        statusOk = true;
      } else {
        report.directStatus = direct;
        if (direct.code === 'NOT_LOGGED_IN') {
          report.auth = { ...report.auth, loggedIn: false, reason: 'AUTH_EXPIRED' };
        }
        await shoot(page, 'doctor-failed');
      }
    }
    await ctx.close();
    report.browserOk = true;
    report.ok = !!(report.auth && report.auth.loggedIn && statusOk);
  } catch (e) {
    report.browserOk = false;
    report.ok = false;
    report.error = e.message;
  }
  return report;
}

const VALID_MODES = ['setup', 'login', 'check', 'signin', 'doctor', 'selftest'];

const HELP_TEXT = [
  '用法：node scripts/signin.js [setup|login|check|signin|doctor] [--account <id>]',
  '  setup   初始化：npm ci 安装锁定依赖 + 下载 Chromium + 自检',
  '  login   人工登录并校验签到链路（过期缓存会先清理以便重新登录）',
  '  check   只读查询今日签到状态（UI 弹窗不可用时走直连查询）',
  '  signin  执行签到（未指定命令时的默认行为）',
  '  doctor  环境自检：依赖 / 浏览器 / 登录态 / 今日签到状态',
  '选项：',
  '  -a, --account <id>   账户编号（默认 1；也可用环境变量 TDX_ACCOUNT；1-16 位字母/数字/下划线/短横线）',
  '  -h, --help           显示本帮助并退出',
  '退出码：0 成功/已签；1 失败；2 用法错误；3 跳过',
].join('\n');

async function main() {
  // 用法错误必须在任何副作用（建目录、启动浏览器、签到）之前拦截
  if (CLI.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  if (CLI.error) {
    // 用法错误直接写 stderr，不落日志、不创建目录、不启动浏览器
    console.error(`[ERROR] ${CLI.error}；使用 --help 查看用法`);
    process.exit(2);
  }
  const mode = CLI.mode === null ? 'signin' : CLI.mode;

  if (!VALID_MODES.includes(mode)) {
    console.error(`[ERROR] 未知命令：${CLI.mode}；可用命令：setup | login | check | signin | doctor`);
    process.exit(2);
  }

  ensureDirs();
  maintainArtifacts();

  if (mode === 'setup') {
    const r = await setup();
    process.exit(r.ok ? 0 : 1);
  }

  if (mode === 'login') {
    const r = await interactiveLogin();
    log(r.ok ? 'INFO' : 'ERROR', '=== login 结束 ===', r);
    process.exit(r.ok ? 0 : 1);
  }

  if (mode === 'doctor' || mode === 'selftest') {
    const r = await doctor();
    log(r.ok ? 'INFO' : 'ERROR', '=== 环境自检 ===', r);
    process.exit(r.ok ? 0 : 1);
  }

  const ctx = await launchBrowser({ headless: true });
  const page = firstPage(ctx);
  let result;
  try {
    await openApp(page);
    result = mode === 'check' ? await doCheck(page) : await doSignin(page);
  } catch (e) {
    result = { ok: false, code: 'EXCEPTION', error: e.message };
  } finally {
    await ctx.close().catch(() => {});
  }

  const exitCode = result.ok ? 0 : (result.skipped ? 3 : 1);
  log(result.ok ? 'INFO' : (result.skipped ? 'WARN' : 'ERROR'), `=== 任务结束（mode=${mode}）===`, result);
  process.exit(exitCode);
}

main().catch((e) => {
  log('ERROR', `脚本异常：${e && e.message}`, e && e.stack);
  process.exit(1);
});
