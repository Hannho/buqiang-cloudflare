# 補強證據審閱台（Cloudflare 版）

由 Mac mini 版 v1.6.0-1216 移植到 **Cloudflare Workers + D1**：不需要自己的主機，電腦關機也能用，程式放 GitHub，推上去就自動部署。
畫面與功能和 Mac mini 版相同（結論、專題分析、段落審閱、我的判讀、判決筆記、方法與匯出、研究管理）。差異見文末「和 Mac mini 版的差異」。

目前版本：**v1.7.0-1219**

```
網址（例如 buqiang.idozone.com.tw）
  └─ Cloudflare Access：先登入（寄驗證碼到信箱，或用 Google 帳號）
       └─ Worker（src/index.js）：再驗一次 Access 簽發的憑證＋比對名冊
            └─ D1 資料庫：分析資料（判決、段落、全文…）＋研究者資料（標註、筆記、分配、名冊）
```

## 需要準備

| 項目 | 說明 |
|---|---|
| Cloudflare 帳號 | 網域的 DNS 要放在 Cloudflare（免費方案即可） |
| **Workers 付費方案** | 每月 US$5。免費方案每次請求只給 10 毫秒 CPU，載入資料與匯出會失敗；D1 用量（讀取、寫入、5GB 儲存）都在付費方案內含額度內 |
| GitHub 帳號 | 建一個 **private** repo 放程式（資料不進 GitHub） |
| 自己的電腦 | Node.js 20 以上、Python 3.9 以上（只在第一次部署與更新資料時用到） |
| `data.db` | 實習生移轉包裡的分析資料（約 310MB） |

## 部署步驟（第一次，約 30～60 分鐘）

### 一、放到 GitHub

1. 在 GitHub 建一個 private repo，例如 `buqiang-cloudflare`。
2. 把本資料夾推上去（`.gitignore` 已排除 `data.db`、`build/`、`.dev.vars`，資料不會上傳）：
   ```bash
   git init && git add . && git commit -m "補強證據審閱台 Cloudflare 版 v1.7.0"
   git branch -M main
   git remote add origin git@github.com:<帳號>/buqiang-cloudflare.git
   git push -u origin main
   ```

### 二、建立 D1 資料庫

在本資料夾執行：
```bash
npm install
npx wrangler login                 # 會開瀏覽器登入 Cloudflare
npx wrangler d1 create buqiang     # 建立資料庫（地區選亞太：可加 --location apac）
```
把畫面顯示的 `database_id` 貼到 `wrangler.toml` 的 `database_id = "…"`，然後建立研究者資料表：
```bash
npm run db:migrate
```

### 三、匯入分析資料

```bash
python3 scripts/build_import.py /路徑/data.db          # 產生 build/data-001.sql … data-004.sql（約 15 秒）
for f in build/data-*.sql; do npx wrangler d1 execute buqiang --remote --file="$f" -y; done
```
四個檔案依序上傳，每個約 95MB，視網路約 5～15 分鐘。

### 四、（搬家時才做）搬 Mac mini 上的研究者資料

如果研究生已經在 Mac mini 版標註過，要把標註、筆記、分配、裁決和名冊搬過來：
1. 先停掉 Mac mini 上的服務，避免搬完還有人在舊站標註：`launchctl bootout gui/$(id -u)/tw.idozone.buqiang`
2. 從 Mac mini 的 `~/buqiang/` 複製 `notes.db` 和 `roster.json` 到自己電腦，然後：
   ```bash
   python3 scripts/import_notes.py notes.db roster.json      # 產生 build/notes.sql
   npx wrangler d1 execute buqiang --remote --file=build/notes.sql -y
   ```
   這會**先清空** D1 上的研究者資料再寫入，只在搬家時做一次。

沒有要搬的話跳過；系統擁有者（`wrangler.toml` 的 `OWNERS`）第一次登入後，到「研究管理 → 成員與權限」加人即可。

### 五、設定 Cloudflare Access（登入）

