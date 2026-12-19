#!/usr/bin/env python3
"""把 data.db（分析資料）轉成可匯入 Cloudflare D1 的 SQL 檔。

用法：python3 scripts/build_import.py <data.db> [輸出資料夾，預設 build/]
產出：build/data-001.sql、data-002.sql …（依序匯入；第一個檔會先刪除並重建分析資料表）

只動分析資料表（judgments、segments、jmeta、cred、adm、links、cites、tparts、meta、payload）；
研究者的標註、名冊、分配（ann、jnote、added、roster…）不受影響。

為了符合 D1 的限制：
  - 每條 SQL 不超過 100KB：多列 INSERT 以約 90KB 為上限；判決全文切成多段存在 tparts。
  - Worker 記憶體 128MB：前端一次載入的資料包（/api/data）在這裡先算好、gzip、base64 分段存在 payload；
    憑信性、證據能力的原文片段先截好存在 cred.x、adm.x，匯出研究資料時不必讀全文。
只用 Python 標準函式庫。
"""
import base64, datetime, gzip, json, os, re, sqlite3, sys

MAX_STMT = 90_000          # 每條 SQL 的位元組上限（D1 上限 100KB，留餘裕）
PART_BYTES = 80_000        # 判決全文每段的位元組上限
FILE_BYTES = 95_000_000    # 每個輸出檔約 95MB
B64_CHUNK = 88_000         # 資料包每段 base64 字元數

DATA_TABLES = ['judgments', 'segments', 'jmeta', 'cred', 'adm', 'links', 'cites', 'tparts', 'meta', 'payload']
SCHEMA = '''
CREATE TABLE judgments(id INTEGER PRIMARY KEY, jkey TEXT UNIQUE, title TEXT, date TEXT, court TEXT, level TEXT, cause TEXT, zhuwen TEXT, url TEXT, pdf TEXT, has_text INTEGER);
CREATE TABLE segments(seg TEXT PRIMARY KEY, jid INTEGER, st INTEGER, len INTEGER, stance TEXT, obj TEXT, types TEXT, ev TEXT, reason TEXT, text TEXT, src TEXT);
CREATE INDEX segments_j ON segments(jid);
CREATE TABLE jmeta(jid INTEGER PRIMARY KEY, res TEXT, chg TEXT, vic TEXT, rel TEXT, cir TEXT, why TEXT, miss TEXT, cred TEXT, adm TEXT);
CREATE TABLE cred(jid INTEGER, st INTEGER, len INTEGER, code TEXT, sign TEXT, x TEXT);
CREATE INDEX cred_j ON cred(jid);
CREATE TABLE adm(jid INTEGER, st INTEGER, len INTEGER, code TEXT, yn TEXT, x TEXT);
CREATE INDEX adm_j ON adm(jid);
CREATE TABLE links(child INTEGER, parent INTEGER, how TEXT, PRIMARY KEY(child, parent));
CREATE TABLE cites(jid INTEGER, ckey TEXT, kind TEXT, bq INTEGER);
CREATE TABLE tparts(jid INTEGER, part INTEGER, body TEXT, PRIMARY KEY(jid, part));
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE payload(part INTEGER PRIMARY KEY, b64 TEXT);
'''


def lit(v):
    if v is None:
        return 'NULL'
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace('\x00', '').replace("'", "''") + "'"


