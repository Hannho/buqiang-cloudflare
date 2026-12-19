// 補強證據審閱台 — Cloudflare Workers 版（由 buqiang_server.py v1.6.0-1216 移植）
//
// 身分：只認 Cloudflare Access 簽發的 JWT（Cf-Access-Jwt-Assertion 標頭），驗證簽章、發行者、受眾與期限；
//       名冊（D1 的 roster 表）外的帳號一律拒絕。本機開發（DEV_MODE=1 且連線網址為 localhost）才接受 X-Dev-User 標頭。
// 資料：D1 一個資料庫。分析資料表（judgments、segments、tparts…）由 scripts/build_import.py 整批替換；
//       研究者資料表（ann、jnote、added、roster…）永不被分析資料覆蓋。
// 系統更新：改由 GitHub 推送自動部署，不提供原本 Mac mini 的「系統更新」分頁。
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ADN, CIR, CRN, REL, STANCES, STATUSES, TN, TN_KEYS, TYPE_CODES, VIC, codeList, codebookRows, README_TXT } from './codes.js';
import { disagreeItems, finalRows, hiddenJkeys, loadNotes, manageState, now, plan, reliability, segJkey, segJkeyParse, sortStr } from './research.js';
import { ZipStream, buffered, csvGen, csvLine, writeXlsx } from './zip.js';

const VERSION = 'v1.7.0-1219';
const EMAIL_RX = /^[^\s@,;"<>]+@[^\s@,;"<>]+$/;

// ---------- 快取（每個 isolate 各自一份；匯入新資料後依 meta.stamp 自動重讀） ----------
const C = { stampAt: 0, stamp: null, payload: null, payloadStamp: null, D: null, DStamp: null, jwks: null, jwksUrl: null };

async function stamp(env) {
  if (Date.now() - C.stampAt > 30_000 || C.stamp === null) {
    const r = await env.DB.prepare("SELECT v FROM meta WHERE k='stamp'").first().catch(() => null);
    C.stamp = r ? r.v : '';
    C.stampAt = Date.now();
  }
  return C.stamp;
}

async function payload(env) {
  const s = await stamp(env);
  if (C.payloadStamp !== s || !C.payload) {
    const { results } = await env.DB.prepare('SELECT b64 FROM payload ORDER BY part').all();
    const bin = atob(results.map((r) => r.b64).join(''));
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    C.payload = u;
    C.payloadStamp = s;
  }
  return C.payload;
}

// data 對照表：J（裁判）、K（jkey→id）、S（模型段落）、byj（id→段落）
async function dmap(env) {
  const s = await stamp(env);
  if (C.DStamp !== s || !C.D) {
    const [j, sg] = await env.DB.batch([
      env.DB.prepare('SELECT id, jkey, title, date, court, level, cause, url FROM judgments ORDER BY id'),
      env.DB.prepare('SELECT seg, jid, st, len, stance, obj, types, ev, reason, text, src FROM segments ORDER BY rowid'), // 與原 data.db 的列順序相同
    ]);
    const J = new Map(), K = new Map(), S = new Map(), byj = new Map();
    for (const r of j.results) { J.set(r.id, r); K.set(r.jkey, r.id); }
    for (const r of sg.results) {
      S.set(r.seg, r);
      if (!byj.has(r.jid)) byj.set(r.jid, []);
      byj.get(r.jid).push(r.seg);
    }
    C.D = { J, K, S, byj };
    C.DStamp = s;
  }
  return C.D;
}

// ---------- 名冊 ----------
const ownersOf = (env) => new Set(String(env.OWNERS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));

async function roster(env) {
  const { results } = await env.DB.prepare('SELECT email, name, admin FROM roster').all();
  const people = new Map(), admins = new Set();
  for (const r of results) {
    const e = r.email.trim().toLowerCase();
    people.set(e, r.name || e);
    if (r.admin) admins.add(e);
  }
  // 系統擁有者一律是管理者，即使名冊裡沒有也能登入（第一次部署時用來建立名冊）
  for (const o of ownersOf(env)) {
    if (!people.has(o)) people.set(o, o);
    admins.add(o);
  }
  return { people, admins, owners: ownersOf(env) };
}

