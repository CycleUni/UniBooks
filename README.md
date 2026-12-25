# UniBooks

大學二手教科書交易平台（台灣 / 香港）。整個網站是 **一個 Cloudflare Worker**：
同一個網域同時提供前端（Angular 靜態檔）、REST API 與即時聊天。

```
瀏覽器 ──► unibooks.app
            ├─ /、/tw/...、/hk/...、*.js、*.css ……  Workers Static Assets（不經過 Worker，不計請求數）
            ├─ /<region>/book?id=…                 Worker：在 app shell 注入 OG meta（連結預覽）
            ├─ /api/v1/*                           Worker：Hono REST API
            └─ /api/chat/*                         Worker：聊天 WebSocket / REST → Durable Objects
```

| 目錄 | 內容 |
|---|---|
| `client/` | Angular 22 CSR SPA（PWA）。建置輸出 `client/dist/unibooks/browser` 即 Worker 的靜態資產 |
| `server/` | Hono Worker：`src/routes`（API）、`src/durable-objects`（ChatRoom / UserHub / OrderLock / RateLimiter）、`src/queues`（Mailjet 信件、FCM 推播）、`src/jobs`（排程）、`src/db`（D1 schema 與 migration） |
| `docs/` | 設計紀錄 |

## 使用的 Cloudflare 服務

| 用途 | 服務 | 綁定 |
|---|---|---|
| 主要資料（帳號、書籍、刊登、訂單、對話） | D1 `unibooks` | `DB` |
| 廣告主與廣告 | D1 `unibooks-ads`（與主資料分開，日後可獨立搬遷） | `DB_ADS` |
| 廣告曝光 / 點擊統計 | Workers Analytics Engine `unibooks_ad_events`（只寫事件，不寫資料庫） | `AD_EVENTS` |
| 圖片（刊登照片、聊天圖片、頭像、廣告） | R2 `unibooks-assets`，公開網域 `assets.unibooks.app` | `R2` |
| 快取、站點網址、外部書目查詢結果 | KV | `KV` |
| 聊天室（每個對話一個 DO，訊息存在 DO 的 SQLite）| Durable Objects `ChatRoom` | `CHAT_ROOM` |
| 每位使用者的未讀數與通知連線 | Durable Objects `UserHub` | `USER_HUB` |
| 訂單狀態轉換的鎖、排程互斥鎖 | Durable Objects `OrderLock` | `ORDER_LOCK` |
| 限流（原子計數） | Durable Objects `RateLimiter` | `RATE_LIMITER` |
| 信件（Mailjet）、推播（FCM） | Queues `unibooks-email`、`unibooks-push` | `EMAIL_QUEUE`、`PUSH_QUEUE` |
| 國圖 ISBN 查詢 | 另一個 Worker `isbnnet-resolver`（Service Binding，同機房內呼叫） | `ISBNNET` |
| 抽獎網站（刪除帳號時清掉抽獎紀錄裡的個人資料） | 另一個 Worker `unibooks-event` 的 `MemberData`（Service Binding，RPC） | `EVENT` |
| 排程（候補通知、面交提醒、清理） | Cron Triggers | — |

D1 / KV / R2 / Queues 不在設定檔寫死 ID：第一次 `wrangler deploy` 時依名稱自動建立並綁定。

## 本機開發

需求：Node.js 22+、npm。

```bash
npm --prefix server install
npm --prefix client install
cp server/.dev.vars.example server/.dev.vars   # 填入本機用的密鑰（見下方）
```

```bash
npm --prefix server run start    # 建置前端（套用 server/.dev.vars）+ 套用本機 D1 migration + wrangler dev（http://localhost:8787）
```

本機建置（`start`、`client` 的 `build:local`）會以 `server/.dev.vars` 覆蓋共用值（例如本機用的 `GOOGLE_CLIENT_ID`），
部署（`deploy`、`client` 的 `build`）只用 `wrangler.jsonc` 的正式值。Google 登入要能在本機使用，該 client ID 的
「已授權的 JavaScript 來源」需包含 `http://localhost:8787`（用 `ng serve` 時再加 `http://localhost:4200`）。

改前端時想要熱重載：另開終端機在 `client/` 執行 `npm start`（`ng serve` :4200，`/api` 由 `proxy.conf.json` 轉到 :8787，聊天 WebSocket 一併轉送）。

台灣地區（含幣別 TWD、語言 zh-TW / en）與台灣的縣市寫在 migration `0000_initial` 的最後，部署時自動套用
（後台沒有新增縣市的頁面，學校匯入時的 `city` 必須是已存在的縣市代碼）。其餘初始資料（香港地區與縣市、學校、分類）：

