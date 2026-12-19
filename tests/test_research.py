#!/usr/bin/env python3
"""研究分工流程測試（Cloudflare 版）：對本機 wrangler dev 執行，不碰正式資料
用法：bash tests/run_local.sh
由原本 tests/test_research.py 改寫：身分改用 X-Dev-User、名冊改存 D1（以「研究管理」狀態核對）。
情境：管理者把判決分給三位研究生（10% 重複）→ 兩人判讀同一則重複判讀判決（盲判、一段意見不同、一人多標一段）
      → 一致性、裁決、匯出（CSV、Excel、一致性報告、判決全文）→ 權限 → 移除一位研究生後重新分配 → 成員與權限。
"""
import csv, io, json, os, sqlite3, sys, time, urllib.request, urllib.error, zipfile

DB = os.path.abspath(sys.argv[1])
B = os.environ.get('BQ_BASE', 'http://127.0.0.1:8790')
fails = []


def req(path, who, body=None, raw=False, timeout=300):
    h = {'X-Dev-User': who, 'X-Buqiang': '1'}
    d = None
    if body is not None:
        d = json.dumps(body).encode(); h['Content-Type'] = 'application/json'
    try:
        with urllib.request.urlopen(urllib.request.Request(B + path, data=d, headers=h), timeout=timeout) as x:
            b = x.read()
            if x.headers.get('Content-Encoding') == 'gzip':
                import gzip; b = gzip.decompress(b)
            return x.status, (b if raw else json.loads(b))
    except urllib.error.HTTPError as e:
        b = e.read()
        try:
            return e.code, json.loads(b)
        except ValueError:
            return e.code, b


def check(name, cond):
    print(('PASS ' if cond else 'FAIL ') + name, flush=True)
    if not cond:
        fails.append(name)


def ann(who, seg, **kw):
    a = {'seg': seg, 'status': 'ok', 'stance': '', 'types': '', 'note': ''}
    a.update(kw)
    return req('/api/ann', who, a)