async function memberChange(env, u, d, R) {
  // 管理者：新增、改名、移除研究者；系統擁有者：另可設定或取消管理者、移除管理者。
  // 系統擁有者本人不能被移除或取消管理者；也不能移除自己。回傳 [訊息, 錯誤碼]；錯誤碼 0 表示成功。
  const { people, admins, owners } = R;
  const act = d.action;
  const email = String(d.email ?? '').trim().toLowerCase();
  const name = Array.from(String(d.name ?? '').trim()).slice(0, 60).join('');
  const owner = u.updater;
  const db = env.DB;
  if (!EMAIL_RX.test(email)) return ['email 格式不正確', 400];
  if (act === 'add') {
    if (people.has(email)) return ['名冊裡已有這個帳號', 409];
    const wantAdmin = !!d.admin;
    if (wantAdmin && !owner) return ['只有系統擁有者可以新增管理者', 403];
    await db.prepare('INSERT INTO roster(email, name, admin) VALUES(?,?,?)').bind(email, name || email, wantAdmin ? 1 : 0).run();
    return ['ok', 0];
  }
  if (!people.has(email)) return ['名冊裡沒有這個帳號', 404];
  const upsert = (nm, adm) => db.prepare('INSERT INTO roster(email, name, admin) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET name=excluded.name, admin=excluded.admin')
    .bind(email, nm, adm ? 1 : 0).run();
  if (act === 'rename') {
    if (!name) return ['請輸入姓名', 400];
    await upsert(name, admins.has(email));
  } else if (act === 'grant' || act === 'revoke') {
    if (!owner) return ['只有系統擁有者可以設定管理者', 403];
    if (act === 'revoke' && owners.has(email)) return ['系統擁有者一定是管理者，不能取消', 409];
    await upsert(people.get(email), act === 'grant');
  } else if (act === 'remove') {
    if (email === u.email) return ['不能移除自己', 409];
    if (owners.has(email)) return ['系統擁有者不能被移除', 409];
    if (admins.has(email) && !owner) return ['只有系統擁有者可以移除管理者', 403];
    await db.prepare('DELETE FROM roster WHERE email=?').bind(email).run();
  } else {
    return ['不明的操作', 400];
  }
  return ['ok', 0];
}

// ---------- 身分 ----------
async function accessEmail(request, env) {
  const url = new URL(request.url);
  if (env.DEV_MODE === '1' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    const e = request.headers.get('X-Dev-User') || env.DEV_USER || '';
    return e.trim().toLowerCase() || null;
  }
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  const team = String(env.ACCESS_TEAM_DOMAIN || '').replace(/\/+$/, '');
  if (!token || !team || !env.ACCESS_AUD) return null;
  const certs = team + '/cdn-cgi/access/certs';
  if (C.jwksUrl !== certs) { C.jwks = createRemoteJWKSet(new URL(certs)); C.jwksUrl = certs; }
  try {
    const { payload: p } = await jwtVerify(token, C.jwks, { issuer: team, audience: env.ACCESS_AUD, algorithms: ['RS256'] });
    return p.email ? String(p.email).trim().toLowerCase() : null;
  } catch (_) {
    return null;
  }
}

async function who(request, env) {
  const email = await accessEmail(request, env);
  const R = await roster(env);
  if (!email || !R.people.has(email)) return { u: null, email, R };
  return { u: { email, name: R.people.get(email), admin: R.admins.has(email), updater: R.owners.has(email) }, email, R };
}

// ---------- 回應 ----------
const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function json(obj, code = 200) {
  return new Response(JSON.stringify(obj), { status: code, headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' } });
}

function deny(email) {
  const safe = (email || '').replace(/</g, '');
  const msg = '<meta charset="utf-8"><body style="font:16px/1.7 sans-serif;padding:32px"><h2>無法使用補強證據審閱台</h2><p>' +
    (email ? `您的帳號（${safe}）不在研究者名冊中，請聯絡管理者加入。` : '請透過事務所的登入頁面（Cloudflare Access）開啟本頁。') + '</p></body>';
  return new Response(msg, { status: 403, headers: { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
}

const attach = (fn) => "attachment; filename*=UTF-8''" + encodeURIComponent(fn);
const today = () => now().slice(0, 10).replace(/-/g, '');

function download(body, ctype, fn) {
  return new Response(body, { headers: { ...BASE_HEADERS, 'Content-Type': ctype, 'Content-Disposition': attach(fn) } });
}

// 把字串產生器變成 UTF-8 的 ReadableStream
function textStream(gen) {
  const enc = new TextEncoder();
  const it = buffered(gen)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(ctrl) {
      const { done, value } = await it.next();
      if (done) ctrl.close();
      else ctrl.enqueue(enc.encode(value));
    },
  });
}

function zipResponse(ctx, fn, build) {
  const z = new ZipStream();
  ctx.waitUntil((async () => {
    try { await build(z); await z.finish(); } catch (e) { console.error('export error', e); await z.fail(e); }
  })());
  return download(z.readable, 'application/zip', fn);
}

// 跨站防護：所有寫入都要求自訂標頭，且 Origin 須與本站相同
function csrfBad(request) {
  if (request.headers.get('X-Buqiang') !== '1') return '請從審閱台頁面操作';
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      if (new URL(origin).host !== new URL(request.url).host) return '來源不符';
    } catch (_) {
      return '來源不符';
    }
  }
  return null;
}

async function readJson(request, limit) {
  const t = await request.text();
  if (new TextEncoder().encode(t).length > limit) throw new RangeError('too big');
  return t ? JSON.parse(t) : {};
}

const logStmt = (db, email, action, detail) => db.prepare('INSERT INTO log VALUES(?,?,?,?)').bind(now(), email, action, detail);
const cut = (s, n) => Array.from(String(s ?? '')).slice(0, n).join('');

// ---------- 路由 ----------
export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.error(e);
      return json({ error: '伺服器錯誤：' + (e && e.message ? e.message : e) }, 500);
    }
  },
};

