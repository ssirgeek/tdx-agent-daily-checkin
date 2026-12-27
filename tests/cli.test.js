// CLI 参数校验的回归测试：不依赖 Playwright / 网络，只验证“错误参数绝不进入签到流程”
// 运行：node tests/cli.test.js  或  npm test
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'scripts', 'signin.js');

function run(args, extraEnv) {
  return spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
    env: Object.assign({}, process.env, extraEnv || {}),
  });
}

const cases = [
  { name: '--help 打印用法并退出 0', args: ['--help'], code: 0, out: /用法：node scripts\/signin\.js/ },
  { name: '-h 打印用法并退出 0', args: ['-h'], code: 0, out: /--account <id>/ },
  { name: '未知长选项 --bogus 退出 2', args: ['--bogus'], code: 2 },
  { name: '未知短选项 -x 退出 2', args: ['-x'], code: 2 },
  { name: '未知命令 chek 退出 2', args: ['chek'], code: 2 },
  { name: '多余位置参数 signin check 退出 2', args: ['signin', 'check'], code: 2 },
  { name: '--account 缺值退出 2', args: ['check', '--account'], code: 2 },
  { name: '--account 空值退出 2', args: ['check', '--account', ''], code: 2 },
  { name: '--account 非法字符退出 2', args: ['check', '--account', 'bad!'], code: 2 },
  { name: '环境变量 TDX_ACCOUNT 非法退出 2', args: ['check'], env: { TDX_ACCOUNT: 'bad!' }, code: 2 },
  { name: '--account=2 --help 仍退出 0', args: ['--account=2', '--help'], code: 0 },
  { name: '--help --bogus 与顺序无关退出 2', args: ['--help', '--bogus'], code: 2 },
  { name: '--bogus --help 退出 2', args: ['--bogus', '--help'], code: 2 },
  { name: '重复 --account=2 --account=3 退出 2', args: ['check', '--account=2', '--account=3'], code: 2 },
  { name: '重复 --account 2 --account 3 退出 2', args: ['check', '--account', '2', '--account', '3'], code: 2 },
  { name: '--account check 被当作漏写账户号退出 2', args: ['--account', 'check'], code: 2 },
  { name: 'check --account check 同样拒绝命令名作账户 退出 2', args: ['check', '--account', 'check'], code: 2 },
];

let failed = 0;
for (const c of cases) {
  const r = run(c.args, c.env);
  let ok = r.status === c.code;
  if (ok && c.out && !c.out.test(String(r.stdout || '') + String(r.stderr || ''))) ok = false;
  if (ok) {
    console.log('PASS  ' + c.name);
  } else {
    failed++;
    console.log('FAIL  ' + c.name + ' -> exit=' + r.status + ' (expect ' + c.code + ')');
    if (r.stderr) console.log('      stderr: ' + String(r.stderr).split('\n')[0]);
  }
}
console.log(failed === 0 ? `\nALL ${cases.length} PASSED` : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
