#!/usr/bin/env python3
"""把 Mac mini 線上版的研究者資料（notes.db、roster.json）轉成可匯入 D1 的 SQL。

用法：python3 scripts/import_notes.py <notes.db> <roster.json> [輸出檔，預設 build/notes.sql]
然後：npx wrangler d1 execute buqiang --remote --file=build/notes.sql

注意：會先清空 D1 上的研究者資料表再寫入，請只在搬家時執行一次。
兩個檔案在 Mac mini 的 ~/buqiang/ 資料夾。搬家前請先停掉 Mac mini 上的服務，避免搬完後又有人在舊站標註。
"""
import json, os, sqlite3, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_import import inserts  # noqa: E402

TABLES = {
    'ann': ['seg', 'email', 'status', 'stance', 'types', 'note', 'at'],
    'jnote': ['jkey', 'email', 'body', 'at'],
    'added': ['seg', 'jkey', 'st', 'len', 'text', 'email', 'at', 'removed'],
    'log': ['at', 'email', 'action', 'detail'],
    'design': ['jkey', 'k'],
    'assign': ['jkey', 'email', 'at'],
    'jdone': ['jkey', 'email', 'at'],
    'adj': ['seg', 'stance', 'types', 'note', 'email', 'at'],
    'kv': ['k', 'v'],
}


class F:
    def __init__(self, p):
        self.f = open(p, 'w', encoding='utf-8')

    def write(self, s):
        self.f.write(s)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    notes, roster = sys.argv[1], sys.argv[2]
    dst = sys.argv[3] if len(sys.argv) > 3 else os.path.join('build', 'notes.sql')
    os.makedirs(os.path.dirname(dst) or '.', exist_ok=True)
    c = sqlite3.connect('file:%s?mode=ro' % notes, uri=True)
    have = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    out = F(dst)
    for t in list(TABLES) + ['roster']:
        out.write('DELETE FROM %s;\n' % t)
    for t, cols in TABLES.items():
        if t not in have:
            continue
        n = inserts(out, t, cols, c.execute('SELECT %s FROM %s ORDER BY rowid' % (','.join(cols), t)))
        print('%-7s %d 列' % (t, n))
    r = json.load(open(roster, encoding='utf-8'))
    admins = {a.strip().lower() for a in r.get('admins', [])}
    people = {}
    for m in r.get('members', []):
        if isinstance(m, str):
            m = {'email': m}
        people[m['email'].strip().lower()] = m.get('name') or m['email']
    for a in admins:
        people.setdefault(a, a)
    n = inserts(out, 'roster', ['email', 'name', 'admin'], [(e, nm, 1 if e in admins else 0) for e, nm in sorted(people.items())])
    print('名冊    %d 人（管理者 %d）' % (n, len(admins)))
    out.f.close()
    print('已寫出 %s' % dst)


if __name__ == '__main__':
    main()