```bash
npm --prefix server run db:seed
```

建立帳號（直接寫入本機 D1、已啟用，不必收啟用信；密碼會以不顯示的方式詢問兩次）：

```bash
npm --prefix server run user:create -- you@example.com --first Ken --last Chou               # 一般帳號
npm --prefix server run user:create -- admin@example.com --role admin                        # 超級使用者（staff：區域管理員）
```

同一個信箱再執行一次會重設密碼並重新啟用；有加 `--role` 才會改角色。密碼由伺服器同一套 `lib/crypto.ts` 雜湊，
不會出現在指令參數或 shell 歷史裡（給腳本用時可改設環境變數 `CREATE_USER_PASSWORD`）。加 `--remote` 則寫入正式環境的 D1。

本機觸發排程（`npm run dev` 已帶 `--test-scheduled`）：

```bash
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*/30+*+*+*+*"   # 面交提醒；另有 0+*/6+*+*+*（候補通知）、0+3+*+*+*（清理）
```

測試：

```bash
npm --prefix server test          # Vitest（Workers runtime，D1/DO/KV 皆為本機模擬）
npm --prefix server run typecheck
npm --prefix client test -- --watch=false   # 含前後端錯誤碼 i18n 契約檢查（讀 ../server/src）
```

## 部署

登入的 Cloudflare 帳號底下若有多個 account，`wrangler` 會沿用快取的那一個（`server/node_modules/.cache/wrangler/wrangler-account.json`），
不一定是部署 UniBooks 的那個；這時 `--remote` 指令會回報 `Couldn't find a D1 DB named 'unibooks'`。用
`npx --prefix server wrangler whoami` 查到正確的 Account ID，在本節所有指令（`secret put`、`deploy`、`db:seed:remote`、
`user:create … --remote`、`d1 execute --remote`）前加上 `CLOUDFLARE_ACCOUNT_ID=<Account ID>`，或先在 shell 裡
`export CLOUDFLARE_ACCOUNT_ID=<Account ID>`。

```bash
npx --prefix server wrangler login
# 一次性設定密鑰（每個各輸入一次）
cd server
# 主金鑰：各用途的簽章金鑰由它推導。用 48 個隨機位元組直接產生並寫入，值不會顯示在畫面或留在 shell 歷史中
openssl rand -base64 48 | npx wrangler secret put SECRET_KEY
npx wrangler secret put MAILJET_API_KEY
npx wrangler secret put MAILJET_SECRET_KEY
npx wrangler secret put GOOGLE_BOOKS_API_KEY
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON   # 推播（可選）
npx wrangler secret put CF_ANALYTICS_TOKEN       # 廣告統計：Account Analytics Read 權限的 API token（可選）
npx wrangler secret put TURNSTILE_SECRET_KEY     # 登入／註冊／忘記密碼人機驗證（可選；site key 填在 wrangler.jsonc vars 的 TURNSTILE_SITE_KEY）
npm run deploy:first   # 第一次：建置前端 → wrangler deploy（依名稱建立 D1 等資源）→ 套用遠端 D1 migration
npm run db:seed:remote         # 可選，首次部署後一次：香港地區與縣市、學校、分類
npm run deploy         # 之後每次：建置前端 → 先套用遠端 D1 migration → wrangler deploy
```

之後的部署先套 migration 再上線新程式：新程式從第一個請求起就看得到它需要的欄位與資料表。
代價是舊程式會在新 schema 上跑幾十秒，所以 migration 必須向後相容：只新增欄位（可為 NULL 或有預設值）
與資料表；要改名或刪除欄位，分兩次部署（先讓程式不再用它，下一次再刪）。

D1 依**檔名**記錄套用過的 migration（`d1_migrations` 表）。2026-11 已把原本的 0000–0013 整併成
`0000_initial`（完整 schema 加上參考資料，只為補舊資料而寫的 `UPDATE` 已移除）：正式環境早已記錄
`0000_initial.sql`，所以會跳過它，只有新的資料庫會執行。正式環境也記錄著已刪除的
`0001_listings_book_status_created.sql`～`0013_category_departments.sql` 這些檔名，新的 migration
**不可重用這些名稱**，否則正式環境會當成已套用而直接略過（`drizzle-kit generate --name` 產生的名稱只要不同即可）。

