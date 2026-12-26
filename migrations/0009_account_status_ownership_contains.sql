-- SubsTracker D1：账号状态（生效/停用）+ 公/私依序号「含有」回填
-- v03.06.04 Batch I（需求 7、8）。
-- additive 变更：旧 Worker 不引用 status 栏，部署流程先跑 migration 再部署新 Worker 安全。
-- 若新 Worker 先行部署、runtime ensureD1Schema 已补 status 栏，
-- setup reconcile 会按 pragma 补登本 migration，避免 duplicate column。
-- status 值域：'生效' / '停用'，旧账号全为生效（DEFAULT）。
-- 公/私回填：ownership 为空且序号含有「公司」→ 公司；仍为空且含有「个人」→ 个人；
-- 手动已选值不覆盖，其余保持未分类。

ALTER TABLE accounts ADD COLUMN status TEXT NOT NULL DEFAULT '生效';

UPDATE accounts SET ownership = '公司'
WHERE ownership = '' AND account_serial LIKE '%公司%';

UPDATE accounts SET ownership = '个人'
WHERE ownership = '' AND account_serial LIKE '%个人%';

CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status);
