-- SubsTracker D1：工具密碼分類（v03.06.08 需求1）
-- additive 變更：只新增分類註冊表，舊 Worker 不引用此表，
-- 部署流程先跑 migration 再部署新 Worker 安全；新 Worker runtime
-- ensureD1Schema 亦會 CREATE IF NOT EXISTS 兜底，setup reconcile
-- 按 sqlite_master 補登本 migration，避免重複套用。
-- 分類密碼值沿用既有 account_credentials 表，credential_type='tool:<分類id>'，
-- 與 Tapnow/即夢/微信/QQ/legacy 同為 AES-GCM 密文；刪除分類時由應用層
-- 檢查是否仍有密碼（有密碼預設阻止，二次確認才連值刪除），不靠 FK cascade。

CREATE TABLE IF NOT EXISTS account_credential_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_account_credential_categories_name
  ON account_credential_categories(name COLLATE NOCASE);

CREATE INDEX IF NOT EXISTS idx_account_credential_categories_sort
  ON account_credential_categories(sort_order ASC, name COLLATE NOCASE ASC);
