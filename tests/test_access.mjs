// Cloudflare Access 身分驗證測試：在本機架一個假的 Access 金鑰端點，以真的 RS256 簽章測試各種情況。
// 用法（專案根目錄）：node tests/test_access.mjs
// 前置：本機 D1 已建立（npm run db:migrate:local），名冊有 admin@x.tw（tests/run_local.sh 會建立）
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import http from 'node:http';
import { spawn } from 'node:child_process';

const TEAM_PORT = 9911, PORT = 8792;
const TEAM = `http://127.0.0.1:${TEAM_PORT}`;
const AUD = 'test-aud-0123456789';
const fails = [];
const check = (name, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) fails.push(name); };

const good = await generateKeyPair('RS256');
const evil = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const certs = http.createServer((req, res) => {
  if (req.url === '/cdn-cgi/access/certs') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk], public_cert: { kid: 'k1', cert: '' }, public_certs: [{ kid: 'k1', cert: '' }] }));
  } else { res.writeHead(404); res.end(); }
}).listen(TEAM_PORT, '127.0.0.1');

const sign = (claims, key = good.privateKey, opt = {}) => new SignJWT({ email: 'admin@x.tw', ...claims })
  .setProtectedHeader({ alg: 'RS256', kid: opt.kid || 'k1' })
  .setIssuer(opt.iss || TEAM).setAudience(opt.aud || [AUD])
  .setIssuedAt().setExpirationTime(opt.exp || '1h').sign(key);

const dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1',
  '--var', 'DEV_MODE:0', '--var', `ACCESS_TEAM_DOMAIN:${TEAM}`, '--var', `ACCESS_AUD:${AUD}`, '--var', 'OWNERS:admin@x.tw'],
{ env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' }, stdio: 'ignore', detached: true });

const B = `http://127.0.0.1:${PORT}`;
async function req(path, headers = {}) {
  const r = await fetch(B + path, { headers });
  return [r.status, await r.text()];
}
try {
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(B + '/status')).ok) break; } catch (_) { /* 還沒起來 */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const tok = await sign({});
  let [c, b] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': tok });
  check('有效的 Access 憑證可登入', c === 200 && JSON.parse(b).email === 'admin@x.tw');
  [c] = await req('/', { 'Cf-Access-Jwt-Assertion': tok });
  check('有效憑證可開網頁', c === 200);
  [c] = await req('/api/me');
  check('沒有憑證拒絕', c === 403);
  [c] = await req('/api/me', { 'X-Dev-User': 'admin@x.tw' });
  check('正式模式忽略 X-Dev-User（無法冒充）', c === 403);
  [c] = await req('/api/me', { 'Tailscale-User-Login': 'admin@x.tw' });
  check('正式模式忽略 Tailscale 標頭', c === 403);
  [c] = await req('/api/data', { 'Cf-Access-Jwt-Assertion': await sign({}, evil.privateKey) });
  check('別把金鑰簽的憑證拒絕（偽造）', c === 403);
  [c] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': await sign({}, good.privateKey, { aud: ['other-app'] }) });
  check('其他 Access 應用程式的憑證拒絕（aud 不符）', c === 403);
  [c] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': await sign({}, good.privateKey, { iss: 'https://evil.cloudflareaccess.com' }) });
  check('其他團隊簽發的憑證拒絕（iss 不符）', c === 403);
  [c] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': await sign({}, good.privateKey, { exp: Math.floor(Date.now() / 1000) - 60 }) });
  check('過期憑證拒絕', c === 403);
  const t2 = tok.split('.'); t2[1] = Buffer.from(JSON.stringify({ email: 'r1@x.tw', aud: [AUD], iss: TEAM, exp: 9999999999 })).toString('base64url');
  [c] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': t2.join('.') });
  check('竄改內容的憑證拒絕', c === 403);
  [c, b] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': await sign({ email: 'stranger@gmail.com' }) });
  check('名冊外的帳號拒絕並說明', c === 403 && b.includes('不在研究者名冊中'));
  [c, b] = await req('/api/me', { 'Cf-Access-Jwt-Assertion': await sign({ email: 'ADMIN@X.TW' }) });
  check('email 大小寫不影響', c === 200 && JSON.parse(b).email === 'admin@x.tw');
  [c] = await req('/status');
  check('/status 不需登入', c === 200);
} finally {
  try { process.kill(-dev.pid); } catch (_) { /* ignore */ }
  certs.close();
}
console.log(fails.length ? '失敗：' + fails.join('、') : '全部通過');
process.exit(fails.length ? 1 : 0);