1. Cloudflare 後台 → **Zero Trust**（第一次會要求取團隊名稱，例如 `idozone`，並選 Free 方案，50 人以內免費）。
2. **Access → Applications → Add an application → Self-hosted**：
   - Application domain：你要用的網址，例如 `buqiang.idozone.com.tw`
   - Policy：Action 選 **Allow**，Include 選 **Emails ending in** `@idozone.com.tw`；有外部學校的研究生，再加一條 **Emails** 列出他們的信箱
   - Login methods：至少勾 **One-time PIN**（寄驗證碼到信箱）；事務所用 Google Workspace 的話也可以接 Google
3. 建好後，在應用程式的設定頁複製 **Application Audience (AUD) Tag**。
4. 打開 `wrangler.toml`，填入：
   ```toml
   ACCESS_TEAM_DOMAIN = "https://idozone.cloudflareaccess.com"   # 你的團隊名稱
   ACCESS_AUD = "剛剛複製的 AUD Tag"
   ```

> 兩道關卡：Access 擋在最前面，沒登入的人連網頁都看不到；Worker 也會自己驗證 Access 簽發的憑證（簽章、團隊、AUD、期限），
> 再比對名冊。所以就算 Access 設定有疏漏，沒有有效憑證或不在名冊裡的人仍然進不來。

### 六、設定網址並部署

1. `wrangler.toml` 裡把這行開頭的 `#` 拿掉，改成你的網址（要和 Access 設定的一樣）：
   ```toml
   routes = [ { pattern = "buqiang.idozone.com.tw", custom_domain = true } ]
   ```
2. 第一次部署：
   ```bash
   npm run deploy
   ```
3. 把 `wrangler.toml` 的修改推上 GitHub：`git commit -am "設定網域與 Access" && git push`

### 七、接上 GitHub 自動部署

Cloudflare 後台 → **Workers & Pages** → `buqiang` → **Settings → Builds → Connect**，選 GitHub 上的 repo、分支 `main`：
- Build command：留空
- Deploy command：`npx wrangler deploy`

之後只要 `git push` 到 `main`，約一分鐘後網站就是新版。

### 八、確認

1. 用瀏覽器開網址 → 先出現 Cloudflare 的登入頁 → 輸入 email 收驗證碼 → 進入審閱台。
2. 標題列應顯示「版本 v1.7.0-1219｜…｜管理者」。
3. 點任一判決，右側抽屜應載入全文；「研究管理」應看得到名冊。

## 日常維運

| 要做的事 | 怎麼做 |
|---|---|
| 新增、移除研究者 | 網頁「研究管理 → 成員與權限」。名冊外的人，Access 登入後也會被擋 |
| 外部信箱的研究者 | 除了加進名冊，也要加進 Access 的 Allow 名單（第五步） |
| 更新程式 | 改完 `git push`，自動部署 |
| 更新分析資料（新的 data.db） | 重做第三步。只替換分析資料表，研究者的標註、筆記、分配**不受影響**；匯入的幾分鐘內網站可能暫時讀不到資料 |
| 備份 | D1 內建「時光回溯」，付費方案可還原過去 30 天內任一時間點：`npx wrangler d1 time-travel restore buqiang --timestamp=<UNIX 時間>`（會覆蓋現況，執行後會印出可撤銷的 bookmark）。另可定期匯出研究者資料：`npx wrangler d1 export buqiang --remote --table=ann --output=ann.sql`（jnote、added、assign、jdone、adj、roster 同法） |
| 看錯誤紀錄 | Cloudflare 後台 → Workers & Pages → `buqiang` → Logs |
| 研究資料匯出 | 與 Mac mini 版相同（研究管理 → 匯出）。「判決全文文字檔」每次即時產生，約需 20～60 秒 |

## 本機試跑（開發用）

