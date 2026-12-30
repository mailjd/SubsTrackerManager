// @ts-check
/**
 * D1 运行时兜底建表。
 *
 * 正常部署仍应执行 migrations；这里用于 Cloudflare Git 直连部署、
 * 手动 wrangler deploy 或迁移遗漏时自动补齐基础表，避免页面直接报
 * "no such table"。所有语句均为 CREATE ... IF NOT EXISTS，可重复执行。
 */

let schemaReadyPromise = null;

/** @param {any} env */
export function hasD1Binding(env) {
  return !!(env && env.SUBSCRIPTIONS_DB && typeof env.SUBSCRIPTIONS_DB.prepare === 'function');
}

/** @param {any} env */
export async function ensureD1Schema(env) {
  if (!hasD1Binding(env)) return false;
  if (schemaReadyPromise) return schemaReadyPromise;

  schemaReadyPromise = (async () => {
    const db = env.SUBSCRIPTIONS_DB;
    const statements = [
      db.prepare(`CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS subscriptions_current (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        custom_type TEXT,
        category TEXT,
        member_level TEXT,
        points REAL,
        account TEXT,
        account_serial TEXT,
        users TEXT,
        amount REAL,
        currency TEXT,
        period_value REAL,
        period_unit TEXT,
        expiry_date TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        auto_renew INTEGER NOT NULL DEFAULT 1,
        has_password INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT,
        synced_at TEXT NOT NULL
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscriptions_current_name ON subscriptions_current(name)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscriptions_current_account ON subscriptions_current(account)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscriptions_current_account_serial ON subscriptions_current(account_serial)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscriptions_current_expiry_date ON subscriptions_current(expiry_date)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS subscription_history (
        history_id INTEGER PRIMARY KEY AUTOINCREMENT,
        subscription_id TEXT NOT NULL,
        action TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        name TEXT,
        account TEXT,
        account_serial TEXT,
        snapshot_json TEXT NOT NULL,
        metadata_json TEXT
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_history_sub_time ON subscription_history(subscription_id, changed_at DESC)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_history_action_time ON subscription_history(action, changed_at DESC)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS accounts (
        account TEXT PRIMARY KEY,
        account_serial TEXT NOT NULL,
        password_encrypted TEXT NOT NULL DEFAULT '',
        source_subscription_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        real_name TEXT NOT NULL DEFAULT '',
        account_type TEXT NOT NULL DEFAULT '',
        ownership TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '生效'
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS account_serial_counters (
        ownership TEXT PRIMARY KEY,
        last_number INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      )`),
      db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_account ON accounts(account)'),
      db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_serial_unique_except_voice_supplier ON accounts(account_serial) WHERE account_serial <> '配音供应商'"),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_account_serial ON accounts(account_serial)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_updated_at ON accounts(updated_at DESC)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS account_credentials (
        account TEXT NOT NULL,
        credential_type TEXT NOT NULL,
        password_encrypted TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account, credential_type),
        FOREIGN KEY (account) REFERENCES accounts(account) ON UPDATE CASCADE ON DELETE CASCADE
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_account_credentials_type ON account_credentials(credential_type)'),
      // v03.06.08 需求1：工具密碼分類註冊表（與 migration 0010 相同語意）。
      // 密碼值沿用 account_credentials，credential_type='tool:<分類id>'。
      db.prepare(`CREATE TABLE IF NOT EXISTS account_credential_categories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`),
      db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_account_credential_categories_name ON account_credential_categories(name COLLATE NOCASE)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_account_credential_categories_sort ON account_credential_categories(sort_order ASC, name COLLATE NOCASE ASC)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS account_history (
        history_id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_serial TEXT NOT NULL,
        action TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        account TEXT NOT NULL,
        has_password INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_account_history_serial_time ON account_history(account_serial, changed_at DESC)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS menu_option_groups (
        group_key TEXT PRIMARY KEY,
        initialized_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`),
      db.prepare(`CREATE TABLE IF NOT EXISTS menu_options (
        group_key TEXT NOT NULL,
        value TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        strikethrough INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (group_key, value),
        FOREIGN KEY (group_key) REFERENCES menu_option_groups(group_key) ON DELETE CASCADE
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_menu_options_group_sort ON menu_options(group_key, sort_order ASC)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS account_database_backups (
        backup_id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'full_overwrite_import',
        account_count INTEGER NOT NULL DEFAULT 0,
        source_filename TEXT NOT NULL DEFAULT '',
        snapshot_json TEXT NOT NULL
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_account_database_backups_created_at ON account_database_backups(created_at DESC)'),
      // Batch E：訂閱帳本（與 migrations/0008 相同語意）。
      // 累計唯讀付款流水，與 subscription_history 變更審計分開；user_name 避開保留字 user。
      db.prepare(`CREATE TABLE IF NOT EXISTS subscription_ledger (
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
      )`),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_ledger_occurred_at ON subscription_ledger(occurred_at DESC)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_ledger_name ON subscription_ledger(name)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_ledger_custom_type ON subscription_ledger(custom_type)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_subscription_ledger_subscription_id ON subscription_ledger(subscription_id)')
    ];

    await db.batch(statements);

    // 兼容旧版：v3.2.6 以前 accounts 以 account_serial 为主键，无法支持“配音供应商”重复。
    // 若检测到旧结构，运行时自动重建为 account 主键 + account_serial 条件唯一结构。
    let tableInfo = await db.prepare('PRAGMA table_info(accounts)').all();
    let columns = new Set((tableInfo.results || []).map((row) => String(row.name || '')));
    const serialPk = (tableInfo.results || []).some((row) => String(row.name || '') === 'account_serial' && Number(row.pk || 0) > 0);
    const credentialInfo = await db.prepare('PRAGMA table_info(account_credentials)').all();
    const credentialColumns = new Set((credentialInfo.results || []).map((row) => String(row.name || '')));
    if (serialPk || credentialColumns.has('account_serial')) {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS accounts_v327 (
          account TEXT PRIMARY KEY,
          account_serial TEXT NOT NULL,
          password_encrypted TEXT NOT NULL DEFAULT '',
          source_subscription_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          real_name TEXT NOT NULL DEFAULT '',
          account_type TEXT NOT NULL DEFAULT ''
        )`),
        db.prepare(`INSERT OR REPLACE INTO accounts_v327 (
          account, account_serial, password_encrypted, source_subscription_id,
          created_at, updated_at, real_name, account_type
        )
        SELECT account, account_serial, password_encrypted, source_subscription_id,
               created_at, updated_at,
               COALESCE(real_name,''), COALESCE(account_type,'')
        FROM accounts`),
        db.prepare(`CREATE TABLE IF NOT EXISTS account_credentials_v327 (
          account TEXT NOT NULL,
          credential_type TEXT NOT NULL,
          password_encrypted TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (account, credential_type),
          FOREIGN KEY (account) REFERENCES accounts_v327(account) ON UPDATE CASCADE ON DELETE CASCADE
        )`),
        db.prepare(`INSERT OR REPLACE INTO account_credentials_v327 (
          account, credential_type, password_encrypted, created_at, updated_at
        )
        SELECT a.account, c.credential_type, c.password_encrypted, c.created_at, c.updated_at
        FROM account_credentials c
        JOIN accounts a ON a.account_serial = c.account_serial`),
        db.prepare('DROP TABLE account_credentials'),
        db.prepare('DROP TABLE accounts'),
        db.prepare('ALTER TABLE accounts_v327 RENAME TO accounts'),
        db.prepare('ALTER TABLE account_credentials_v327 RENAME TO account_credentials')
      ]);
      tableInfo = await db.prepare('PRAGMA table_info(accounts)').all();
      columns = new Set((tableInfo.results || []).map((row) => String(row.name || '')));
    }

    if (!columns.has('real_name')) {
      try { await db.prepare("ALTER TABLE accounts ADD COLUMN real_name TEXT NOT NULL DEFAULT ''").run(); }
      catch (error) { if (!String(error?.message || error).toLowerCase().includes('duplicate column')) throw error; }
    }
    if (!columns.has('account_type')) {
      try { await db.prepare("ALTER TABLE accounts ADD COLUMN account_type TEXT NOT NULL DEFAULT ''").run(); }
      catch (error) { if (!String(error?.message || error).toLowerCase().includes('duplicate column')) throw error; }
    }
    if (!columns.has('ownership')) {
      try { await db.prepare("ALTER TABLE accounts ADD COLUMN ownership TEXT NOT NULL DEFAULT ''").run(); }
      catch (error) { if (!String(error?.message || error).toLowerCase().includes('duplicate column')) throw error; }
    }
    // v03.06.09 需求6：使用人刪除線欄（與 migration 0011 相同語意）。
    try {
      const menuInfo = await db.prepare('PRAGMA table_info(menu_options)').all();
      const menuColumns = new Set((menuInfo.results || []).map((row) => String(row.name || '')));
      if (menuColumns.size && !menuColumns.has('strikethrough')) {
        await db.prepare('ALTER TABLE menu_options ADD COLUMN strikethrough INTEGER NOT NULL DEFAULT 0').run();
      }
    } catch (error) {
      // 舊環境/fake D1 不支援 PRAGMA 時不阻斷啟動；migration 0011 為權威，
      // 讀取端對缺欄有 fallback。
      if (!String(error?.message || error).toLowerCase().includes('duplicate column')) {
        console.warn('[d1] menu_options 刪除線欄檢查跳過:', error?.message || error);
      }
    }
    // Batch I：狀態欄（與 migration 0009 相同語意；setup reconcile 補登避免重複加欄）。
    if (!columns.has('status')) {
      try { await db.prepare("ALTER TABLE accounts ADD COLUMN status TEXT NOT NULL DEFAULT '生效'").run(); }
      catch (error) { if (!String(error?.message || error).toLowerCase().includes('duplicate column')) throw error; }
    }
    // Batch C：公/私回填與序號計數器播種（與 migration 0007 相同語意，冪等）。
    // 僅依序號前綴 ^公司\d+號$ / ^个人\d+號$ 回填，其餘保持未分類。
    const serialDigits = (prefix) =>
      `account_serial GLOB '${prefix}*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' ` +
      `AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*'`;
    try {
      await db.batch([
        db.prepare(`UPDATE accounts SET ownership = '公司' WHERE ownership = '' AND ${serialDigits('公司')}`),
        db.prepare(`UPDATE accounts SET ownership = '个人' WHERE ownership = '' AND ${serialDigits('个人')}`),
        // Batch I：公/私依序號「含有」回填（手動已選值不覆蓋）。
        db.prepare("UPDATE accounts SET ownership = '公司' WHERE ownership = '' AND account_serial LIKE '%公司%'"),
        db.prepare("UPDATE accounts SET ownership = '个人' WHERE ownership = '' AND account_serial LIKE '%个人%'"),
        db.prepare(`INSERT OR IGNORE INTO account_serial_counters (ownership, last_number)
          SELECT '公司', COALESCE(MAX(CAST(substr(account_serial, 3, length(account_serial) - 3) AS INTEGER)), 0)
          FROM accounts WHERE ${serialDigits('公司')}`),
        db.prepare(`INSERT OR IGNORE INTO account_serial_counters (ownership, last_number)
          SELECT '个人', COALESCE(MAX(CAST(substr(account_serial, 3, length(account_serial) - 3) AS INTEGER)), 0)
          FROM accounts WHERE ${serialDigits('个人')}`)
      ]);
    } catch (error) {
      console.warn('[d1] 公/私回填/計數器播種跳過（migration 0007 為權威）:', error?.message || error);
    }
    await db.batch([
      db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_account ON accounts(account)'),
      db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_serial_unique_except_voice_supplier ON accounts(account_serial) WHERE account_serial <> '配音供应商'"),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_account_serial ON accounts(account_serial)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_real_name ON accounts(real_name)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_account_type ON accounts(account_type)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_ownership ON accounts(ownership)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts(status)'),
      db.prepare('CREATE INDEX IF NOT EXISTS idx_account_credentials_type ON account_credentials(credential_type)'),
      db.prepare(`INSERT OR IGNORE INTO account_credentials (
        account, credential_type, password_encrypted, created_at, updated_at
      ) SELECT account, 'legacy', password_encrypted, created_at, updated_at
        FROM accounts WHERE password_encrypted <> ''`)
    ]);
    return true;
  })().catch((error) => {
    schemaReadyPromise = null;
    console.error('[d1] 运行时初始化数据库结构失败:', error);
    throw error;
  });

  return schemaReadyPromise;
}
