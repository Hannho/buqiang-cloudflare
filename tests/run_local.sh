#!/bin/bash
# 本機測試：重設本機 D1 的研究者資料表與測試名冊 → 啟動 wrangler dev → 跑兩支回歸測試
# 用法（在專案根目錄）：bash tests/run_local.sh <data.db 路徑>
# 前置：已執行 npm run db:migrate:local，並把 build/data-*.sql 匯入本機（見 README「本機試跑」）
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${1:?請給 data.db 路徑（測試用來核對段落）}"
PORT="${PORT:-8791}"
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
reset() {
  cat > /tmp/bq_reset.sql <<'SQL'
DELETE FROM ann; DELETE FROM jnote; DELETE FROM added; DELETE FROM log; DELETE FROM design;
DELETE FROM assign; DELETE FROM jdone; DELETE FROM adj; DELETE FROM kv; DELETE FROM roster;
INSERT INTO roster(email, name, admin) VALUES ('admin@x.tw','管理者',1), ('r1@x.tw','研究員一',0),
  ('s1@x.tw','研究生甲',0), ('s2@x.tw','研究生乙',0), ('s3@x.tw','研究生丙',0);
SQL
  npx wrangler d1 execute buqiang --local --file=/tmp/bq_reset.sql -y > /dev/null
}
reset
npx wrangler dev --port "$PORT" --ip 127.0.0.1 --var DEV_MODE:1 --var DEV_USER:nobody@invalid --var OWNERS:admin@x.tw > /tmp/bq_dev.log 2>&1 &
DEV=$!
trap 'kill $DEV 2>/dev/null || true' EXIT
up=0
for _ in $(seq 120); do
  if curl -s --noproxy '*' -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/status" | grep -q 200; then up=1; break; fi
  sleep 1
done
[ $up = 1 ] || { echo "wrangler dev 沒有啟動，見 /tmp/bq_dev.log"; exit 1; }
export BQ_BASE="http://127.0.0.1:$PORT"
rc=0
python3 tests/test_server.py "$DB" || rc=1
reset   # test_server 會寫入測試資料，研究分工測試前再重設一次
python3 tests/test_research.py "$DB" || rc=1
exit $rc
