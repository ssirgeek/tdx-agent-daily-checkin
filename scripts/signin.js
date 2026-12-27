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

// ---------- 多账户支持 ----------
// 账户 1（默认）沿用历史 profile 与日志，保证向后兼容；
// 账户 N 使用 .browser-profile-<id> 与 logs/signin-<id>.log，两个账户的登录态物理隔离。
// 非法的 --account 值不再静默回退，由 main() 报错退出，避免签错账户。
function parseAccountArg(argv) {
  let raw;
  let provided = false;
  for (let i = 2; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--account' || a === '-a') {
      raw = argv[i + 1];
      provided = true;
      i++;
      continue;
    }
    if (a.startsWith('--account=')) {
      raw = a.slice('--account='.length);
      provided = true;
    }
  }
  if (!provided && process.env.TDX_ACCOUNT !== undefined && String(process.env.TDX_ACCOUNT).trim() !== '') {
    raw = process.env.TDX_ACCOUNT;
    provided = true;
  }
  if (!provided) return { account: '1', error: null };
  const s = String(raw == null ? '' : raw).trim();
  if (/^[A-Za-z0-9_-]{1,16}$/.test(s)) return { account: s, error: null };
  return { account: null, error: raw == null ? '(missing value)' : String(raw) };
}
/** 取第一个非选项参数作为 mode；--account 的值需跳过；未提供时返回 null（默认 signin） */
function parseModeArg(argv) {
  for (let i = 2; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--account' || a === '-a') { i++; continue; }
    if (a.startsWith('-')) { continue; }
    return a.toLowerCase();
  }
  return null;
}

const ACCOUNT_PARSED = parseAccountArg(process.argv);
const ACCOUNT_ERROR = ACCOUNT_PARSED.error;
const ACCOUNT = ACCOUNT_PARSED.account || '1';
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

/** 日志轮转（>5MB 改名为 .old）+ 失败截图过期清理（保留 14 天）：避免无限增长，也限制可能含账号信息的截图留存 */
function maintainArtifacts() {
  try {
    for (const f of fs.readdirSync(LOG_DIR)) {
      if (!/^signin(-[A-Za-z0-9_-]+)?\.log$/.test(f)) continue;
      const p = path.join(LOG_DIR, f);
      const st = fs.statSync(p);
      if (st.isFile() && st.size > LOG_MAX_BYTES) {
        const old = p + '.old';
        if (fs.existsSync(old)) fs.unlinkSync(old);
        fs.renameSync(p, old);
      }
    }
  } catch (e) {}
  try {
    const cutoff = Date.now() - SHOT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(SHOT_DIR)) {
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
      return {
        loggedIn: !!(tdxid && token),
        tdxid,
        hasToken: !!token,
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
        const err = new Error(res.ErrorInfo || ('ErrorCode=' + res.ErrorCode));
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
    try { after = pickRow(await callWithTimeout(() => callTql(TQL_STATUS, [{}]))); } catch (e) {}

    if (claimErr && /已领取|已签到/.test(claimErr)) {
      return { ok: true, code: 'ALREADY_SIGNED_API', before, after, claimErr };
    }
    if (claimErr) return { ok: false, code: 'DIRECT_API_CLAIM_FAILED', error: claimErr, before, after };
    if (after && String(after.isSent) === '1') return { ok: true, code: 'SIGNED_API', claim: claimRow, before, after };
    return { ok: false, code: 'DIRECT_API_UNCONFIRMED', claim: claimRow, before, after };
  }).catch((e) => ({ ok: false, code: 'DIRECT_API_EVAL_ERROR', error: e.message }));

  if (r && !r.ok && (r.code === 'DIRECT_API_STATUS_FAILED' || r.code === 'DIRECT_API_CLAIM_FAILED') && isAuthExpiredMessage(r.error || '')) {
    return { ...r, authExpired: true, code: 'NOT_LOGGED_IN' };
  }
  return r;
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
    return { ...r, authExpired: true, code: 'NOT_LOGGED_IN' };
  }
  return r;
}

/**
 * 打开签到弹窗。
 * 入口在不同页面版本中位置不同（侧边栏 / 设置面板），故按多策略依次尝试。
 */
