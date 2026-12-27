// 纯函数回归测试：登录过期文案识别、代理环境变量解析（无需 Playwright/网络）
// 运行：node tests/unit.test.js  或  npm test
const assert = require('assert');
const path = require('path');
const mod = require(path.join(__dirname, '..', 'scripts', 'signin.js'));
const { isAuthExpiredMessage, parseProxyString, resolveProxyConfig } = mod;

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS  ' + name);
  } catch (e) {
    failed++;
    console.log('FAIL  ' + name + ' -> ' + (e && e.message));
  }
}

// ---- isAuthExpiredMessage ----
// 实测：站点未登录返回 ErrorCode=-1、文案「账号未登陆，功能禁止调用」（用“登陆”不是“登录”）
const shouldMatch = [
  '账号未登陆，功能禁止调用',
  'ErrorCode=-1: 账号未登陆，功能禁止调用',
  'ErrorCode=-5162',
  '登录过期,请重新登录',
  '登陆已失效',
  '登录失效，请重新登录',
  'Token expired',
  'not logged in',
];
for (const msg of shouldMatch) {
  check('认作登录过期/未登录: ' + msg, () => assert.strictEqual(isAuthExpiredMessage(msg), true));
}

const shouldNotMatch = [
  '今天已领取',
  '网络超时',
  'TQL_TIMEOUT',
  '账号已登陆',
  '参数错误',
  '',
];
for (const msg of shouldNotMatch) {
  check('不误判为登录过期: ' + (msg || '(empty)'), () => assert.strictEqual(isAuthExpiredMessage(msg), false));
}

// ---- parseProxyString ----
check('http 代理（无认证）', () =>
  assert.deepStrictEqual(parseProxyString('http://127.0.0.1:7890'), { server: 'http://127.0.0.1:7890' })
);
check('http 代理（带 URL 编码认证）', () =>
  assert.deepStrictEqual(parseProxyString('http://user:pa%40ss@proxy.local:8080'), {
    server: 'http://proxy.local:8080',
    username: 'user',
    password: 'pa@ss',
  })
);
check('socks5 代理', () =>
  assert.deepStrictEqual(parseProxyString('socks5://127.0.0.1:1080'), { server: 'socks5://127.0.0.1:1080' })
);
check('缺协议默认 http', () =>
  assert.deepStrictEqual(parseProxyString('127.0.0.1:8888'), { server: 'http://127.0.0.1:8888' })
);
check('不支持的协议返回 null', () => assert.strictEqual(parseProxyString('ftp://x:21'), null));
check('空值返回 null', () => assert.strictEqual(parseProxyString(''), null));

// ---- resolveProxyConfig 优先级 ----
const KEYS = ['TDX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
const backup = {};
for (const k of KEYS) {
  backup[k] = process.env[k];
  delete process.env[k];
}
try {
  check('无代理环境变量返回 null', () => assert.strictEqual(resolveProxyConfig(), null));
  check('TDX_PROXY 优先于 HTTPS_PROXY', () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1111';
    process.env.TDX_PROXY = 'socks5://127.0.0.1:2222';
    assert.deepStrictEqual(resolveProxyConfig(), { server: 'socks5://127.0.0.1:2222' });
  });
  check('无 TDX_PROXY 时回退 HTTPS_PROXY', () => {
    delete process.env.TDX_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1111';
    assert.deepStrictEqual(resolveProxyConfig(), { server: 'http://127.0.0.1:1111' });
  });
} finally {
  for (const k of KEYS) {
    if (backup[k] === undefined) delete process.env[k];
    else process.env[k] = backup[k];
  }
}

console.log(failed === 0 ? '\nALL UNIT TESTS PASSED' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
