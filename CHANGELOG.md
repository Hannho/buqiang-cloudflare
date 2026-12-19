# CHANGELOG

## v1.7.0-1219（2026-12-19）— Cloudflare 版
由 Mac mini 版 v1.6.0-1216 移植到 Cloudflare Workers＋D1，不需要自己的主機。
- 後端：`buqiang_server.py`（Python）改寫為 Worker（JavaScript），API 路徑、參數、回應格式不變，前端沿用原檔。
- 身分：Tailscale 改為 Cloudflare Access；Worker 驗證 Access 憑證（RS256 簽章、團隊、AUD、期限）並比對名冊。
- 資料：`data.db` 以 `scripts/build_import.py` 轉成 D1 匯入檔；判決全文切段存放；前端資料包預先算好（與原伺服器逐位元組相同）。
- 名冊改存 D1 `roster` 表；系統擁有者改由 `wrangler.toml` 的 `OWNERS` 設定。
- 移除「系統更新」分頁，改由 GitHub 推送自動部署。
- 所有寫入都要求自訂標頭並比對來源（防跨站）。
- 研究資料匯出（CSV、Excel）與判決全文匯出改為串流產生，適應 Worker 128MB 記憶體上限。
- 新增 `scripts/import_notes.py`：把 Mac mini 的 `notes.db`、`roster.json` 搬進 D1。
- 測試：原兩支回歸測試改寫為對 Worker 執行（全部通過）；新增 Access 憑證驗證測試；新增與 Python 版逐列比對的核對程式（研究資料 9 張表、研究管理、各種匯出全部相同）。