主金鑰之外的密鑰請貼上各服務核發的值。輪替主金鑰時再執行一次上面的 `openssl rand … | wrangler secret put SECRET_KEY`
即可（所有人會被登出）。本機開發的 `server/.dev.vars` 也可用
`openssl rand -base64 48` 產生 `SECRET_KEY` 的值。

非機密設定（R2 公開網址、寄件者、Google Client ID、預設地區）在 `server/wrangler.jsonc` 的 `vars`，
這也是前後端共用值的唯一來源：前端建置（`client/scripts/set-env.js`）直接讀這裡的 `R2_PUBLIC_URL`、
`GOOGLE_CLIENT_ID`、`SENTRY_DSN`；本地開發則以 `server/.dev.vars` 覆蓋。只有前端用的值（GA、CSP 是否強制）在
`client/production.env`。
`CF_ACCOUNT_ID`（廣告統計查詢用，非機密）已放在 `vars`；只需另外設定 `CF_ANALYTICS_TOKEN`。

廣告統計的 API token（後台顯示曝光／點擊數用；Worker 的 `AD_EVENTS` binding 只能寫入，讀取要走 Analytics Engine SQL API）：

1. Cloudflare 後台 → My Profile → API Tokens → Create Token → Create Custom Token。
2. Permissions 只加一列：`Account` ｜ `Account Analytics` ｜ `Read`。不要加其他權限。
3. Account Resources：`Include` ｜ `Specific account` ｜ 選 UniBooks 所在的帳號。
4. Zone Resources 不用設；TTL 可不限期，或設到期日並記得輪替；Client IP Filtering 不要設（Worker 的出口 IP 不固定）。
5. 建立後複製一次性顯示的 token，執行 `npx wrangler secret put CF_ANALYTICS_TOKEN` 貼上。
6. 驗證：自己點一次線上廣告，等約 6 分鐘（Analytics Engine 寫入延遲加上 5 分鐘 KV 快取）再看後台。token 或帳號 ID 錯誤、或未設定時，後台不會報錯，數字只會維持 0。
自訂網域：在 Cloudflare 後台把 `unibooks.app` 綁到 Worker `unibooks`。

R2 生命週期規則與 CORS 由 Terraform 管理（`CycleUni/Cloudflare-Infra` 的 `r2.tf`），不要再用
`wrangler r2 bucket lifecycle add` 手動加：Terraform 套用時會整份覆蓋，手動加的規則會被刪掉。目前的規則：

| 前綴 | 動作 | 原因 |
|---|---|---|
| `tmp/` | 1 天後刪除 | 刊登照片與廣告圖片先上傳到這裡，儲存刊登或廣告時才搬到正式位置；沒被用到的上傳在這裡清掉（上傳權杖只有 15 分鐘） |
| `tmp/` | 7 天後放棄未完成的分段上傳 | Cloudflare 預設規則 |
| `chat/` | 365 天後刪除 | 刻意的保留期限：聊天圖片只保留一年。過期後訊息仍在，畫面以「圖片已過期」的佔位圖顯示（`messages.ts` 的 `expiredImageSrc`） |
| `covers/` | 由 cron 清理（無生命週期規則） | 已刊登書籍的封面快取，由排程 job 在書籍不再處於刊登狀態、封面網址變更或書籍被清除時刪除，不依賴 R2 生命週期規則自動過期 |

聊天圖片上傳後直接就是訊息裡的網址，沒有「附加」這一步，所以沒送出的聊天上傳也一樣保留一年才清掉。

### 由 Git 自動部署（Workers Builds）

在 Cloudflare 後台 Worker `unibooks` → Settings → Build 設定以下各欄。這些無法寫進 `wrangler.jsonc`：
Wrangler 要先在根目錄找到設定檔才讀得到它，而部署前套用 D1 migration 也不是設定檔能表達的步驟。

| 欄位 | 值 |
|---|---|
| Root directory | `server` |
| Build command | `npm ci && npm --prefix ../client ci && npm run build:fe` |
| Deploy command | `npm run migrate:remote && npx wrangler deploy`（migration 先於新程式上線，原因見上方「部署」） |
| Build variables | `NODE_VERSION` = `24`（與 CI 相同；`.nvmrc` 只在 `client/`，root 為 `server` 時讀不到） |

Root directory 留空（repo 根目錄）時，Wrangler 找不到 `server/wrangler.jsonc`，會改把專案當成純靜態網站，
並報錯 `Could not detect a directory containing static files`。密鑰仍照上面的 `wrangler secret put` 設定一次；
Service Binding 指向的 Worker `isbnnet-resolver` 和 `unibooks-event`（要有 `MemberData` 這個 entrypoint）必須已部署在同一個帳號，否則部署會失敗。