```bash
npm install
cp .dev.vars.example .dev.vars          # DEV_MODE=1：本機不經 Access，直接以 DEV_USER 身分登入
npm run db:migrate:local
python3 scripts/build_import.py /路徑/data.db
for f in build/data-*.sql; do npx wrangler d1 execute buqiang --local --file="$f" -y; done
npm run dev                             # 開 http://127.0.0.1:8790/
```
`.dev.vars` 只在本機有效，不會部署，也不會上傳 GitHub。正式網址就算被設了 `DEV_MODE`，非 localhost 的連線也不會接受開發身分。

### 測試

| 指令 | 內容 |
|---|---|
| `bash tests/run_local.sh /路徑/data.db` | 由 Mac mini 版改寫的兩支回歸測試：伺服器（權限、標註、匯出、防跨站）＋研究分工（分配、盲判、一致性、裁決、四種匯出、成員與權限），共約 90 項 |
| `node tests/test_access.mjs` | Cloudflare Access 憑證驗證：偽造、竄改、過期、其他應用程式或團隊的憑證、名冊外帳號、舊的 Tailscale 標頭，共 13 項 |
| `python3 tests/compare_with_python.py <Mac mini 版資料夾> <本機 D1 的 .sqlite>` | 同一份標註資料，Mac mini 版與本版產生的研究資料（9 張表）、研究管理狀態、一致性、裁決清單、各種 CSV 匯出逐列比對 |

## 資料夾

| 路徑 | 內容 |
|---|---|
| `src/index.js` | Worker 主程式：身分驗證、名冊、各 API、匯出 |
| `src/research.js` | 研究分工：分配、盲判、最終值、一致性（Cohen's Kappa）、裁決（逐一對照 Mac mini 版移植） |
| `src/zip.js` | 串流產生 zip、CSV、Excel（Worker 記憶體只有 128MB，大檔邊產生邊送出） |
| `src/codes.js` | 判讀代碼表 |
| `public/index.html` | 前端（Mac mini 版原檔，只改版號、隱藏「系統更新」分頁、名冊說明文字） |
| `migrations/0001_init.sql` | 研究者資料表（標註、筆記、新增段落、分配、完成、裁決、名冊、操作紀錄） |
| `scripts/build_import.py` | `data.db` → D1 匯入檔（全文切段、預先算好前端資料包、截好憑信性與證據能力原文） |
| `scripts/import_notes.py` | Mac mini 的 `notes.db`＋`roster.json` → D1 匯入檔 |
| `tests/` | 上表三種測試 |
| `wrangler.toml` | Cloudflare 設定（資料庫、網址、Access、系統擁有者） |

## 和 Mac mini 版的差異

| 項目 | Mac mini 版 | Cloudflare 版 |
|---|---|---|
| 登入 | Tailscale | Cloudflare Access（email 驗證碼或 Google），Worker 端再驗證憑證 |
| 名冊 | `~/buqiang/roster.json` | D1 的 `roster` 表；網頁上的「成員與權限」操作方式不變。每次變更記在 `log` 表（取代 `roster.json-old`） |
| 系統擁有者 | 設定檔 `updaters` | `wrangler.toml` 的 `OWNERS`；擁有者即使不在名冊也能登入，方便第一次建立名冊 |
| 系統更新 | 網頁上傳移轉包、看門狗、回復上一版 | 移除。改成 `git push` 自動部署；要退回就在 GitHub 還原後再推，或在 Cloudflare 後台 Deployments 選舊版本 |
| 備份 | 每日備份 notes.db 留 7 天 | D1 時光回溯，30 天內任一時間點 |
| 防跨站 | 只有研究管理與系統更新要求自訂標頭 | **所有寫入**都要求自訂標頭且來源須為本站（網站改在公開網域上，加強防護；前端本來就會帶，使用上沒差別） |
| 分配判讀的抽選 | Python 亂數 | 另一種固定種子的亂數：規則、人數、比例、工作量平均都相同，但「哪幾則被抽為重複判讀」與 Mac mini 版不同。已在 Mac mini 上分配好再搬過來的，分配內容原樣保留 |
| 判決全文文字檔匯出 | 第一次產生後快取 | 每次即時串流產生 |
