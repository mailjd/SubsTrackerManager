-- SubsTracker D1：訂閱帳本（subscription_ledger）
-- v3.5.0 Batch E（需求 11：訂閱記錄與歷史分離）。
--
-- 帳本是「累計、唯讀、不可變」的付款/開通事件流水，與既有審計表分工不同：
--   subscription_history = 訂閱資料變更審計（create/update/delete 快照，可含未付款變更）；
--   subscription_ledger  = 實際發生過的付款事件（歷史頁的資料來源），只增不改不刪。
-- 兩者互不取代；帳本事件以 idempotency_key 唯一去重，回填/還原重跑都不會重複入帳。
--
-- additive 變更：只新增一張表與索引，舊 Worker 不引用此表，
-- 因此先跑 migration 再部署新 Worker、或 migration 後舊 Worker 繼續運行都安全。
-- runtime 兜底建表見 src/data/d1-schema.js（與本檔相同語意，CREATE IF NOT EXISTS）。
--
-- 欄位說明：
--   id               帳本事件 id（回填/還原缺 id 時由 idempotency_key 確定性雜湊生成）
--   idempotency_key  冪等鍵，UNIQUE；舊付款回填鍵含訂閱 id + payment id（無則日期+金額+序號雜湊）
--   event_type       事件類型，如 legacy_payment（舊 paymentHistory 回填）
--   source           來源，如 payment_history_backfill
--   user_name        使用人（訂閱 users 陣列 join ', '）；欄名避開 SQL 保留字 user，
--                    repo 層映射回 camelCase 的 user
--   occurred_at      事件發生時間（付款日期）；recorded_at 為入帳時間
--   snapshot_json    事件當下訂閱基本欄 + payment 原始記錄快照（不含密碼）
--   metadata_json    paymentType / note 等附加資訊

CREATE TABLE IF NOT EXISTS subscription_ledger (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  subscription_id TEXT,
  name TEXT NOT NULL DEFAULT '',
  custom_type TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  member_level TEXT NOT NULL DEFAULT '',
  points REAL,
  account TEXT NOT NULL DEFAULT '',
  account_serial TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  amount REAL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  period_value REAL,
  period_unit TEXT NOT NULL DEFAULT '',
  start_date TEXT,
  expiry_date TEXT,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  snapshot_json TEXT,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_subscription_ledger_occurred_at ON subscription_ledger(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscription_ledger_name ON subscription_ledger(name);
CREATE INDEX IF NOT EXISTS idx_subscription_ledger_custom_type ON subscription_ledger(custom_type);
CREATE INDEX IF NOT EXISTS idx_subscription_ledger_subscription_id ON subscription_ledger(subscription_id);