### 超級使用者

權限只看 `users.role`：`user`（一般）、`staff`（區域管理員，只管 `staff_managed_regions` 指定的區域）、
`admin`（超級使用者：所有區域，以及地區、幣別、管理員設定）。後台 API 刻意不接受把人升為 `admin`，
避免後台帳號被盜時被拿來提權，所以超級使用者只能直接寫入 D1：

```bash
# 建立（或把既有帳號升級為）超級使用者；本機開發把 --remote 拿掉
npm --prefix server run user:create -- you@example.com --role admin --remote
# 確認
npx --prefix server wrangler d1 execute unibooks --remote --config server/wrangler.jsonc --command "SELECT email, role FROM users WHERE role IN ('staff','admin')"
```

既有帳號（例如已用 Google 登入的帳號）執行時也會改設為輸入的密碼；若不想動它的密碼，改用 SQL：
`UPDATE users SET role = 'admin' WHERE email = 'you@example.com'`。角色每次請求都從資料庫讀取，改完重新整理
頁面即可，不必重新登入。之後的區域管理員（`staff`）可由超級使用者在後台使用者頁面設定；降級超級使用者可用
`--role staff` 或 `--role user`（同樣會重設密碼；只想改角色就用上面的 SQL）。

## 安全設計摘要

- 登入狀態只存在 HttpOnly Cookie：`__Host-ub_at`（存取權杖，15 分鐘）、`__Secure-ub_rt`（更新權杖，14 天，只送往 `/api/v1/auth/`）。頁面上的 JavaScript 讀不到任何權杖。
- 所有改變狀態的請求必須同源（檢查 `Sec-Fetch-Site` / `Origin`），不需要 CORS。
- 密碼以 Web Crypto 原生 PBKDF2-HMAC-SHA256 雜湊（Workers 上限 10 萬次迭代、22 字元隨機 salt、常數時間比對），以 `pbkdf2_sha256$<迭代次數>$<salt>$<雜湊>` 格式儲存；參數調高後，舊雜湊會在下次登入時自動更新。
- 只用 Google 登入的帳號預設沒有密碼，也無法用登入狀態另外設定密碼（沒有密碼可被暴力破解或外洩）；更換登入信箱需輸入目前的密碼。
- 只有一把主金鑰 `SECRET_KEY`：各種 JWT（存取、更新、上傳、聊天、hub）的 HMAC 金鑰都由它以 HKDF-SHA256 依用途分別推導，再加上 `token_type` 檢查，彼此互不通用；缺少或過短的主金鑰直接拒絕。輪替主金鑰會讓所有人登出。
- 每個請求都從 D1 重新讀取帳號狀態（停權、降級立即生效）。
- 權杖帶 `auth_time`（上次以密碼、Google、通行密鑰或啟用連結證明身分的時間，更新權杖時沿用）。新增或刪除通行密鑰、關閉兩步驟登入，需要 15 分鐘內登入過；只拿到登入狀態（例如被盜的 Cookie）無法替帳號加上後門。每新增一把通行密鑰都會寄信通知帳號信箱。
- 上傳一律兩段式且同源：`POST <base>/uploads/` 簽出短效上傳權杖，`PUT <base>/uploads/file/?token=` 由 Worker 寫入 R2；伺服器決定 R2 key、檢查檔案魔數與大小，刊登照片只接受本人上傳的 key。
- 限流以 Durable Object 原子計數（登入、註冊、驗證、搜尋、上傳、下單等）。
- 前端 CSP 由建置時產生（`client/scripts/set-env.js`），正式環境為強制模式。

## 擴充性備註

- D1 單一資料庫上限 10 GB。廣告已拆到獨立 D1、事件改用 Analytics Engine，主資料庫只剩交易資料。
- 主資料接近 6–7 GB 時，建議改用 Hyperdrive + Postgres（例如 Neon），而不是把關聯資料分片到 Durable Objects（搜尋、篩選、跨表查詢都需要關聯式資料庫）。
- 聊天訊息本來就分散在每個對話自己的 Durable Object，不佔 D1 空間。

## 授權

原始碼公開僅供檢視、學習與非商業的個人研究，採用 [PolyForm Strict License 1.0.0](LICENSE)。
未經授權，不得散布、修改後發布、公開架設或商業使用。這是 source-available 授權，不是開源授權。