function pathOnly(url) {
  let p = url.pathname;
  if (p === '/buqiang' || p.startsWith('/buqiang/')) p = p.slice('/buqiang'.length) || '/';
  return p;
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const p = pathOnly(url);
  const { u, email, R } = await who(request, env);
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (p === '/status') {
      const s = await stamp(env);
      return json({ version: VERSION, data_db: !!s, data_stamp: s || null, you: u ? u.email : null });
    }
    if (!u) return deny(email);
    if (p === '/' || p === '/index.html') {
      const r = await env.ASSETS.fetch(new Request(new URL('/', url)));
      return new Response(r.body, { status: r.status, headers: { ...BASE_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return getApi(p, url, request, env, ctx, u, R);
  }
  if (request.method === 'POST') {
    if (!u) return deny(email);
    const bad = csrfBad(request);
    if (bad) return json({ error: bad }, 403);
    if (p.startsWith('/api/admin/')) return json({ error: '雲端版沒有「系統更新」功能：請推送到 GitHub 部署' }, 404);
    if (p.startsWith('/api/manage/')) return managePost(p, request, env, u, R);
    return postApi(p, request, env, u);
  }
  return json({ error: 'method not allowed' }, 405);
}

async function getApi(p, url, request, env, ctx, u, R) {
  const db = env.DB;
  if (p === '/api/me') {
    return json({ email: u.email, name: u.name, admin: u.admin, updater: u.updater, cloud: true, version: VERSION, people: Object.fromEntries(R.people) });
  }
  if (p === '/api/admin/state') return json({ error: '雲端版沒有「系統更新」功能' }, 404);
  if (p === '/api/data') {
    const gz = await payload(env);
    return new Response(gz, {
      encodeBody: 'manual',
      headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' },
    });
  }
  if (p === '/api/text') {
    const jid = Number.parseInt(url.searchParams.get('id') ?? '-1', 10);
    if (!Number.isFinite(jid) || String(jid) !== String(url.searchParams.get('id') ?? '-1').trim()) return json({ error: '判決編號不正確' }, 400);
    const [t, cr, ad] = await db.batch([
      db.prepare('SELECT body FROM tparts WHERE jid=? ORDER BY part').bind(jid),
      db.prepare('SELECT st, len, code, sign FROM cred WHERE jid=? ORDER BY st').bind(jid),
      db.prepare('SELECT st, len, code, yn FROM adm WHERE jid=? ORDER BY st').bind(jid),
    ]);
    return json({
      body: t.results.map((r) => r.body).join(''),
      cr: cr.results.map((r) => [r.st, r.len, r.code, r.sign]),
      ad: ad.results.map((r) => [r.st, r.len, r.code, r.yn]),
    });
  }
  if (p === '/api/notes') {
    const [a, j, ad, ma, md, du] = await db.batch([
      db.prepare('SELECT * FROM ann ORDER BY rowid'),
      db.prepare('SELECT * FROM jnote ORDER BY rowid'),
      db.prepare('SELECT * FROM added WHERE removed=0 ORDER BY rowid'),
      db.prepare('SELECT jkey FROM assign WHERE email=? ORDER BY rowid').bind(u.email),
      db.prepare('SELECT jkey, at FROM jdone WHERE email=? ORDER BY rowid').bind(u.email),
      db.prepare('SELECT jkey FROM design WHERE k>=2'),
    ]);
    let ann = a.results, jn = j.results, add = ad.results;
    const mineA = ma.results.map((r) => r.jkey);
    const mineD = Object.fromEntries(md.results.map((r) => [r.jkey, r.at]));
    const dual = new Set(du.results.map((r) => r.jkey));
    const hid = u.admin ? new Set() : await hiddenJkeys(db, u.email);
    if (hid.size) { // 盲判：本人尚未完成的重複判讀判決，不給別人的判讀
      ann = ann.filter((x) => x.email === u.email || !hid.has(segJkeyParse(x.seg)));
      const mine = new Set(ann.filter((x) => x.email === u.email).map((x) => x.seg));
      add = add.filter((x) => !hid.has(x.jkey) || x.email === u.email || mine.has(x.seg));
      jn = jn.filter((x) => x.email === u.email || !hid.has(x.jkey));
    }
    return json({ ann, jnote: jn, added: add, work: { assigned: mineA, done: mineD, dual: mineA.filter((k) => dual.has(k)), blind: sortStr([...hid]) } });
  }
  if (p.startsWith('/api/manage/')) {
    if (!u.admin) return json({ error: '只有管理者可以使用' }, 403);
    const D = await dmap(env);
    if (p === '/api/manage/state') return json(await manageState(db, D, R.people, R.admins, R.owners));
    if (p === '/api/manage/reliability') {
      const r = reliability(await loadNotes(db), D);
      delete r.dis_segs;
      return json(r);
    }
    if (p === '/api/manage/disagree') return json({ items: await disagreeItems(db, D, R.people) });
    return json({ error: 'not found' }, 404);
  }
  if (p === '/api/export') return exportApi(url, env, ctx, u, R);
  return json({ error: 'not found' }, 404);
}

async function postApi(p, request, env, u) {
  const db = env.DB;
  let d;
  try {
    d = await readJson(request, 200000);
  } catch (e) {
    return e instanceof RangeError ? json({ error: '資料過大' }, 413) : json({ error: '資料格式錯誤' }, 400);
  }
  if (!d || typeof d !== 'object') return json({ error: '資料格式錯誤' }, 400);
  const at = now();
  if (p === '/api/ann') {
    const seg = cut(d.seg ?? '', 80);
    if (!seg) return json({ error: '缺少段落編號' }, 400);
    const status = d.status || '', stance = d.stance || '';
    if ((status && !STATUSES.includes(status)) || (stance && !STANCES.includes(stance))) return json({ error: '狀態不正確' }, 400);
    const types = sortStr([...new Set(String(d.types || '').split('').filter((t) => TYPE_CODES.has(t)))]).join('');
    const note = cut(d.note || '', 4000);
    const w = !(status || stance || types || note)
      ? db.prepare('DELETE FROM ann WHERE seg=? AND email=?').bind(seg, u.email)
      : db.prepare('INSERT OR REPLACE INTO ann VALUES(?,?,?,?,?,?,?)').bind(seg, u.email, status, stance, types, note, at);
    await db.batch([w, logStmt(db, u.email, 'ann', cut(JSON.stringify(d), 2000))]);
    return json({ ok: true, at });
  }
  if (p === '/api/jnote') {
    const jkey = cut(d.jkey ?? '', 120);
    const body = cut(d.body || '', 20000);
    if (!jkey) return json({ error: '缺少判決' }, 400);
    const w = body.trim()
      ? db.prepare('INSERT OR REPLACE INTO jnote VALUES(?,?,?,?)').bind(jkey, u.email, body, at)
      : db.prepare('DELETE FROM jnote WHERE jkey=? AND email=?').bind(jkey, u.email);
    await db.batch([w, logStmt(db, u.email, 'jnote', jkey)]);
    return json({ ok: true, at });
  }
  if (p === '/api/add') {
    const jkey = cut(d.jkey ?? '', 120);
    const st = Number(d.st), ln = Number(d.len);
    if (d.st === undefined || d.len === undefined || !Number.isFinite(st) || !Number.isFinite(ln)) return json({ error: '位置不正確' }, 400);
    const sti = Math.trunc(st), lni = Math.trunc(ln);
    const text = cut(d.text || '', 3000);
    const seg = `u|${jkey}|${sti}|${lni}`;
    await db.batch([
      db.prepare('INSERT OR REPLACE INTO added VALUES(?,?,?,?,?,?,?,0)').bind(seg, jkey, sti, lni, text, u.email, at),
      logStmt(db, u.email, 'add', seg),
    ]);
    return json({ ok: true, seg });
  }
  if (p === '/api/done') {
    const jkey = cut(d.jkey ?? '', 120);
    const j = await db.prepare('SELECT id FROM judgments WHERE jkey=?').bind(jkey).first();
    if (!j) return json({ error: '找不到判決' }, 404);
    const [ms, ads] = await db.batch([
      db.prepare('SELECT seg FROM segments WHERE jid=? ORDER BY rowid').bind(j.id),
      db.prepare('SELECT seg, email FROM added WHERE jkey=? AND removed=0 ORDER BY rowid').bind(jkey),
    ]);
    const model = ms.results.map((r) => r.seg);
    if (!d.done) {
      const segs = model.concat(ads.results.map((r) => r.seg));
      let adjN = 0;
      for (let i = 0; i < segs.length; i += 90) {
        const part = segs.slice(i, i + 90);
        const r = await db.prepare(`SELECT COUNT(*) AS n FROM adj WHERE seg IN (${part.map(() => '?').join(',')})`).bind(...part).first();
        adjN += r.n;
      }
      if (adjN) return json({ error: '本則已有管理者裁決，不能取消完成' }, 409);
      await db.batch([db.prepare('DELETE FROM jdone WHERE jkey=? AND email=?').bind(jkey, u.email), logStmt(db, u.email, 'undone', jkey)]);
      return json({ ok: true });
    }
    const hid = await hiddenJkeys(db, u.email);
    const mine = await db.prepare('SELECT seg, status FROM ann WHERE email=?').bind(u.email).all();
    const st = new Map(mine.results.map((r) => [r.seg, r.status]));
    const segs = model.slice();
    for (const r of ads.results) if (!hid.has(jkey) || r.email === u.email || st.has(r.seg)) segs.push(r.seg);
    const left = segs.filter((x) => !['ok', 'bad'].includes(st.get(x)));
    if (left.length) return json({ error: `還有 ${left.length} 段沒有按「確認」或「有誤」`, left }, 409);
    await db.batch([db.prepare('INSERT OR REPLACE INTO jdone VALUES(?,?,?)').bind(jkey, u.email, at), logStmt(db, u.email, 'done', jkey)]);
    return json({ ok: true, at });
  }
  if (p === '/api/remove') {
    const seg = String(d.seg ?? '');
    const r = await db.prepare('SELECT email FROM added WHERE seg=?').bind(seg).first();
    if (!r) return json({ error: '找不到該段落' }, 404);
    if (r.email !== u.email && !u.admin) return json({ error: '只能刪除自己新增的段落' }, 403);
    await db.batch([db.prepare('UPDATE added SET removed=1 WHERE seg=?').bind(seg), logStmt(db, u.email, 'remove', seg)]); // 不刪列，改標停用
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

async function managePost(p, request, env, u, R) {
  if (!u.admin) return json({ error: '只有管理者可以使用' }, 403);
  let d;
  try {
    d = await readJson(request, 200000);
  } catch (_) {
    return json({ error: '資料格式錯誤' }, 400);
  }
  const db = env.DB;
  if (p === '/api/manage/plan') {
    const coders = (Array.isArray(d.coders) ? d.coders : []).filter((e) => R.people.has(e));
    if (!coders.length) return json({ error: '請至少勾選一位研究生' }, 400);
    const ov0 = d.overlap === undefined ? 10 : Number(d.overlap);
    if (d.overlap === null || !Number.isFinite(ov0)) return json({ error: '重複比例不正確' }, 400);
    const ov = Math.max(0, Math.min(100, ov0));
    const scope = d.scope === 'all' ? 'all' : 'seg';
    const D = await dmap(env);
    const n = await plan(db, coders, ov, scope, !!d.reset, D, u.email);
    await logStmt(db, u.email, 'plan', cut(JSON.stringify(d), 2000)).run();
    return json({ ok: true, assigned: n, state: await manageState(db, D, R.people, R.admins, R.owners) });
  }
  if (p === '/api/manage/member') {
    const [msg, err] = await memberChange(env, u, d, R);
    await logStmt(db, u.email, 'member' + (err ? '-denied' : ''), cut(JSON.stringify(d), 500)).run();
    if (err) return json({ error: msg }, err);
    const R2 = await roster(env);
    return json({ ok: true, state: await manageState(db, await dmap(env), R2.people, R2.admins, R2.owners) });
  }
  if (p === '/api/manage/adj') {
    const seg = cut(d.seg ?? '', 200);
    if (!seg) return json({ error: '缺少段落' }, 400);
    let w;
    if (d.clear) {
      w = db.prepare('DELETE FROM adj WHERE seg=?').bind(seg);
    } else {
      const st = d.stance || '';
      if (!STANCES.includes(st)) return json({ error: '判定不正確' }, 400);
      const ty = st === 'X' ? '' : sortStr([...new Set(String(d.types || '').split('').filter((t) => TYPE_CODES.has(t)))]).join('');
      w = db.prepare('INSERT OR REPLACE INTO adj VALUES(?,?,?,?,?,?)').bind(seg, st, ty, cut(d.note || '', 2000), u.email, now());
    }
    await db.batch([w, logStmt(db, u.email, 'adj', cut(JSON.stringify(d), 2000))]);
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

// ---------- 匯出 ----------
async function exportApi(url, env, ctx, u, R) {
  const scope = url.searchParams.get('scope') || 'all';
  if (['research', 'fulltext', 'reliability'].includes(scope)) {
    if (!u.admin) return json({ error: '研究資料匯出只限管理者' }, 403);
    return exportResearch(scope, url.searchParams.get('fmt') || 'csv', env, ctx, R);
  }
  const db = env.DB;
  const D = await dmap(env);
  const [a, ad, j] = await db.batch([
    db.prepare('SELECT * FROM ann ORDER BY seg, email'),
    db.prepare('SELECT * FROM added WHERE removed=0'),
    db.prepare('SELECT * FROM jnote ORDER BY jkey, email'),
  ]);
  let ann = a.results, jn = j.results;
  const add = new Map(ad.results.map((r) => [r.seg, r]));
  const hid = u.admin ? new Set() : await hiddenJkeys(db, u.email);
  if (hid.size) { // 盲判中的判決，不匯出別人的判讀
    ann = ann.filter((x) => x.email === u.email || !hid.has(segJkeyParse(x.seg)));
    jn = jn.filter((x) => x.email === u.email || !hid.has(x.jkey));
  }
  const people = R.people;
  const SN = { ok: '已確認', bad: '有誤', todo: '待定' };
  const KN = { Y: '肯認', N: '否定', Q: '指摘原審未審酌', X: '非補強段落（剔除）' };
  const JK = (k) => { const id = D.K.get(k); return id === undefined ? null : D.J.get(id); };
  let head, rows, name;
  if (scope === 'jmeta') {
    const [m, l] = await db.batch([db.prepare('SELECT * FROM jmeta ORDER BY jid'), db.prepare('SELECT child, parent FROM links ORDER BY child, parent')]);
    const P = new Map();
    for (const r of l.results) { if (!P.has(r.child)) P.set(r.child, []); P.get(r.child).push(r.parent); }
    const RES = { G: '有罪', A: '無罪', M: '部分有罪部分無罪', R: '撤銷發回', Z: '程序或其他' };
    const CHG = { S: '結論相同', C: '結論改變', R: '發回', '-': '第一審或不明' };
    head = ['裁判字號', '裁判日期', '法院', '判決結果', '相對前一審', '被害人年齡', '關係', '情境', '無罪或發回理由', '欠缺或被否定的補強',
      '指述憑信性因素', '證據能力', '前審（已收錄者）', '司法院連結'];
    const M = new Map(m.results.map((r) => [r.jid, r]));
    rows = (function* () {
      for (const id of [...D.J.keys()].sort((x, y) => x - y)) {
        const r = D.J.get(id), x = M.get(id);
        if (!x) continue;
        yield [r.title, r.date, r.court, RES[x.res] ?? x.res, CHG[x.chg] ?? x.chg, VIC[x.vic] ?? x.vic, REL[x.rel] ?? x.rel,
          String(x.cir || '').split('').map((c) => CIR[c] ?? c).join('、'), x.why, String(x.miss || '').split('').map((c) => TN[c] ?? c).join('、'),
          codeList(x.cred, CRN, { '+': '提高', '-': '降低' }), codeList(x.adm, ADN, { Y: '有', N: '無' }),
          (P.get(id) || []).filter((q) => D.J.has(q)).map((q) => D.J.get(q).title).join('；'), r.url];
      }
    })();
    name = '全文標註';
  } else if (scope === 'jnote') {
    head = ['裁判字號', '裁判日期', '研究者', '筆記', '更新時間', '司法院連結'];
    rows = jn.map((n) => { const r = JK(n.jkey); return [n.jkey, r ? r.date : '', people.get(n.email) ?? n.email, n.body, n.at, r ? r.url : '']; });
    name = '判決筆記';
  } else {
    head = ['研究者', '確認狀態', '研究者判定', '研究者證據類型', '研究者備註', '更新時間',
      '裁判字號', '裁判日期', '法院', '模型判定', '補強對象', '模型證據類型', '證據內容', '理由要旨', '段落原文', '來源', '司法院連結'];
    rows = (function* () {
      for (const x of ann) {
        if (scope === 'mine' && x.email !== u.email) continue;
        const s = D.S.get(x.seg);
        let r, row;
        if (s) {
          r = D.J.get(s.jid);
          row = [KN[s.stance] ?? s.stance, s.obj, s.types, s.ev, s.reason, s.text, '分析'];
        } else if (add.has(x.seg)) {
          const y = add.get(x.seg);
          r = JK(y.jkey);
          row = ['', '', '', '', '', y.text, '研究者新增'];
        } else continue;
        yield [people.get(x.email) ?? x.email, SN[x.status] ?? '', KN[x.stance] ?? '', x.types, x.note, x.at,
          r ? r.title : '', r ? r.date : '', r ? r.court : ''].concat(row, [r ? r.url : '']);
      }
    })();
    name = '補強證據標註';
  }
  return download(textStream(csvGen(head, rows)), 'text/csv; charset=utf-8', `${name}_${today()}.csv`);
}

// 依 rowid 分頁讀取大表，逐列產生
async function* paged(db, sql, size = 4000) {
  let last = 0;
  for (;;) {
    const { results } = await db.prepare(sql + ' WHERE rowid>? ORDER BY rowid LIMIT ?').bind(last, size).all();
    if (!results.length) return;
    for (const r of results) yield r;
    last = results[results.length - 1].rid;
  }
}

const safeName = (s) => Array.from(String(s).replace(/ /g, '').replace(/[^\p{L}\p{N}_\u3400-\u9fff\uf900-\ufaff-]/gu, '')).slice(0, 80).join('');

async function researchTables(env, R) {
  // 研究資料各表：[{name, head, rows}]；大表的 rows 為逐列產生器
  const db = env.DB;
  const D = await dmap(env);
  const N = await loadNotes(db);
  const nm = (e) => R.people.get(e) ?? e;
  const F = finalRows(N, D);
  const [m, l, ci] = await db.batch([
    db.prepare('SELECT * FROM jmeta'),
    db.prepare('SELECT child, parent FROM links ORDER BY child, parent'),
    db.prepare('SELECT jid, ckey, kind, bq FROM cites ORDER BY rowid'),
  ]);
  const M = new Map(m.results.map((r) => [r.jid, r]));
  const links = l.results.map((r) => [r.child, r.parent]);
  const par = new Map();
  for (const [ch, p] of links) { if (!par.has(ch)) par.set(ch, []); par.get(ch).push(p); }
  // 先算各判決的彙總（判決表在段落表之前，需要先有這些數字）
  const agg = new Map();
  const g0 = () => ({ n: 0, fixed: 0, Y: new Set(), N: new Set() });
  for (const f of F) {
    const jid = D.K.get(f.jkey);
    if (jid === undefined) continue;
    if (!agg.has(jid)) agg.set(jid, g0());
    const g = agg.get(jid);
    if (f.final) {
      if (f.final[0] === 'Y' || f.final[0] === 'Q') for (const t of f.final[1]) g.Y.add(t);
      else if (f.final[0] === 'N') for (const t of f.final[1]) g.N.add(t);
    }
    g.n++;
    if (['裁決', '兩人一致', '單人確認'].includes(f.src)) g.fixed++;
  }
  const maxc = Math.max(2, ...F.map((f) => f.coders.length));
  const segHead = ['段落編號', '判決編號', '裁判字號', '起點', '長度', '來源', '段落原文', '補強對象', '證據內容', '理由要旨', '模型判定', '模型類型'];
  for (let i = 1; i <= maxc; i++) segHead.push(`判讀者${i}`, `判讀者${i}判定`, `判讀者${i}類型`, `判讀者${i}備註`);
  segHead.push('最終判定', '最終類型', '最終來源', '裁決備註', '裁決者');
  const segRows = function* () {
    for (const f of F) {
      const jid = D.K.get(f.jkey);
      const s = D.S.get(f.seg), a = N.added.get(f.seg);
      const [st, ln] = s ? [s.st, s.len] : [a.st, a.len];
      const row = [f.seg, jid ?? null, jid !== undefined ? D.J.get(jid).title : f.jkey, st, ln, s ? s.src : 'u', s ? s.text : a.text,
        s ? s.obj : '', s ? s.ev : '', s ? s.reason : '', s ? s.stance : '', s ? s.types || '' : ''];
      for (let i = 0; i < maxc; i++) {
        if (i < f.coders.length) { const [e, x, t, note] = f.coders[i]; row.push(nm(e), x, t, note); } else row.push('', '', '', '');
      }
      const x = N.adj.get(f.seg);
      row.push(f.final ? f.final[0] : '', f.final ? f.final[1] : '', f.src, x ? x.note || '' : '', x ? nm(x.email) : '');
      yield row;
    }
  };
  const TT = TN_KEYS.filter((t) => t !== 'Z').concat(['Z']);
  const jhead = ['判決編號', '裁判字號', '裁判日期', '法院', '審級', '案由', '判決結果', '相對前審', '被害人年齡', '雙方關係', '情境', '無罪或發回理由', '欠缺或被否定的補強',
    '分配人數', '完成人數', '段落數', '已定案段落數'].concat(TT.map((t) => '肯認_' + t), TT.map((t) => '否定_' + t), ['前審判決編號', '司法院連結']);
  const jRows = function* () {
    for (const jid of [...D.J.keys()].sort((x, y) => x - y)) {
      const j = D.J.get(jid), x = M.get(jid) || {};
      const g = agg.get(jid) || g0();
      yield [jid, j.title, j.date, j.court, j.level, j.cause, x.res ?? '', x.chg ?? '', x.vic ?? '', x.rel ?? '', x.cir ?? '', x.why ?? '', x.miss ?? '',
        (N.assign.get(j.jkey) || []).length, (N.done.get(j.jkey) || new Map()).size, g.n, g.fixed]
        .concat(TT.map((t) => (g.Y.has(t) ? 1 : 0)), TT.map((t) => (g.N.has(t) ? 1 : 0)), [(par.get(jid) || []).join(';'), j.url]);
    }
  };
  const raw = function* () {
    for (const seg of sortStr([...N.ann.keys()])) {
      const es = N.ann.get(seg);
      const jk = segJkey(seg, D, N.added);
      for (const e of sortStr([...es.keys()])) {
        const a = es.get(e);
        yield [seg, jk === null ? null : D.K.get(jk) ?? null, nm(e), a.status || '', a.stance || '', a.types || '', a.note || '', a.at || ''];
      }
    }
  };
  async function* credRows() {
    for await (const r of paged(db, 'SELECT rowid AS rid, jid, st, len, code, sign, x FROM cred')) yield [r.jid, r.st, r.len, r.code, r.sign, r.x];
  }
  async function* admRows() {
    for await (const r of paged(db, 'SELECT rowid AS rid, jid, st, len, code, yn, x FROM adm')) yield [r.jid, r.st, r.len, r.code, r.yn, r.x];
  }
  const Rl = reliability(N, D);
  const rrows = [['重複判讀且兩人皆完成的判決', Rl.rulings, '', ''], ['判定（四類）', Rl.stance.n, Rl.stance.agree, Rl.stance.kappa]]
    .concat(Rl.types.map((t) => ['證據類型：' + t.name, t.n, t.agree, t.kappa]),
      [['新增段落：兩人都標出', Rl.added.both, '', ''], ['新增段落：只有判讀者1標出', Rl.added.a_only, '', ''],
        ['新增段落：只有判讀者2標出', Rl.added.b_only, '', ''], ['不一致段落數', Rl.disagree, '', '']]);
  return {
    N, D, R: Rl, tables: [
      { name: '判決', head: jhead, rows: jRows() },
      { name: '段落', head: segHead, rows: segRows() },
      { name: '原始標註', head: ['段落編號', '判決編號', '研究者', '確認狀態', '改判定', '改類型', '備註', '更新時間'], rows: raw() },
      { name: '憑信性', head: ['判決編號', '起點', '長度', '因素', '方向', '原文'], rows: credRows() },
      { name: '證據能力', head: ['判決編號', '起點', '長度', '證據', '結論', '原文'], rows: admRows() },
      { name: '審級鏈', head: ['本審判決編號', '前審判決編號'], rows: links },
      { name: '先例引用', head: ['判決編號', '先例', '種類', '補強語境'], rows: ci.results.map((r) => [r.jid, r.ckey, r.kind, r.bq]) },
      { name: '代碼表', head: ['欄位', '代碼', '意義'], rows: codebookRows() },
      { name: '一致性', head: ['項目', '比較數', '一致率', "Cohen's Kappa"], rows: rrows },
    ],
  };
}

async function exportResearch(scope, fmt, env, ctx, R) {
  const day = today();
  const db = env.DB;
  if (scope === 'fulltext') {
    const D = await dmap(env);
    return zipResponse(ctx, `判決全文_${day}.zip`, async (z) => {
      await z.add('說明.txt', '每則判決一個文字檔，檔名開頭為判決編號（與研究資料各表的「判決編號」對應）。\n檔案開頭四行為裁判字號、裁判日期、法院、司法院連結，空一行後為全文。\n');
      const ids = [...D.J.keys()].sort((x, y) => x - y);
      let cur = null, parts = [];
      const flush = async () => {
        const j = D.J.get(cur);
        if (j) {
          await z.add(`判決全文/${String(cur).padStart(5, '0')}_${safeName(j.title)}.txt`,
            `裁判字號：${j.title}\n裁判日期：${j.date}\n法院：${j.court}\n司法院連結：${j.url}\n\n${parts.join('')}`);
        }
      };
      // 依判決編號分批讀全文（每批 150 則，避免單次查詢結果過大）
      for (let i = 0; i < ids.length; i += 150) {
        const lo = ids[i], hi = ids[Math.min(i + 149, ids.length - 1)];
        const { results } = await db.prepare('SELECT jid, part, body FROM tparts WHERE jid BETWEEN ? AND ? ORDER BY jid, part').bind(lo, hi).all();
        for (const r of results) {
          if (r.jid !== cur) { if (cur !== null) await flush(); cur = r.jid; parts = []; }
          parts.push(r.body);
        }
      }
      if (cur !== null) await flush();
    });
  }
  const T = await researchTables(env, R);
  if (scope === 'reliability') {
    const t = T.tables.find((x) => x.name === '一致性');
    const items = await disagreeItems(db, T.D, R.people, T.N, T.R);
    const rows = t.rows.map((r) => r.slice()).concat([[], ['不一致段落', '', '', ''], ['段落編號', '裁判字號', '判讀者', '判定｜類型｜備註', '裁決']]);
    for (const it of items) {
      for (const c of it.coders) {
        rows.push([it.seg, it.title, c.name, `${c.stance}｜${c.types}｜${c.note}`, it.adj ? `${it.adj.stance}｜${it.adj.types}` : '']);
      }
    }
    let s = '\ufeff' + csvLine(t.head);
    for (const r of rows) s += csvLine(r);
    return download(s, 'text/csv; charset=utf-8', `一致性報告_${day}.csv`);
  }
  if (fmt === 'xlsx') {
    const z = new ZipStream();
    ctx.waitUntil((async () => {
      try { await writeXlsx(z, T.tables); await z.finish(); } catch (e) { console.error('xlsx error', e); await z.fail(e); }
    })());
    return download(z.readable, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `研究資料_${day}.xlsx`);
  }
  const dv = await db.prepare("SELECT v FROM meta WHERE k='version'").first();
  return zipResponse(ctx, `研究資料_${day}.zip`, async (z) => {
    await z.add('說明.txt', README_TXT(now(), VERSION, dv ? dv.v : ''));
    for (const t of T.tables) await z.add(`${t.name}.csv`, buffered(csvGen(t.head, t.rows)));
  });
}