try:
    for _ in range(60):
        try:
            urllib.request.urlopen(B + '/status', timeout=2); break
        except Exception:
            time.sleep(0.5)
    c = sqlite3.connect('file:%s?mode=ro' % DB, uri=True)
    J = {r[0]: (r[1], r[2]) for r in c.execute('SELECT id, jkey, title FROM judgments')}
    K = {v[0]: k for k, v in J.items()}
    SEG = {}
    for seg, jid, st, ln, k, t in c.execute('SELECT seg, jid, st, len, stance, types FROM segments'):
        SEG.setdefault(jid, []).append((seg, st, ln, k, t or ''))
    n_with = len(SEG)
    # --- 權限 ---
    code, d = req('/api/manage/state', 's1@x.tw'); check('研究生不能看研究管理', code == 403)
    code, d = req('/api/manage/plan', 's1@x.tw', {'coders': ['s1@x.tw'], 'overlap': 10}); check('研究生不能分配', code == 403)
    code, d = req('/api/export?scope=research&fmt=csv', 's1@x.tw'); check('研究生不能匯出研究資料', code == 403)
    # --- 分配 ---
    code, d = req('/api/manage/plan', 'admin@x.tw', {'coders': ['s1@x.tw', 's2@x.tw', 's3@x.tw'], 'overlap': 10, 'scope': 'seg'})
    st = d.get('state', {})
    dual_n = round(n_with * 0.1)
    check('分配：有補強段落的判決全數納入', code == 200 and st.get('design_n') == n_with)
    check('分配：10%% 兩人判讀（%d 則）' % dual_n, st.get('design_dual') == dual_n)
    check('分配：總筆數＝判決數＋重複數', d.get('assigned') == n_with + dual_n)
    loads = [x['assigned'] for x in st.get('progress', [])]
    check('分配：工作量平均（差距 ≤1）', len(loads) == 3 and max(loads) - min(loads) <= 1)
    W = {e: req('/api/notes', e)[1]['work'] for e in ('s1@x.tw', 's2@x.tw', 's3@x.tw')}
    both = sorted(set(W['s1@x.tw']['dual']) & set(W['s2@x.tw']['dual']), key=lambda k: -len(SEG.get(K[k], [])))
    both = [k for k in both if 2 <= len(SEG.get(K[k], [])) <= 6]
    check('有甲乙共同的重複判讀判決', bool(both))
    jk = both[0]; jid = K[jk]; segs = SEG[jid]
    # --- 甲判讀 ---
    for seg, *_ in segs[:-1]:
        ann('s1@x.tw', seg)
    code, d = req('/api/done', 's1@x.tw', {'jkey': jk, 'done': True}); check('未判讀完不能按完成', code == 409 and d.get('left') == [segs[-1][0]])
    ann('s1@x.tw', segs[-1][0], note='甲的備註')
    code, d = req('/api/done', 's1@x.tw', {'jkey': jk, 'done': True}); check('甲完成', code == 200)
    # --- 盲判 ---
    n2 = req('/api/notes', 's2@x.tw')[1]
    seen = [a for a in n2['ann'] if a['email'] == 's1@x.tw' and a['seg'] in {x[0] for x in segs}]
    check('盲判：乙完成前看不到甲的判讀', not seen and jk in n2['work']['blind'])
    code, b = req('/api/export?scope=all', 's2@x.tw', raw=True)
    check('盲判：乙匯出全部標註也看不到甲的判讀', code == 200 and '甲的備註' not in b.decode('utf-8-sig'))
    # --- 乙判讀：第一段改判否定、另新增一段 ---
    s0 = segs[0]
    other = 'N' if s0[3] != 'N' else 'Y'
    ann('s2@x.tw', s0[0], stance=other)
    for seg, *_ in segs[1:]:
        ann('s2@x.tw', seg)
    body = c.execute('SELECT body FROM texts WHERE jid=?', (jid,)).fetchone()[0]
    code, d = req('/api/add', 's2@x.tw', {'jkey': jk, 'st': 10, 'len': 30, 'text': body[10:40]})
    added = d.get('seg')
    ann('s2@x.tw', added, stance='Y', types='A')
    code, d = req('/api/done', 's2@x.tw', {'jkey': jk, 'done': True}); check('乙完成', code == 200)
    n2 = req('/api/notes', 's2@x.tw')[1]
    check('盲判：乙完成後看得到甲的判讀', any(a['email'] == 's1@x.tw' for a in n2['ann'] if a['seg'] == s0[0]))
    # --- 丙完成一則單人判讀 ---
    single = [k for k in W['s3@x.tw']['assigned'] if k not in W['s3@x.tw']['dual'] and len(SEG.get(K[k], [])) == 1][0]
    ann('s3@x.tw', SEG[K[single]][0][0])
    code, d = req('/api/done', 's3@x.tw', {'jkey': single, 'done': True}); check('丙完成單人判讀', code == 200)
    # --- 一致性 ---
    code, R = req('/api/manage/reliability', 'admin@x.tw')
    check('一致性：1 則、%d 段比較' % len(segs), code == 200 and R['rulings'] == 1 and R['stance']['n'] == len(segs))
    check('一致性：不一致 2 段（改判 1、只有乙標出 1）', R['disagree'] == 2 and R['added']['b_only'] == 1)
    check('一致性：Kappa 有值或為無法計算', 'kappa' in R['stance'])
    # --- 裁決 ---
    code, d = req('/api/manage/disagree', 'admin@x.tw'); items = d.get('items', [])
    check('裁決清單 2 段', code == 200 and len(items) == 2)
    code, d = req('/api/manage/adj', 'admin@x.tw', {'seg': s0[0], 'stance': 'Q', 'types': 'B', 'note': '老師裁決'}); check('裁決', code == 200)
    code, d = req('/api/done', 's1@x.tw', {'jkey': jk, 'done': False}); check('已裁決的判決不能取消完成', code == 409)
    # --- 匯出 ---
    code, b = req('/api/export?scope=research&fmt=csv', 'admin@x.tw', raw=True)
    z = zipfile.ZipFile(io.BytesIO(b))
    names = set(z.namelist())
    check('CSV 壓縮檔各表齊全', {'說明.txt', '判決.csv', '段落.csv', '原始標註.csv', '憑信性.csv', '證據能力.csv', '審級鏈.csv', '先例引用.csv', '代碼表.csv', '一致性.csv'} <= names)
    rows = list(csv.DictReader(io.StringIO(z.read('段落.csv').decode('utf-8-sig'))))
    R_ = {r['段落編號']: r for r in rows}
    check('段落表含全部模型段落＋新增段落', len(rows) == sum(len(v) for v in SEG.values()) + 1)
    check('最終值：裁決', R_[s0[0]]['最終來源'] == '裁決' and R_[s0[0]]['最終判定'] == 'Q' and R_[s0[0]]['最終類型'] == 'B' and R_[s0[0]]['裁決備註'] == '老師裁決')
    check('最終值：兩人一致', all(R_[x[0]]['最終來源'] == '兩人一致' for x in segs[1:]))
    check('最終值：待裁決（只有乙標出的段落）', R_[added]['最終來源'] == '待裁決' and R_[added]['最終判定'] == '')
    check('最終值：單人確認', R_[SEG[K[single]][0][0]]['最終來源'] == '單人確認')
    other_seg = next(x[0] for k_, v in SEG.items() if J[k_][0] not in (jk, single) for x in v)
    check('最終值：模型（未確認）', R_[other_seg]['最終來源'] == '模型（未確認）')
    check('判讀者欄位', R_[s0[0]]['判讀者1'] in ('研究生甲', '研究生乙') and R_[s0[0]]['判讀者2'] in ('研究生甲', '研究生乙'))
    jr = {r['判決編號']: r for r in csv.DictReader(io.StringIO(z.read('判決.csv').decode('utf-8-sig')))}
    check('判決表：完成人數、肯認_B', jr[str(jid)]['完成人數'] == '2' and jr[str(jid)]['肯認_B'] == '1' and len(jr) == len(J))
    code, b = req('/api/export?scope=research&fmt=xlsx', 'admin@x.tw', raw=True)
    xz = zipfile.ZipFile(io.BytesIO(b))
    check('Excel 檔結構', code == 200 and 'xl/workbook.xml' in xz.namelist() and 'xl/worksheets/sheet9.xml' in xz.namelist())
    try:
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(b), read_only=True)
        check('Excel 可由 openpyxl 開啟、工作表 9 張', len(wb.sheetnames) == 9 and wb.sheetnames[1] == '段落')
    except ImportError:
        print('（略過 openpyxl 開檔測試）')
    code, b = req('/api/export?scope=reliability', 'admin@x.tw', raw=True)
    t = b.decode('utf-8-sig')
    check('一致性報告', code == 200 and "Cohen's Kappa" in t and '老師裁決' not in t and s0[0] in t)
    t0 = time.time()
    code, b = req('/api/export?scope=fulltext', 'admin@x.tw', raw=True, timeout=900)
    fz = zipfile.ZipFile(io.BytesIO(b))
    txt = [n for n in fz.namelist() if n.endswith('.txt') and n.startswith('判決全文/')]
    check('判決全文：每則一檔（%d 則，%.0f 秒）' % (len(txt), time.time() - t0), code == 200 and len(txt) == len(J))
    sample = '判決全文/%05d_' % jid
    f = [n for n in txt if n.startswith(sample)][0]
    check('判決全文：內容與檔名對應', fz.read(f).decode('utf-8').endswith(body))
    # --- 重新分配：移除丙 ---
    code, d = req('/api/manage/plan', 'admin@x.tw', {'coders': ['s1@x.tw', 's2@x.tw'], 'overlap': 10, 'scope': 'seg'})
    prog = {x['email']: x for x in d['state']['progress']}
    check('重新分配：丙只留已完成的 1 則', prog['s3@x.tw']['assigned'] == 1 and prog['s3@x.tw']['done'] == 1)
    check('重新分配：重複判讀設計不變', d['state']['design_dual'] == dual_n)
    check('重新分配：甲乙保留已完成的判決', jk in req('/api/notes', 's1@x.tw')[1]['work']['assigned'])
    # --- 成員與權限（v1.6.0）---
    M = lambda who, **kw: req('/api/manage/member', who, kw)
    code, d = M('s1@x.tw', action='add', email='x@x.tw', name='X'); check('成員：研究生不能新增', code == 403)
    code, d = M('admin@x.tw', action='add', email='T1@X.tw', name='老師', admin=True); check('成員：擁有者新增管理者', code == 200)
    ms = {m['email']: m for m in d.get('state', {}).get('members', [])}
    check('成員：名冊已寫入（小寫）', 't1@x.tw' in ms and ms['t1@x.tw']['admin'] and ms['t1@x.tw']['name'] == '老師')
    code, d = req('/api/me', 't1@x.tw'); check('成員：新管理者立即可登入且為管理者', code == 200 and d.get('admin') is True and not d.get('updater'))
    code, d = M('t1@x.tw', action='add', email='t2@x.tw', name='T2', admin=True); check('成員：非擁有者不能新增管理者', code == 403)
    code, d = M('t1@x.tw', action='add', email='s4@x.tw', name='研究生丁'); check('成員：管理者新增研究者', code == 200)
    code, d = req('/api/me', 's4@x.tw'); check('成員：新研究者立即可登入', code == 200 and d.get('admin') is False)
    code, d = M('t1@x.tw', action='add', email='s4@x.tw', name='重複'); check('成員：重複新增擋下', code == 409)
    code, d = M('t1@x.tw', action='add', email='not-an-email', name='x'); check('成員：email 格式', code == 400)
    code, d = M('t1@x.tw', action='rename', email='s4@x.tw', name='丁同學'); check('成員：改姓名', code == 200 and any(m['name'] == '丁同學' for m in d['state']['members']))
    code, d = M('t1@x.tw', action='grant', email='s4@x.tw'); check('成員：非擁有者不能設管理者', code == 403)
    code, d = M('t1@x.tw', action='remove', email='admin@x.tw'); check('成員：不能移除系統擁有者', code == 409)
    code, d = M('admin@x.tw', action='revoke', email='admin@x.tw'); check('成員：擁有者不能被取消管理者', code == 409)
    code, d = M('t1@x.tw', action='remove', email='t1@x.tw'); check('成員：不能移除自己', code == 409)
    code, d = M('admin@x.tw', action='grant', email='s4@x.tw'); check('成員：擁有者設管理者', code == 200 and req('/api/me', 's4@x.tw')[1].get('admin') is True)
    code, d = M('t1@x.tw', action='remove', email='s4@x.tw'); check('成員：非擁有者不能移除管理者', code == 403)
    code, d = M('admin@x.tw', action='revoke', email='s4@x.tw'); check('成員：擁有者取消管理者', code == 200 and req('/api/me', 's4@x.tw')[1].get('admin') is False)
    code, d = M('t1@x.tw', action='remove', email='s4@x.tw'); check('成員：管理者移除研究者', code == 200)
    code, d = req('/api/me', 's4@x.tw'); check('成員：移除後立即不能登入', code in (401, 403))
    h = {'X-Dev-User': 'admin@x.tw', 'Content-Type': 'application/json'}
    try:
        urllib.request.urlopen(urllib.request.Request(B + '/api/manage/member', data=b'{"action":"add","email":"y@x.tw"}', headers=h), timeout=30); code = 200
    except urllib.error.HTTPError as e:
        code = e.code
    check('成員：沒有自訂標頭擋下（防跨站）', code == 403)
finally:
    pass
print('全部通過' if not fails else '失敗：%s' % fails)
sys.exit(1 if fails else 0)