def payload(c):
    """與原伺服器 data_payload() 相同的資料包（judgments＋segments＋meta＋全文標註＋審級鏈＋先例引用）。"""
    meta = {r[0]: r[1] for r in c.execute('SELECT k, v FROM meta')}
    js = [list(r) for r in c.execute('SELECT id, jkey, title, date, court, level, cause, zhuwen, url, pdf, has_text FROM judgments ORDER BY id')]
    ss = [list(r) for r in c.execute('SELECT seg, jid, st, len, stance, obj, types, ev, reason, text, src FROM segments ORDER BY jid, st')]
    has = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    ms = [list(r) for r in c.execute('SELECT jid, res, chg, vic, rel, cir, why, miss, cred, adm FROM jmeta ORDER BY jid')] if 'jmeta' in has else []
    ln = [list(r) for r in c.execute('SELECT child, parent FROM links')] if 'links' in has else []
    cn, ci = [], []
    if 'cites' in has:
        idx, sup = {}, {}
        for jid, title in c.execute("SELECT id, title FROM judgments WHERE level='最高法院'"):
            sup[re.sub(r'\s', '', title).replace('台', '臺').replace('刑事判決', '').replace('刑事裁定', '').replace('刑事', '')] = jid
        for jid, k, kind, bq in c.execute('SELECT jid, ckey, kind, bq FROM cites ORDER BY ckey'):
            if k not in idx:
                idx[k] = len(cn)
                cn.append([k, kind, sup.get(k, -1)])
            ci.append([jid, idx[k], bq])
    body = json.dumps({'meta': meta, 'j': js, 's': ss, 'm': ms, 'ln': ln, 'cn': cn, 'ci': ci}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return gzip.compress(body, 6, mtime=0)


def split_text(s):
    """依 UTF-8 位元組切段，不切斷字元。"""
    out, cur, n = [], [], 0
    for ch in s:
        b = len(ch.encode('utf-8'))
        if n + b > PART_BYTES:
            out.append(''.join(cur)); cur, n = [], 0
        cur.append(ch); n += b
    if cur or not out:
        out.append(''.join(cur))
    return out


class Out:
    def __init__(self, d):
        self.d, self.i, self.f, self.n, self.files = d, 0, None, 0, []
        self.new()

    def new(self):
        if self.f:
            self.f.close()
        self.i += 1
        p = os.path.join(self.d, 'data-%03d.sql' % self.i)
        self.files.append(p)
        self.f, self.n = open(p, 'w', encoding='utf-8'), 0

    def write(self, s):
        b = len(s.encode('utf-8'))
        if self.n + b > FILE_BYTES and self.n:
            self.new()
        self.f.write(s); self.n += b

    def close(self):
        self.f.close()


def inserts(out, table, cols, rows):
    head = 'INSERT INTO %s(%s) VALUES' % (table, ','.join(cols))
    buf, size, cnt = [], len(head), 0
    for r in rows:
        v = '(' + ','.join(lit(x) for x in r) + ')'
        vb = len(v.encode('utf-8')) + 1
        if buf and size + vb > MAX_STMT:
            out.write(head + ','.join(buf) + ';\n'); buf, size = [], len(head)
        buf.append(v); size += vb; cnt += 1
    if buf:
        out.write(head + ','.join(buf) + ';\n')
    return cnt


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = sys.argv[1]
    dst = sys.argv[2] if len(sys.argv) > 2 else 'build'
    os.makedirs(dst, exist_ok=True)
    for f in os.listdir(dst):
        if re.match(r'data-\d+\.sql$', f):
            os.remove(os.path.join(dst, f))
    c = sqlite3.connect('file:%s?mode=ro' % src, uri=True)
    has = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    out = Out(dst)
    out.write(''.join('DROP TABLE IF EXISTS %s;\n' % t for t in DATA_TABLES) + SCHEMA)
    n = {}
    n['judgments'] = inserts(out, 'judgments', ['id', 'jkey', 'title', 'date', 'court', 'level', 'cause', 'zhuwen', 'url', 'pdf', 'has_text'],
                             c.execute('SELECT id, jkey, title, date, court, level, cause, zhuwen, url, pdf, has_text FROM judgments ORDER BY id'))
    n['segments'] = inserts(out, 'segments', ['seg', 'jid', 'st', 'len', 'stance', 'obj', 'types', 'ev', 'reason', 'text', 'src'],
                            c.execute('SELECT seg, jid, st, len, stance, obj, types, ev, reason, text, src FROM segments ORDER BY rowid'))  # 保留原本的列順序
    if 'jmeta' in has:
        n['jmeta'] = inserts(out, 'jmeta', ['jid', 'res', 'chg', 'vic', 'rel', 'cir', 'why', 'miss', 'cred', 'adm'],
                             c.execute('SELECT jid, res, chg, vic, rel, cir, why, miss, cred, adm FROM jmeta ORDER BY jid'))
    if 'links' in has:
        n['links'] = inserts(out, 'links', ['child', 'parent', 'how'], c.execute('SELECT child, parent, how FROM links ORDER BY child, parent'))
    if 'cites' in has:
        n['cites'] = inserts(out, 'cites', ['jid', 'ckey', 'kind', 'bq'], c.execute('SELECT jid, ckey, kind, bq FROM cites ORDER BY jid'))
    # 判決全文：切段；順便截出憑信性、證據能力的原文片段（Python 字元位置，與原伺服器相同）
    cred = {}
    adm = {}
    if 'cred' in has:
        for r in c.execute('SELECT jid, st, len, code, sign FROM cred ORDER BY jid, st'):
            cred.setdefault(r[0], []).append(list(r))
    if 'adm' in has:
        for r in c.execute('SELECT jid, st, len, code, yn FROM adm ORDER BY jid, st'):
            adm.setdefault(r[0], []).append(list(r))
    crows, arows, parts, longest = [], [], 0, 0

    def tp():
        nonlocal parts, longest
        for jid, body in c.execute('SELECT jid, body FROM texts ORDER BY jid'):
            body = body or ''
            for r in cred.get(jid, []):
                crows.append(r + [body[r[1]:r[1] + r[2]]])
            for r in adm.get(jid, []):
                arows.append(r + [body[r[1]:r[1] + r[2]]])
            ps = split_text(body)
            longest = max(longest, len(ps))
            for i, p in enumerate(ps):
                parts += 1
                yield (jid, i, p)
    n['texts'] = inserts(out, 'tparts', ['jid', 'part', 'body'], tp())
    n['cred'] = inserts(out, 'cred', ['jid', 'st', 'len', 'code', 'sign', 'x'], crows)
    n['adm'] = inserts(out, 'adm', ['jid', 'st', 'len', 'code', 'yn', 'x'], arows)
    meta = {r[0]: r[1] for r in c.execute('SELECT k, v FROM meta')}
    stamp = datetime.datetime.now().strftime('%Y%m%d%H%M%S')
    small = {k: v for k, v in meta.items() if len(str(v).encode('utf-8')) < 2000}
    small['stamp'] = stamp
    inserts(out, 'meta', ['k', 'v'], sorted(small.items()))
    gz = payload(c)
    b64 = base64.b64encode(gz).decode('ascii')
    chunks = [b64[i:i + B64_CHUNK] for i in range(0, len(b64), B64_CHUNK)]
    for i, ch in enumerate(chunks):
        out.write("INSERT INTO payload(part, b64) VALUES(%d,'%s');\n" % (i, ch))
    out.close()
    print('資料版本 %s（匯入批次 %s）' % (meta.get('version', '?'), stamp))
    print('判決 %d、段落 %d、全文標註 %d、審級連結 %d、先例引用 %d、憑信性 %d、證據能力 %d' % (
        n['judgments'], n['segments'], n.get('jmeta', 0), n.get('links', 0), n.get('cites', 0), n['cred'], n['adm']))
    print('判決全文切成 %d 段（最長一則 %d 段）；資料包 gzip %.1f MB、%d 段' % (parts, longest, len(gz) / 1e6, len(chunks)))
    for p in out.files:
        print('  %s  %.1f MB' % (p, os.path.getsize(p) / 1e6))


if __name__ == '__main__':
    main()
