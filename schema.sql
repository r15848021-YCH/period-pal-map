-- 回報資料表。不存姓名、學號或 LINE 帳號；device 是網頁隨機產生的匿名代碼，
-- LINE 回報則存加鹽雜湊，只用來做「同一來源 5 分鐘內只算一筆」。
CREATE TABLE IF NOT EXISTS reports (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  loc    TEXT    NOT NULL,
  lv     TEXT    NOT NULL CHECK (lv IN ('full','low','empty')),
  kinds  TEXT    NOT NULL DEFAULT '[]',
  at     INTEGER NOT NULL,
  device TEXT    NOT NULL,
  via    TEXT    NOT NULL DEFAULT 'web' CHECK (via IN ('web','line'))
);
CREATE INDEX IF NOT EXISTS reports_loc_at ON reports (loc, at);
CREATE INDEX IF NOT EXISTS reports_device ON reports (device, loc, at);

-- 科普遊戲進度。user 是 LINE 帳號的加鹽雜湊（資料庫裡沒有原本的 LINE ID），data 是 JSON：
-- 過關紀錄、徽章條件、今日一題作答日期。不含任何經期或心情資料。
CREATE TABLE IF NOT EXISTS progress (
  user TEXT    PRIMARY KEY,
  data TEXT    NOT NULL DEFAULT '{}',
  at   INTEGER NOT NULL
);

-- 每週摘要 Agent 的草稿。week 是產生當天的台北日期；status：draft（待負責人確認）→ published。
-- 內容只來自補給回報與匿名遊戲統計。
CREATE TABLE IF NOT EXISTS summaries (
  week   TEXT    PRIMARY KEY,
  text   TEXT    NOT NULL,
  tools  TEXT    NOT NULL DEFAULT '[]',
  model  TEXT    NOT NULL DEFAULT '',
  at     INTEGER NOT NULL,
  status TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published'))
);

-- 矛盾回報裁決：一小時內回報不一致時，Claude 判斷較可能的狀態（verdict：full/low/empty/unknown）、
-- 是否通知補貨窗口（notify 1/0）與理由。程式第一次裁決時會自動建立這個表。
CREATE TABLE IF NOT EXISTS rulings (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  loc     TEXT    NOT NULL,
  at      INTEGER NOT NULL,
  verdict TEXT    NOT NULL,
  notify  INTEGER NOT NULL,
  reason  TEXT    NOT NULL,
  model   TEXT    NOT NULL DEFAULT ''
);

-- 交換站使用回饋問卷（回報頁最下面，選填）。三題 1–5 分：access 更容易取得、satisfy 整體滿意、helped 有幫上忙；
-- note 是選填留言（最多 200 字）。不存身分，device 只用來讓同一支手機對同一點一天只算一份。程式第一次寫入時會自動建立。
CREATE TABLE IF NOT EXISTS surveys (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  loc     TEXT    NOT NULL,
  access  INTEGER,
  satisfy INTEGER,
  helped  INTEGER,
  note    TEXT    NOT NULL DEFAULT '',
  at      INTEGER NOT NULL,
  device  TEXT    NOT NULL
);
