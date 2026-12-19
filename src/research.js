// 研究分工、盲判、一致性、裁決、研究資料（逐一對照原伺服器 buqiang_server.py 的同名函式移植）
//
// 分配：管理者勾選研究生與重複比例，系統把「有補強段落的判決」（或全部判決）平均分給研究生；
//       重複比例內的判決分給兩人各自判讀（design.k=2），其餘一人（k=1）。重新分配時保留已完成與已動手的判決。
// 盲判：k=2 的判決，在本人按「本則完成」前，看不到其他人的標註、新增段落與判決筆記（伺服器端過濾）。
// 最終值：管理者裁決 > 兩人一致 > 單人確認 > 模型（未確認）；兩人不一致且未裁決者標「待裁決」。
import { STANCE_X, TN, TN_KEYS } from './codes.js';

// ---------- 小工具 ----------
export function now() {
  // 台北時間 YYYY-MM-DD HH:MM:SS（與原本 Mac mini 的紀錄格式相同）
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const sortStr = (arr) => arr.slice().sort(cmp);

// Python 的 round()：.5 取偶數
export function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

// 可重現的亂數（mulberry32）。注意：與 Python random 的抽選結果不同，但同一份輸入每次結果相同。
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// 段落編號 → 判決 jkey。模型段落為「jkey|起點|長度」，研究者新增為「u|jkey|起點|長度」。
export function segJkeyParse(seg) {
  const p = String(seg).split('|');
  return p[0] === 'u' ? p[1] : p[0];
}

// ---------- 讀取 ----------
export async function loadNotes(db) {
  const [ann, added, design, assign, done, adj] = await db.batch([
    db.prepare('SELECT * FROM ann ORDER BY rowid'),
    db.prepare('SELECT * FROM added WHERE removed=0 ORDER BY rowid'),
    db.prepare('SELECT jkey, k FROM design ORDER BY rowid'),
    db.prepare('SELECT jkey, email FROM assign ORDER BY rowid'),
    db.prepare('SELECT jkey, email, at FROM jdone ORDER BY rowid'),
    db.prepare('SELECT * FROM adj ORDER BY rowid'),
  ]);
  const N = { ann: new Map(), added: new Map(), adders: new Map(), design: new Map(), assign: new Map(), done: new Map(), adj: new Map() };
  for (const r of ann.results) {
    if (!N.ann.has(r.seg)) N.ann.set(r.seg, new Map());
    N.ann.get(r.seg).set(r.email, r);
  }
  for (const r of added.results) N.added.set(r.seg, r);
  // 同一段文字被兩人各自新增時，added 只留一列；有判讀紀錄者都視為新增者之一
  for (const [seg, a] of N.added) N.adders.set(seg, new Set([...(N.ann.get(seg)?.keys() || []), a.email]));
  for (const r of design.results) N.design.set(r.jkey, r.k);
  for (const r of assign.results) {
    if (!N.assign.has(r.jkey)) N.assign.set(r.jkey, []);
    N.assign.get(r.jkey).push(r.email);
  }
  for (const r of done.results) {
    if (!N.done.has(r.jkey)) N.done.set(r.jkey, new Map());
    N.done.get(r.jkey).set(r.email, r.at);
  }
  for (const r of adj.results) N.adj.set(r.seg, r);
  return N;
}

export function segJkey(seg, D, added) {
  const s = D.S.get(seg);
  if (s) return D.J.get(s.jid).jkey;
  const a = added.get(seg);
  return a ? a.jkey : null;
}

export async function hiddenJkeys(db, email) {
  // 本人被分配、需兩人判讀、且本人尚未完成的判決：看不到別人的判讀
  const r = await db.prepare(`SELECT a.jkey FROM assign a JOIN design d ON d.jkey=a.jkey
      WHERE a.email=? AND d.k>=2 AND NOT EXISTS (SELECT 1 FROM jdone x WHERE x.jkey=a.jkey AND x.email=a.email)`).bind(email).raw();
  return new Set(r.map((x) => x[0]));
}

function rulingSegs(D, jkey, added) {
  const jid = D.K.get(jkey);
  const out = jid !== undefined ? [...(D.byj.get(jid) || [])] : [];
  for (const a of added.values()) if (a.jkey === jkey) out.push(a.seg);
  return out;
}

function eff(seg, a, D) {
  // 某位判讀者對段落的判讀值（判定、類型）；沒改就沿用模型值
  const m = D.S.get(seg);
  const ms = m ? m.stance : 'U', mt = m ? m.types || '' : '';
  const st = (a.stance || '') || ms;
  const ty = (a.types || '') || mt;
  return [st, st === STANCE_X ? '' : ty];
}

function codersOf(jkey, N, D) {
  // 本則的判讀者：有分配者取「已分配且已完成」；沒分配者取有確認／有誤標註的人
  if (N.assign.has(jkey)) {
    const dn = N.done.get(jkey) || new Map();
    return sortStr(N.assign.get(jkey).filter((e) => dn.has(e)));
  }
  const es = new Set();
  const jid = D.K.get(jkey);
  for (const seg of jid !== undefined ? D.byj.get(jid) || [] : []) {
    for (const [e, a] of N.ann.get(seg) || []) if (a.status === 'ok' || a.status === 'bad') es.add(e);
  }
  for (const [seg, a] of N.added) {
    if (a.jkey === jkey) for (const [e, x] of N.ann.get(seg) || []) if (x.status === 'ok' || x.status === 'bad') es.add(e);
  }
  return sortStr([...es]);
}

function coderValue(seg, email, N, D) {
  // 判讀者對段落的值；新增段落而此人沒標出，視為「非補強段落」。沒有判讀回傳 null
  const a = N.ann.get(seg)?.get(email);
  if (a && (a.status === 'ok' || a.status === 'bad')) return eff(seg, a, D);
  if (N.added.has(seg) && !(N.adders.get(seg) || new Set()).has(email)) return [STANCE_X, ''];
  return null;
}

export function finalRows(N, D) {
  const jkeys = new Set(D.K.keys());
  for (const a of N.added.values()) jkeys.add(a.jkey);
  const out = [];
  for (const jkey of sortStr([...jkeys])) {
    const segs = rulingSegs(D, jkey, N.added);
    if (!segs.length) continue;
    const cs = codersOf(jkey, N, D);
    for (const seg of segs) {
      const vals = [];
      for (const e of cs) {
        const v = coderValue(seg, e, N, D);
        if (v) {
          const a = N.ann.get(seg)?.get(e) || {};
          vals.push([e, v[0], v[1], a.note || '', a.status || '']);
        }
      }
      const m = D.S.get(seg);
      let fin, src;
      if (N.adj.has(seg)) {
        const x = N.adj.get(seg);
        fin = [x.stance, x.types || '']; src = '裁決';
      } else if (vals.length >= 2) {
        const same = new Set(vals.map((v) => v[1] + '\u0000' + v[2])).size === 1;
        if (same) { fin = [vals[0][1], vals[0][2]]; src = '兩人一致'; } else { fin = null; src = '待裁決'; }
      } else if (vals.length === 1) {
        fin = [vals[0][1], vals[0][2]]; src = '單人確認';
      } else if (m) {
        fin = [m.stance, m.types || '']; src = '模型（未確認）';
      } else {
        const a = N.ann.get(seg)?.values().next().value;
        fin = a ? eff(seg, a, D) : ['U', '']; src = '研究者新增（未完成）';
      }
      out.push({ seg, jkey, coders: vals, final: fin, src });
    }
  }
  return out;
}

function kappa(pairs) {
  // Cohen's Kappa；pairs 為 [[甲, 乙]]。回傳 [n, 一致率, kappa]
  const n = pairs.length;
  if (!n) return [0, null, null];
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const ca = new Map(), cb = new Map();
  for (const [a, b] of pairs) {
    ca.set(a, (ca.get(a) || 0) + 1);
    cb.set(b, (cb.get(b) || 0) + 1);
  }
  let pe = 0;
  for (const k of new Set([...ca.keys(), ...cb.keys()])) pe += (ca.get(k) || 0) * (cb.get(k) || 0);
  pe /= n * n;
  return [n, po, pe >= 1 ? null : (po - pe) / (1 - pe)];
}

export function reliability(N, D) {
  // 兩人都完成的重複判讀判決：判定（四類）與各證據類型（有／無）的一致率與 Kappa；新增段落各自標出的情形
  const st = [], ty = new Map(), add = { both: 0, a_only: 0, b_only: 0 }, dis = [];
  let rul = 0;
  for (const [jkey, k] of N.design) {
    const cs = codersOf(jkey, N, D);
    if (k < 2 || cs.length < 2) continue;
    const [a, b] = cs;
    rul++;
    for (const seg of rulingSegs(D, jkey, N.added)) {
      const va = coderValue(seg, a, N, D), vb = coderValue(seg, b, N, D);
      if (!va || !vb) continue;
      if (N.added.has(seg)) {
        const ia = va[0] !== STANCE_X, ib = vb[0] !== STANCE_X;
        add[ia && ib ? 'both' : ia ? 'a_only' : 'b_only']++;
        if (!(ia && ib)) { dis.push(seg); continue; }
      }
      st.push([va[0], vb[0]]);
      if (va[0] !== STANCE_X && vb[0] !== STANCE_X) {
        for (const t of TN_KEYS) {
          if (!ty.has(t)) ty.set(t, []);
          ty.get(t).push([va[1].includes(t), vb[1].includes(t)]);
        }
      }
      if (va[0] !== vb[0] || va[1] !== vb[1]) dis.push(seg);
    }
  }
  const [n, po, kp] = kappa(st);
  const types = [];
  for (const t of sortStr([...ty.keys()])) {
    const pr = ty.get(t);
    if (pr.some(([x, y]) => x || y)) {
      const [m, p, k_] = kappa(pr);
      types.push({ code: t, name: TN[t], n: m, pos: pr.filter(([x, y]) => x || y).length, agree: p, kappa: k_ });
    }
  }
  return { rulings: rul, stance: { n, agree: po, kappa: kp }, types, added: add, disagree: dis.length, dis_segs: dis };
}

// ---------- 分配 ----------
async function kvGet(db, k, dflt = null) {
  const r = await db.prepare('SELECT v FROM kv WHERE k=?').bind(k).first();
  return r ? JSON.parse(r.v) : dflt;
}
const kvSet = (db, k, v) => db.prepare('INSERT OR REPLACE INTO kv VALUES(?,?)').bind(k, JSON.stringify(v));

// 多列 INSERT，每條最多 100 個參數（D1 限制）
function bulkInsert(db, sql, cols, rows) {
  const per = Math.floor(100 / cols);
  const out = [];
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    const ph = part.map(() => '(' + Array(cols).fill('?').join(',') + ')').join(',');
    out.push(db.prepare(sql + ' VALUES' + ph).bind(...part.flat()));
  }
  return out;
}

