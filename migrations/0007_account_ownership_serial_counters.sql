-- SubsTracker D1：账号公/私（ownership）与账号序号计数器
-- v3.4.1 Batch C（需求 6、7）。
-- additive 变更：旧 Worker 不引用新栏位/新表，部署流程先跑 migration 再部署新 Worker 安全。
-- ownership 值域：'公司' / '个人' / ''（未分类）。
-- 回填规则：仅依序号前綴 ^公司\d+號$ → 公司、^个人\d+號$ → 个人；
-- 其余（含“配音供应商”）保持空，不擅自猜测。
-- 注：SQLite GLOB 的 [0-9]* 不是正则重复，故以子字串全数字检查实现 \d+。
-- 计数器以现存最大序号播种；之后自动分配只增不减，删除账号不重用序号。

ALTER TABLE accounts ADD COLUMN ownership TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS account_serial_counters (
  ownership TEXT PRIMARY KEY,
  last_number INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

UPDATE accounts SET ownership = '公司'
WHERE ownership = '' AND account_serial GLOB '公司*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*';

UPDATE accounts SET ownership = '个人'
WHERE ownership = '' AND account_serial GLOB '个人*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*';

INSERT OR IGNORE INTO account_serial_counters (ownership, last_number)
SELECT '公司', COALESCE(MAX(CAST(substr(account_serial, 3, length(account_serial) - 3) AS INTEGER)), 0)
FROM accounts WHERE account_serial GLOB '公司*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*';

INSERT OR IGNORE INTO account_serial_counters (ownership, last_number)
SELECT '个人', COALESCE(MAX(CAST(substr(account_serial, 3, length(account_serial) - 3) AS INTEGER)), 0)
FROM accounts WHERE account_serial GLOB '个人*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*';

CREATE INDEX IF NOT EXISTS idx_accounts_ownership ON accounts(ownership);
