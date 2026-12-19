#!/usr/bin/env python3
"""核對：同一份標註資料，原本的 Python 伺服器與 Workers 版產生的研究資料是否相同。

用法：python3 tests/compare_with_python.py <舊版資料夾（含 buqiang_server.py、data.db）> <本機 D1 的 .sqlite 檔>
前置：wrangler dev 在 BQ_BASE（預設 http://127.0.0.1:8791）執行中，且 OWNERS 含 admin@x.tw（tests/run_local.sh 跑完後即可）。
做法：把本機 D1 的研究者資料表複製成 notes.db、名冊轉成 roster.json，交給舊版伺服器的函式計算，
      再與 Workers 版的匯出（研究資料 CSV、一致性、研究管理狀態、裁決清單、全部標註、全文標註）逐列比對。
"""
import csv, io, json, os, sqlite3, subprocess, sys, tempfile, urllib.request, zipfile

OLD, D1 = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])
B = os.environ.get('BQ_BASE', 'http://127.0.0.1:8791')
tmp = tempfile.mkdtemp(prefix='bqcmp_')
home, data = os.path.join(tmp, 'home'), os.path.join(tmp, 'data')
os.makedirs(home); os.makedirs(data)
os.symlink(os.path.join(OLD, 'data.db'), os.path.join(data, 'data.db'))
d1 = sqlite3.connect(D1)
n = sqlite3.connect(os.path.join(data, 'notes.db'))
for t in ['ann', 'jnote', 'added', 'log', 'design', 'assign', 'jdone', 'adj', 'kv']:
    n.execute(d1.execute('SELECT sql FROM sqlite_master WHERE name=?', (t,)).fetchone()[0].replace('IF NOT EXISTS ', ''))
    rows = d1.execute('SELECT * FROM %s ORDER BY rowid' % t).fetchall()
    if rows:
        n.executemany('INSERT INTO %s VALUES(%s)' % (t, ','.join('?' * len(rows[0]))), rows)
n.commit()
ro = d1.execute('SELECT email, name, admin FROM roster').fetchall()
json.dump({'admins': [e for e, _, a in ro if a] + ['admin@x.tw'], 'members': [{'email': e, 'name': nm} for e, nm, _ in ro]},
          open(os.path.join(data, 'roster.json'), 'w'), ensure_ascii=False)
json.dump({'port': 1, 'data_dir': data, 'dev_user': '', 'updaters': ['admin@x.tw']}, open(os.path.join(home, '.buqiang.conf'), 'w'))


def get(path):
    r = urllib.request.Request(B + path, headers={'X-Dev-User': 'admin@x.tw'})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(r, timeout=600) as x:
        return x.read()


W = {
    'research': get('/api/export?scope=research&fmt=csv'),
    'reliability_csv': get('/api/export?scope=reliability').decode('utf-8'),
    'all': get('/api/export?scope=all').decode('utf-8'),
    'jmeta': get('/api/export?scope=jmeta').decode('utf-8'),
    'state': json.loads(get('/api/manage/state')),
    'reliability': json.loads(get('/api/manage/reliability')),
    'disagree': json.loads(get('/api/manage/disagree')),
}
json.dump({k: v for k, v in W.items() if k != 'research'}, open(os.path.join(tmp, 'w.json'), 'w'), ensure_ascii=False)
open(os.path.join(tmp, 'w_research.zip'), 'wb').write(W['research'])

# 在子行程以舊版伺服器的函式計算（HOME 指向暫存設定檔）
code = r'''
import json, os, sys, csv, io, zipfile
sys.path.insert(0, sys.argv[1]); tmp = sys.argv[2]
import buqiang_server as b
W = json.load(open(os.path.join(tmp, 'w.json')))
z = zipfile.ZipFile(os.path.join(tmp, 'w_research.zip'))
fails = []
def norm(v):
    if v is None: return ''
    v = str(v)
    try:
        return repr(round(float(v), 9)) if v else v
    except ValueError:
        return v
def rows_of(t): return [[norm(x) for x in r] for r in csv.reader(io.StringIO(t.lstrip('\ufeff')))]
def same(name, a, b):
    ok = a == b
    print(('SAME  ' if ok else 'DIFF  ') + name + ('（%d 列）' % (len(a) - 1) if isinstance(a, list) else ''))
    if not ok:
        fails.append(name)
        if isinstance(a, list):
            print('  py-only', [r for r in a if r not in b][:2]); print('  js-only', [r for r in b if r not in a][:2])
with b.notes_conn() as c:
    T = b.research_tables(c)
for name, head, rows in T:
    same('研究資料/' + name, [[norm(x) for x in head]] + [[norm(x) for x in r] for r in rows], rows_of(z.read(name + '.csv').decode('utf-8')))
D = b.dmap()
with b.notes_conn() as c:
    st = b.manage_state(c, D); R = b.reliability(b.load_notes(c), D); R.pop('dis_segs'); dis = b.disagree_items(c, D)
for x in (st, W['state']):
    (x.get('plan') or {}).pop('at', None); (x.get('plan') or {}).pop('updated', None)
same('研究管理/狀態', json.loads(json.dumps(st)), W['state'])
same('研究管理/一致性', json.loads(json.dumps(R)), W['reliability'])
same('研究管理/裁決清單', json.loads(json.dumps({'items': dis})), W['disagree'])
class FakeH:
    def __init__(s): s.out = None
    def send(s, code, body, ctype=None, extra=None): s.out = body if isinstance(body, str) else body.decode('utf-8')
for scope, key in (('reliability', 'reliability_csv'), ('all', 'all'), ('jmeta', 'jmeta')):
    h = FakeH()
    u = {'email': 'admin@x.tw', 'name': '管理者', 'admin': True, 'updater': True}
    if scope == 'reliability':
        b._export_research(h, 'reliability', 'csv')
    else:
        b.H.export(h, {'scope': [scope]}, u)
    same('匯出/' + scope, rows_of(h.out), rows_of(W[key]))
print('全部相同' if not fails else '不同：%s' % fails)
sys.exit(1 if fails else 0)
'''
r = subprocess.run([sys.executable, '-c', code, OLD, tmp], env=dict(os.environ, HOME=home))
sys.exit(r.returncode)
