-- SubsTracker D1：使用人刪除線標記（v03.06.09 需求6）
-- additive 變更：menu_options 只新增 strikethrough 欄（預設 0），
-- 舊 Worker 不引用此欄，部署流程先跑 migration 再部署新 Worker 安全；
-- 新 Worker runtime ensureD1Schema 亦會按 PRAGMA 補欄兜底，setup
-- reconcile 按 pragma_table_info 補登本 migration，避免重複加欄。
-- 標記只影響新增訂閱使用人下拉（不加載被標記人員），不刪除選項、
-- 不級聯訂閱數據；僅 users 組使用，其餘組恆為 0。

ALTER TABLE menu_options ADD COLUMN strikethrough INTEGER NOT NULL DEFAULT 0;