export async function plan(db, coders, overlap, scope, reset, D, by) {
  // 產生或更新分配。保留：已完成者、仍在名單內且已動手者。其餘名額依負載平均分配。
  const N = await loadNotes(db);
  const stmts = [];
  if (reset || !N.design.size) {
    const elig = sortStr([...D.J.keys()].filter((i) => scope === 'all' || (D.byj.get(i) || []).length).map((i) => D.J.get(i).jkey));
    const rnd = rng(20261212);
    let dual = new Set();
    if (overlap > 0 && coders.length >= 2) {
      const pool = elig.slice();
      const k = pyRound((elig.length * overlap) / 100.0);
      // 部分 Fisher–Yates：抽出 k 則不重複的判決
      for (let i = 0; i < k; i++) {
        const j = i + Math.floor(rnd() * (pool.length - i));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      dual = new Set(pool.slice(0, k));
    }
    stmts.push(db.prepare('DELETE FROM design'));
    stmts.push(...bulkInsert(db, 'INSERT INTO design(jkey, k)', 2, elig.map((j) => [j, dual.has(j) ? 2 : 1])));
    stmts.push(kvSet(db, 'plan', { overlap, scope, at: now(), by }));
    N.design = new Map(elig.map((j) => [j, dual.has(j) ? 2 : 1]));
  } else {
    const p = (await kvGet(db, 'plan', {})) || {};
    Object.assign(p, { updated: now(), by });
    stmts.push(kvSet(db, 'plan', p));
  }
  const touched = new Map();
  for (const [seg, es] of N.ann) {
    const jk = segJkey(seg, D, N.added);
    if (!touched.has(jk)) touched.set(jk, new Set());
    for (const e of es.keys()) touched.get(jk).add(e);
  }
  const keep = new Map();
  for (const [jk, es] of N.assign) {
    for (const e of es) {
      if ((N.done.get(jk) || new Map()).has(e) || (coders.includes(e) && (touched.get(jk) || new Set()).has(e))) {
        if (!keep.has(jk)) keep.set(jk, []);
        keep.get(jk).push(e);
      }
    }
  }
  const load = new Map(coders.map((e) => [e, 0]));
  for (const es of keep.values()) for (const e of es) if (load.has(e)) load.set(e, load.get(e) + 1);
  const at = now();
  const rows = [];
  for (const [jk, es] of keep) for (const e of es) rows.push([jk, e, at]);
  const rnd = rng(N.design.size);
  const order = shuffle(sortStr([...N.design.keys()]), rnd);
  order.sort((a, b) => N.design.get(b) - N.design.get(a)); // 先排兩人判讀的，比較容易平均（穩定排序）
  for (const jk of order) {
    const kept = keep.get(jk) || [];
    const need = N.design.get(jk) - kept.length;
    const cand = coders.filter((e) => !kept.includes(e));
    for (let i = 0; i < Math.max(0, need); i++) {
      if (!cand.length) break;
      let best = cand[0];
      for (const x of cand) {
        const lx = load.get(x), lb = load.get(best);
        if (lx < lb || (lx === lb && x < best)) best = x;
      }
      cand.splice(cand.indexOf(best), 1);
      load.set(best, load.get(best) + 1);
      rows.push([jk, best, at]);
    }
  }
  stmts.push(db.prepare('DELETE FROM assign'));
  stmts.push(...bulkInsert(db, 'INSERT OR REPLACE INTO assign(jkey, email, at)', 3, rows));
  stmts.push(kvSet(db, 'coders', coders));
  await db.batch(stmts); // 一次交易寫入
  return rows.length;
}

export async function manageState(db, D, people, admins, owners) {
  const N = await loadNotes(db);
  const st = new Map();
  for (const [jk, es] of N.assign) {
    for (const e of es) {
      if (!st.has(e)) st.set(e, { email: e, name: people.get(e) ?? e, assigned: 0, done: 0, dual: 0, dual_done: 0 });
      const s = st.get(e);
      s.assigned++;
      const d = (N.done.get(jk) || new Map()).has(e) ? 1 : 0;
      s.done += d;
      if ((N.design.get(jk) ?? 1) >= 2) { s.dual++; s.dual_done += d; }
    }
  }
  let dualBoth = 0;
  for (const [jk, k] of N.design) {
    if (k >= 2 && (N.assign.get(jk) || []).filter((e) => (N.done.get(jk) || new Map()).has(e)).length >= 2) dualBoth++;
  }
  const work = new Map();
  for (const es of N.assign.values()) for (const e of es) work.set(e, (work.get(e) || 0) + 1);
  const members = [...people.entries()]
    .sort((a, b) => (admins.has(a[0]) === admins.has(b[0]) ? cmp(a[1], b[1]) : admins.has(a[0]) ? -1 : 1))
    .map(([e, n]) => ({ email: e, name: n, admin: admins.has(e), owner: owners.has(e), assigned: work.get(e) || 0 }));
  let dualN = 0;
  for (const k of N.design.values()) if (k >= 2) dualN++;
  return {
    plan: await kvGet(db, 'plan', null), coders: await kvGet(db, 'coders', []), members,
    progress: [...st.values()].sort((a, b) => cmp(a.name, b.name)), design_n: N.design.size,
    design_dual: dualN, dual_both: dualBoth, adj_n: N.adj.size,
  };
}

export async function disagreeItems(db, D, people, N = null, R = null) {
  N = N || (await loadNotes(db));
  R = R || reliability(N, D);
  const items = [];
  for (const seg of R.dis_segs) {
    const jk = segJkey(seg, D, N.added);
    const cs = codersOf(jk, N, D).slice(0, 2);
    const m = D.S.get(seg);
    const jid = D.K.get(jk);
    const txt = m ? m.text : N.added.get(seg).text;
    const vals = cs.map((e) => {
      const v = coderValue(seg, e, N, D);
      const a = N.ann.get(seg)?.get(e) || {};
      return { email: e, name: people.get(e) ?? e, stance: v[0], types: v[1], note: a.note || '', status: a.status || '' };
    });
    items.push({
      seg, jid: jid ?? null, title: jid !== undefined ? D.J.get(jid).title : jk, text: Array.from(txt || '').slice(0, 1200).join(''),
      model: m ? { stance: m.stance, types: m.types || '' } : null, src: m ? m.src : 'u', coders: vals, adj: N.adj.get(seg) || null,
    });
  }
  // 未裁決的排前面，再依裁判字號（穩定排序，與原伺服器相同）
  items.sort((a, b) => ((a.adj !== null) - (b.adj !== null)) || cmp(a.title, b.title));
  return items;
}
