'use strict';

/**
 * 小米账号登录诊断探针（不依赖 Electron，命令行直接跑）。
 *
 * 用法：
 *   node scripts/probe-login.js            # 走完整扫码登录：拿二维码 → 等扫码 → 换 serviceToken → 拉设备列表
 *   node scripts/probe-login.js --resume  # 用本机已保存的 miToken 做恢复登录校验，不拉新二维码
 *
 * 脚本会把每一步的原始响应、Cookie、状态码打印出来，扫码完成后把整段输出贴回即可定位问题。
 * 敏感字段（passToken / serviceToken）只显示前缀和长度，不完整打印。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  MiAccount,
  MinaService,
  defaultTransport,
  ACCOUNT_BASE,
  MINA_BASE,
  MINA_BASE_ALT,
} = require('../src/mina');

const args = process.argv.slice(2);
const RESUME = args.includes('--resume');

/* ---------- 本地已存登录态（兼容 Electron 老数据目录） ---------- */
function loadStoredToken() {
  const candidates = [
    path.join(process.env.APPDATA || '', 'xiaomi-speaker-controller', 'config.json'),
    path.join(os.homedir(), '.config', 'xiaomi-speaker-controller', 'config.json'),
    path.join(__dirname, '..', 'config.json'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
        if (cfg.miToken) {
          console.log(`[probe] 读取已存登录态：${file}`);
          return cfg.miToken;
        }
      }
    } catch (_) { /* 忽略损坏配置 */ }
  }
  return {};
}

/* ---------- 脱敏 ---------- */
function mask(v) {
  if (!v) return '(空)';
  const s = String(v);
  return `${s.slice(0, 6)}…(长度 ${s.length})`;
}

function summaryToken(token) {
  const t = token || {};
  return {
    userId: t.userId || '(空)',
    cUserId: t.cUserId || '(空)',
    passToken: mask(t.passToken),
    deviceId: t.deviceId || '(空)',
    micoapi: t.micoapi
      ? { serviceToken: mask(t.micoapi.serviceToken), ssecurity: mask(t.micoapi.ssecurity) }
      : '(无 micoapi 会话)',
  };
}

/* ---------- 带日志的传输层 ---------- */
let step = 0;
function makeLoggingTransport() {
  return async (url, opts = {}) => {
    step += 1;
    const n = step;
    const cookies = opts.cookies || {};
    const cookieLine = Object.entries(cookies)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${k === 'passToken' || k === 'serviceToken' ? mask(v) : v}`)
      .join('; ');
    console.log(`\n[${n}] ${opts.method || 'GET'} ${url}`);
    if (cookieLine) console.log(`     Cookie: ${cookieLine}`);

    let res;
    try {
      res = await defaultTransport(url, opts);
    } catch (err) {
      console.log(`     ✗ 网络错误：${err.message}`);
      throw err;
    }

    const bodyText = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body || '');
    const setCookie = res.cookies || {};
    const setCookieLine = Object.entries(setCookie)
      .map(([k, v]) => `${k}=${k === 'serviceToken' ? mask(v) : v}`)
      .join('; ');
    console.log(`     ← HTTP ${res.status}${setCookieLine ? `｜Set-Cookie: ${setCookieLine}` : ''}`);
    const preview = bodyText.trim().slice(0, 600);
    if (preview) console.log(`     ← ${preview}`);
    return res;
  };
}

/* ---------- 主流程 ---------- */
async function main() {
  const stored = loadStoredToken();
  const transport = makeLoggingTransport();

  const account = new MiAccount({
    token: RESUME ? { ...stored } : {},
    transport,
    accountBase: ACCOUNT_BASE,
    onLog: (m) => console.log(`     · ${m}`),
  });

  if (RESUME) {
    console.log('\n=== 恢复登录态校验（serviceLogin） ===');
    await account.login('micoapi');
    console.log('\n✓ serviceLogin 通过，token 摘要：', JSON.stringify(summaryToken(account.token), null, 2));
  } else {
    console.log('\n=== 1. 获取登录二维码 ===');
    const start = await account.qrStart('micoapi');
    const image = await account.qrImage(start.qr);
    const qrFile = path.join(os.tmpdir(), 'xiaoai-probe-qr.txt');
    fs.writeFileSync(qrFile, image);
    console.log(`二维码图片（dataURL）已保存到：${qrFile}`);
    console.log(`二维码直链：${start.qr}`);
    console.log('请用米家 App 扫码并在手机上确认，脚本最多等待 5 分钟…');

    console.log('\n=== 2. 等待扫码确认（长轮询） ===');
    await account.qrWait({ deadlineMs: 5 * 60 * 1000 });

    console.log('\n=== 3. 换取登录凭据后的 token 摘要 ===');
    console.log(JSON.stringify(summaryToken(account.token), null, 2));
  }

  console.log('\n=== 4. 拉取设备列表（device_list） ===');
  const mina = new MinaService(account, { minaBase: MINA_BASE, minaFallback: MINA_BASE_ALT, onLog: (m) => console.log(`     · ${m}`) });
  const devices = await mina.devices();
  console.log(`\n✓ 设备列表返回 ${devices.length} 台：`);
  for (const d of devices) {
    console.log(`  - ${d.name || d.alias}（${d.hardware || d.model || '未知型号'}，presence=${d.presence || '?'}）`);
  }
}

main().catch((err) => {
  console.error(`\n✗ 诊断失败：${err.message}`);
  if (err.trail) console.error('  换票轨迹：', err.trail.join(' '));
  process.exit(1);
});
