-- 研究者資料表（對應原本的 notes.db 與 roster.json）。匯入新的分析資料不會動到這些表。
CREATE TABLE IF NOT EXISTS ann(
  seg TEXT, email TEXT, status TEXT, stance TEXT, types TEXT, note TEXT, at TEXT,
  PRIMARY KEY(seg, email));
CREATE TABLE IF NOT EXISTS jnote(
  jkey TEXT, email TEXT, body TEXT, at TEXT, PRIMARY KEY(jkey, email));
CREATE TABLE IF NOT EXISTS added(
  seg TEXT PRIMARY KEY, jkey TEXT, st INTEGER, len INTEGER, text TEXT,
  email TEXT, at TEXT, removed INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS added_j ON added(jkey);
CREATE TABLE IF NOT EXISTS log(at TEXT, email TEXT, action TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS design(jkey TEXT PRIMARY KEY, k INTEGER);
CREATE TABLE IF NOT EXISTS assign(jkey TEXT, email TEXT, at TEXT, PRIMARY KEY(jkey, email));
CREATE INDEX IF NOT EXISTS assign_e ON assign(email);
CREATE TABLE IF NOT EXISTS jdone(jkey TEXT, email TEXT, at TEXT, PRIMARY KEY(jkey, email));
CREATE TABLE IF NOT EXISTS adj(seg TEXT PRIMARY KEY, stance TEXT, types TEXT, note TEXT, email TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
-- 名冊：admin=1 為管理者。系統擁有者（環境變數 OWNERS）一律視為管理者，不必寫在這裡也能登入。
CREATE TABLE IF NOT EXISTS roster(email TEXT PRIMARY KEY, name TEXT, admin INTEGER DEFAULT 0);