async function openSigninModal(page) {
  // 策略 1（实测主路径）：点开左下角用户菜单 .user-details，再点「每日签到」菜单项
  const userEntry = page.locator('.user-details').first();
  if ((await userEntry.count().catch(() => 0)) > 0) {
    await userEntry.click();
    await page.waitForTimeout(2000);

    // 菜单里的每日签到项：文案「每日签到」+ 右侧状态（已签到 / 未签到）
    const menuItem = page
      .locator('.user-menu-sign-label, [class*="user-menu"] [class*="sign"]')
      .first();
    const hasMenuItem = (await menuItem.count().catch(() => 0)) > 0;

    if (hasMenuItem) {
      await menuItem.click();
      await page.waitForSelector('.sign-modal', { timeout: 15000 }).catch(() => {});
      return { ok: (await page.locator('.sign-modal').count()) > 0, via: 'user-menu' };
    }
    await page.keyboard.press('Escape').catch(() => {});
  }

  // 策略 2：直接找可见的「每日签到」按钮（其他页面版本）
  const direct = page.locator('button:has-text("每日签到")').first();
  if ((await direct.count().catch(() => 0)) > 0 && (await direct.isVisible().catch(() => false))) {
    await direct.click();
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

  // 已签到：按钮 disabled 或带 done 类
  if (before.buttonDisabled || before.buttonDoneClass) {
    return { ok: true, code: 'ALREADY_SIGNED', state: before };
  }

  // 弹窗报错（登录态失效 / 网络异常）
  if (before.errorTitle) {
    const shot = await shoot(page, 'modal-error');
    return { ok: false, code: 'MODAL_ERROR_STATE', state: before, shot };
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

/** 首次人工登录 */
async function interactiveLogin() {
  ensureDirs();
  log('INFO', '=== 首次登录流程启动（浏览器窗口将保持打开）===');
  log('INFO', '请在弹出的浏览器中完成通达信账号登录（手机号 + 短信验证码）');
  log('INFO', '登录成功后本窗口会自动检测并保存登录态，无需手动确认');

  const ctx = await launchBrowser({ headless: false });
  const page = firstPage(ctx);

  try {
    await openApp(page);

    log('INFO', '等待登录完成（最长 10 分钟）...');
    const deadline = Date.now() + 10 * 60 * 1000;
    let last = null;
    let done = false;

    while (Date.now() < deadline) {
      await page.waitForTimeout(5000);
      const state = await readAuthState(page);
      const safeState = publicAuth(state);
      if (JSON.stringify(safeState) !== JSON.stringify(last)) {
        log('INFO', '登录态变化', safeState);
        last = safeState;
      }
      if (state.loggedIn) {
        done = true;
        break;
      }
    }

    if (!done) {
      await shoot(page, 'login-timeout');
      log('ERROR', '登录超时或未检测到登录态');
      return { ok: false, code: 'LOGIN_TIMEOUT', last };
    }

    // 登录后立即验证签到链路可用（check 支持 UI 与直连接口两种状态查询）
    log('INFO', '登录成功，开始验证签到链路...');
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
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'playwright', 'package.json'), 'utf8'));
    installedVer = pkg.version || null;
  } catch (e) {}
  let pinnedVer = null;
  try {
    pinnedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).dependencies.playwright || null;
  } catch (e) {}

  if (!installedVer || (pinnedVer && installedVer !== pinnedVer)) {
    log('INFO', `未安装 playwright 或版本与 package.json 不一致（当前 ${installedVer || '无'}，锁定 ${pinnedVer || '未知'}），按 package-lock.json 执行 npm ci（可能需要几分钟）...`);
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
      report.signedToday = !!(st.buttonDoneClass || st.buttonDisabled);
      report.buttonText = st.buttonText;
      statusOk = true;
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

async function main() {
  const rawMode = parseModeArg(process.argv);
  const mode = rawMode === null ? 'signin' : rawMode;

  if (!VALID_MODES.includes(mode)) {
    log('ERROR', `未知命令：${rawMode}；可用命令：setup | login | check | signin | doctor`);
    process.exit(2);
  }
  if (ACCOUNT_ERROR !== null) {
    log('ERROR', `无效的 --account 值：${ACCOUNT_ERROR}（只允许 1-16 位字母、数字、下划线、短横线）`);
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
