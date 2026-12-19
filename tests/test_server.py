#!/usr/bin/env python3
"""補強證據審閱台（Cloudflare 版）伺服器回歸測試：對本機 wrangler dev 執行，不碰正式資料
用法：bash tests/run_local.sh（會重設本機 D1 的研究者資料表、啟動 wrangler dev、執行本測試）
由原本 tests/test_server.py 改寫：身分改用 X-Dev-User（只在本機開發模式有效）、寫入一律帶 X-Buqiang、
「系統更新」測項改為確認雲端版已關閉該功能。
"""
import io, json, os, sys, time, urllib.request, urllib.error, gzip

DB = os.path.abspath(sys.argv[1])
B = os.environ.get('BQ_BASE', 'http://127.0.0.1:8790')
fails = []


def req(path, who=None, body=None):
    h = {'X-Dev-User': who} if who else {}
    d = None
    if body is not None:
        d = json.dumps(body).encode(); h['Content-Type'] = 'application/json'; h['X-Buqiang'] = '1'
    r = urllib.request.Request(B + path, data=d, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=30) as x:
            raw = x.read()
            if x.headers.get('Content-Encoding') == 'gzip':
                raw = gzip.decompress(raw)
            return x.status, raw
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def check(name, cond):
    print(('PASS ' if cond else 'FAIL ') + name)
    if not cond:
        fails.append(name)


try:
    for _ in range(50):
        try:
            if req('/status')[0] == 200: break
        except Exception: time.sleep(0.2)
    c, b = req('/status'); check('status', c == 200 and json.loads(b)['data_db'] and json.loads(b)['version'].startswith('v1.7'))
    check('無標頭拒絕', req('/')[0] == 403)
    check('名冊外拒絕', req('/api/me', 'x@y.tw')[0] == 403)
    c, b = req('/api/me', 'r1@x.tw'); check('me', c == 200 and json.loads(b)['name'] == '研究員一')
    c, b = req('/api/data', 'r1@x.tw'); D = json.loads(b); check('data', c == 200 and len(D['j']) > 0 and len(D['s']) > 0)
    c, b = req('/api/text?id=0', 'r1@x.tw'); T = json.loads(b); check('text', c == 200 and 'cr' in T and 'ad' in T)
    # v1.2.0 全文標註
    check('全文標註 m', len(D.get('m', [])) == len(D['j']) and all(len(r) == 10 for r in D['m'][:50]))
    check('審級連結 ln', len(D.get('ln', [])) > 0 and all(len(r) == 2 for r in D['ln']))
    check('專題分析頁', 'data-an="d2h"' in D['meta'].get('analysis_html', ''))
    jid = next(r[0] for r in D['m'] if r[8])
    c, b = req('/api/text?id=%d' % jid, 'r1@x.tw'); T = json.loads(b)
    check('憑信性區間', len(T['cr']) > 0 and all(0 <= x[0] and x[0] + x[1] <= len(T['body']) for x in T['cr'] + T['ad']))
    check('前綴 /buqiang', req('/buqiang/api/me', 'r1@x.tw')[0] == 200)
    c, _ = req('/api/ann', 'r1@x.tw', {'seg': 'K|1|2', 'status': 'ok', 'note': '測'}); check('ann r1', c == 200)
    c, _ = req('/api/ann', 'admin@x.tw', {'seg': 'K|1|2', 'status': 'bad'}); check('ann admin', c == 200)
    check('錯誤狀態拒絕', req('/api/ann', 'r1@x.tw', {'seg': 'K|1|2', 'status': 'zzz'})[0] == 400)
    check('jnote', req('/api/jnote', 'r1@x.tw', {'jkey': 'K', 'body': '筆記'})[0] == 200)
    c, b = req('/api/add', 'r1@x.tw', {'jkey': 'K', 'st': 5, 'len': 10, 'text': '新增'}); seg = json.loads(b)['seg']; check('add', c == 200)
    c, b = req('/api/add', 'admin@x.tw', {'jkey': 'K', 'st': 9, 'len': 3, 'text': '管'}); seg2 = json.loads(b)['seg']
    check('他人不可刪', req('/api/remove', 'r1@x.tw', {'seg': seg2})[0] == 403)
    check('本人可刪', req('/api/remove', 'r1@x.tw', {'seg': seg})[0] == 200)
    check('管理者可刪', req('/api/remove', 'admin@x.tw', {'seg': seg2})[0] == 200)
    c, b = req('/api/notes', 'r1@x.tw'); N = json.loads(b); check('notes', len(N['ann']) == 2 and len(N['jnote']) == 1 and len(N['added']) == 0)
    c, b = req('/api/export?scope=all', 'r1@x.tw'); check('export all', c == 200 and b.decode('utf-8').startswith('﻿'))
    c, b = req('/api/export?scope=mine', 'r1@x.tw'); check('export mine', c == 200)
    c, b = req('/api/export?scope=jnote', 'r1@x.tw'); check('export jnote', c == 200 and '筆記' in b.decode('utf-8'))
    # 雲端版：沒有系統更新；寫入一律要求自訂標頭與同源
    c, b = req('/api/admin/state', 'admin@x.tw'); check('雲端版：沒有系統更新頁', c == 404)
    c, b = req('/api/me', 'admin@x.tw'); m = json.loads(b); check('updater（系統擁有者）旗標、cloud 旗標', m.get('updater') is True and m.get('cloud') is True)
    c, b = req('/api/me', 'r1@x.tw'); check('研究者不是擁有者', json.loads(b).get('updater') is False)
    def raw_post(path, who, hdr):
        h = {'X-Dev-User': who, 'Content-Type': 'application/json'}; h.update(hdr)
        try:
            with urllib.request.urlopen(urllib.request.Request(B + path, data=b'{"seg":"K|1|2","status":"ok"}', headers=h), timeout=30) as x:
                return x.status
        except urllib.error.HTTPError as e:
            return e.code
    check('寫入：沒有自訂標頭擋下（防跨站）', raw_post('/api/ann', 'r1@x.tw', {}) == 403)
    check('寫入：跨站來源擋下', raw_post('/api/ann', 'r1@x.tw', {'X-Buqiang': '1', 'Origin': 'https://evil.example'}) == 403)
    check('寫入：同源可寫', raw_post('/api/ann', 'r1@x.tw', {'X-Buqiang': '1', 'Origin': B}) == 200)
    check('系統更新上傳已關閉', raw_post('/api/admin/upload', 'admin@x.tw', {'X-Buqiang': '1'}) == 404)
    c, b = req('/api/notes', 'r1@x.tw'); check('全文判決：不存在的編號回空', req('/api/text?id=999999', 'r1@x.tw')[0] == 200)
    check('全文判決：編號格式錯誤', req('/api/text?id=abc', 'r1@x.tw')[0] == 400)
    c, b = req('/api/data', 'r1@x.tw'); D2 = json.loads(b); check('資料包與 data.db 筆數一致', len(D2['j']) == 10328 and len(D2['s']) == 21713)
    c, b = req('/api/export?scope=jmeta', 'r1@x.tw'); t = b.decode('utf-8'); check('export jmeta', c == 200 and '判決結果' in t and t.count('\n') > 10000 and '有罪' in t)
finally:
    pass
print('全部通過' if not fails else '失敗：%s' % fails)
sys.exit(1 if fails else 0)
