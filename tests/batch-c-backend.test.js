// @ts-check
/**
 * Batch C 後端：公/私 ownership、序號計數器分配/預覽、匯入推斷、舊備份還原。
 * 測試環境只有 KV 綁定，D1 路徑以 minimal fake D1 驗證（未知 SQL throw）。
 * Migration SQL 本身另以檔案內容斷言 + 開發時 sqlite3 實跑驗證。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import migrationSql from '../migrations/0007_account_ownership_serial_counters.sql?raw';
import {
  inferOwnership,
  normalizeOwnership,
  parseSerialNumber,
  formatAccountSerial,
  previewNextSerial,
  allocateNextSerial,
  upsert,
  getByAccount,
  listPaged,
  deleteAccount,
  restoreAccounts,
  syncFromSubscription
} from '../src/data/accounts.repo.js';
import { handleAccounts } from '../src/api/handlers/accounts.js';
import { generateJWT } from '../src/core/auth.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'password',
    JWT_SECRET: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key',
    TIMEZONE: 'UTC'
  }));
}

function createFakeD1() {
  const tables = { accounts: [], account_credentials: [], account_history: [], account_serial_counters: [] };
  const parseNum = (ownership, serial) => {
    const m = String(serial || '').match(new RegExp(`^${ownership}(\\d+)號$`));
    return m ? Number(m[1]) : null;
  };
  function exec(sql, binds) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(CREATE|DROP TABLE|ALTER TABLE)/.test(s)) return [];
    if (s.startsWith('PRAGMA table_info(accounts)')) {
      return ['account', 'account_serial', 'real_name', 'account_type', 'ownership', 'status']
        .map((name) => ({ name, pk: name === 'account' ? 1 : 0 }));
    }
    if (s.startsWith('PRAGMA table_info(account_credentials)')) {
      return [{ name: 'account', pk: 1 }, { name: 'credential_type', pk: 2 }];
    }
    if (s.startsWith("UPDATE accounts SET ownership = '")) {
      const ownership = s.includes("'公司'") ? '公司' : '个人';
      for (const row of tables.accounts) {
        if (!row.ownership && String(row.account_serial || '').includes(ownership)) row.ownership = ownership;
      }
      return [];
    }
    if (s.startsWith('INSERT OR IGNORE INTO account_serial_counters')) {
      const ownership = s.includes("SELECT '公司'") ? '公司' : '个人';
      if (!tables.account_serial_counters.some((r) => r.ownership === ownership)) {
        const nums = tables.accounts.map((r) => parseNum(ownership, r.account_serial)).filter((n) => n !== null);
        tables.account_serial_counters.push({ ownership, last_number: nums.length ? Math.max(...nums) : 0 });
      }
      return [];
    }
    if (s.startsWith('INSERT INTO account_serial_counters')) {
      const row = tables.account_serial_counters.find((r) => r.ownership === binds[0]);
      if (row) row.last_number = Math.max(row.last_number, binds[1]);
      else tables.account_serial_counters.push({ ownership: binds[0], last_number: binds[1] });
      return [];
    }
    if (s.startsWith('SELECT last_number FROM account_serial_counters')) {
      return tables.account_serial_counters.filter((r) => r.ownership === binds[0]);
    }
    if (s.includes('AS max_number FROM accounts')) {
      const ownership = s.includes("'公司*號'") ? '公司' : '个人';
      const nums = tables.accounts.map((r) => parseNum(ownership, r.account_serial)).filter((n) => n !== null);
      return [{ max_number: nums.length ? Math.max(...nums) : 0 }];
    }
    if (s.startsWith('INSERT OR IGNORE INTO account_credentials')) return [];
    if (s.startsWith('INSERT INTO account_credentials')) {
      const row = tables.account_credentials.find((r) => r.account === binds[0] && r.credential_type === binds[1]);
      if (row) { row.password_encrypted = binds[2]; row.updated_at = binds[4]; }
      else tables.account_credentials.push({ account: binds[0], credential_type: binds[1], password_encrypted: binds[2], created_at: binds[3], updated_at: binds[4] });
      return [];
    }
    if (s.startsWith('DELETE FROM account_credentials WHERE account=? AND credential_type=?')) {
      tables.account_credentials = tables.account_credentials.filter((r) => !(r.account === binds[0] && r.credential_type === binds[1]));
      return [];
    }
    if (s.startsWith('DELETE FROM account_credentials WHERE account=?')) {
      tables.account_credentials = tables.account_credentials.filter((r) => r.account !== binds[0]);
      return [];
    }
    if (s.startsWith('SELECT credential_type, password_encrypted FROM account_credentials')) {
      return tables.account_credentials.filter((r) => r.account === binds[0]);
    }
    if (s.startsWith('INSERT INTO account_history')) { tables.account_history.push({ binds }); return []; }
    if (s.startsWith('INSERT INTO subscriptions_current') || s.startsWith('INSERT INTO subscription_history') || s.startsWith('INSERT INTO schema_meta')) return [];
    if (s.startsWith('SELECT COUNT(*) AS count FROM subscriptions_current')) return [{ count: 0 }];
    if (s.startsWith('INSERT INTO accounts')) {
      const [account, account_serial, password_encrypted, source_subscription_id, created_at, updated_at, real_name, account_type, ownership, status] = binds;
      const row = tables.accounts.find((r) => r.account === account);
      if (row) Object.assign(row, { account_serial, password_encrypted, source_subscription_id, updated_at, real_name, account_type, ownership, status });
      else tables.accounts.push({ account, account_serial, password_encrypted, source_subscription_id, created_at, updated_at, real_name, account_type, ownership, status });
      return [];
    }
    if (s.startsWith('UPDATE accounts SET account_serial=?')) {
      const [account_serial, account, password_encrypted, real_name, account_type, ownership, status, updated_at, oldAccount] = binds;
      const row = tables.accounts.find((r) => r.account === oldAccount);
      if (row) Object.assign(row, { account_serial, account, password_encrypted, real_name, account_type, ownership, status, updated_at });
      return [];
    }
    if (s.startsWith('UPDATE account_credentials SET account=?')) {
      for (const row of tables.account_credentials) if (row.account === binds[1]) row.account = binds[0];
      return [];
    }
    if (s.startsWith('DELETE FROM accounts WHERE account=?')) {
      tables.accounts = tables.accounts.filter((r) => r.account !== binds[0]);
      return [];
    }
    if (s.startsWith('SELECT COUNT(*) AS count FROM accounts')) {
      let rows = tables.accounts;
      if (s.includes('LIKE')) {
        const q = String(binds[0]).replace(/%/g, '');
        rows = rows.filter((r) => [r.account_serial, r.account, r.real_name, r.account_type, r.ownership, r.status]
          .some((v) => String(v || '').includes(q)));
      }
      return [{ count: rows.length }];
    }
    if (s.includes('FROM accounts a')) {
      let rows = [...tables.accounts];
      let rest = binds;
      if (s.includes('LIKE')) {
        const q = String(binds[0]).replace(/%/g, '');
        rows = rows.filter((r) => [r.account_serial, r.account, r.real_name, r.account_type, r.ownership, r.status]
          .some((v) => String(v || '').includes(q)));
        rest = binds.slice(6);
      }
      const sortOwnership = s.includes('a.ownership COLLATE');
      const desc = s.includes('DESC');
      rows.sort((a, b) => {
        const key = sortOwnership ? 'ownership' : 'updated_at';
        const cmp = String(a[key] || '').localeCompare(String(b[key] || ''));
        return desc && !sortOwnership ? -cmp : cmp;
      });
      const [limit, offset] = rest;
      return rows.slice(offset, offset + limit).map((r) => ({
        ...r, has_tapnow: 0, has_jimeng: 0, has_wechat: 0, has_qq: 0, has_legacy: 0
      }));
    }
    if (s.includes('FROM accounts') && s.includes('WHERE account_serial = ?')) {
      return tables.accounts.filter((r) => r.account_serial === binds[0]);
    }
    if (s.includes('FROM accounts') && s.includes('WHERE account = ?')) {
      return tables.accounts.filter((r) => r.account === binds[0]);
    }
    if (s.startsWith('SELECT DISTINCT TRIM(account_type)')) {
      return [...new Set(tables.accounts.map((r) => String(r.account_type || '').trim()).filter(Boolean))]
        .sort().map((account_type) => ({ account_type }));
    }
    throw new Error(`fake D1 未支援 SQL: ${s}`);
  }
  return {
    tables,
    prepare(sql) {
      const stmt = {
        binds: [],
        bind(...args) { stmt.binds = args; return stmt; },
        async first() { return exec(sql, stmt.binds)[0] ?? null; },
        async all() { return { results: exec(sql, stmt.binds) }; },
        async run() { exec(sql, stmt.binds); return { success: true, meta: {} }; }
      };
      return stmt;
    },
    async batch(statements) {
      for (const stmt of statements) await stmt.run();
      return statements.map(() => ({ success: true }));
    }
  };
}

const fakeDb = createFakeD1();
const d1Env = { SUBSCRIPTIONS_KV: env.SUBSCRIPTIONS_KV, SUBSCRIPTIONS_DB: fakeDb };

async function callAccounts(path, method = 'GET', body) {
  const token = await generateJWT('admin', 'test-secret:superadmin', { ttlSeconds: 1800, extra: { role: 'superadmin' } });
  const res = await handleAccounts(new Request(`http://localhost/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: `superadmin_token=${token}` },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), d1Env, path.split('?')[0]);
  return { res, body: await res.json() };
}

beforeEach(async () => {
  await clearKv();
  fakeDb.tables.accounts.length = 0;
  fakeDb.tables.account_credentials.length = 0;
  fakeDb.tables.account_history.length = 0;
  fakeDb.tables.account_serial_counters.length = 0;
});

describe('Batch C ownership 純函數與 migration', () => {
  it('inferOwnership 依序號含有公司/个人判斷（Batch I）', () => {
    expect(inferOwnership('公司01號')).toBe('公司');
    expect(inferOwnership('公司123號')).toBe('公司');
    expect(inferOwnership('个人7號')).toBe('个人');
    expect(inferOwnership('配音供应商')).toBe('');
    expect(inferOwnership('公司號')).toBe('公司');
    expect(inferOwnership('XY公司帳號')).toBe('公司');
    expect(inferOwnership('某个人用')).toBe('个人');
    expect(inferOwnership('A-001')).toBe('');
  });
  it('normalize/parse/format', () => {
    expect(normalizeOwnership('个人', '公司01號')).toBe('个人');
    expect(normalizeOwnership('', '公司01號')).toBe('公司');
    expect(normalizeOwnership('其他', 'A-001')).toBe('');
    expect(parseSerialNumber('公司', '公司09號')).toBe(9);
    expect(parseSerialNumber('个人', '公司09號')).toBeNull();
    expect(formatAccountSerial('公司', 1)).toBe('公司01號');
    expect(formatAccountSerial('个人', 100)).toBe('个人100號');
  });
  it('migration 0007 additive：加欄、計數器表、前綴回填、播種、索引', () => {
    const sql = migrationSql;
    expect(sql).toContain('ALTER TABLE accounts ADD COLUMN ownership');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS account_serial_counters');
    expect(sql).toContain("UPDATE accounts SET ownership = '公司'");
    expect(sql).toContain("UPDATE accounts SET ownership = '个人'");
    expect(sql).toContain('INSERT OR IGNORE INTO account_serial_counters');
    expect(sql).toContain('idx_accounts_ownership');
    expect(sql).not.toMatch(/DROP TABLE|DELETE FROM accounts/);
  });
});

describe('Batch C 序號計數器', () => {
  it('預覽以現存最大+1，分配推進計數器，刪除最大號不重用', async () => {
    await upsert(d1Env, { accountSerial: '公司03號', account: 'a@x', ownership: '公司' });
    expect((await previewNextSerial(d1Env, '公司')).accountSerial).toBe('公司04號');
    const allocated = await allocateNextSerial(d1Env, '公司');
    expect(allocated.accountSerial).toBe('公司04號');
    await upsert(d1Env, { accountSerial: allocated.accountSerial, account: 'b@x', ownership: '公司' });
    await deleteAccount(d1Env, 'b@x');
    expect((await previewNextSerial(d1Env, '公司')).accountSerial).toBe('公司05號');
  });
  it('手改大序號推進計數器；>99 三位數；無效公/私拒絕', async () => {
    await upsert(d1Env, { accountSerial: '个人99號', account: 'c@x', ownership: '个人' });
    expect((await allocateNextSerial(d1Env, '个人')).accountSerial).toBe('个人100號');
    expect((await previewNextSerial(d1Env, '其他')).success).toBe(false);
    const { res } = await callAccounts('/accounts/next-serial?ownership=' + encodeURIComponent('其他'));
    expect(res.status).toBe(400);
    const ok = await callAccounts('/accounts/next-serial?ownership=' + encodeURIComponent('公司'));
    expect(ok.body).toMatchObject({ success: true, ownership: '公司', accountSerial: '公司01號' });
  });
});

describe('Batch C 新增帳號 API 分配', () => {
  it('未提供序號依公/私自動分配並回傳 ownership', async () => {
    const { res, body } = await callAccounts('/accounts', 'POST', { account: 'new@x', ownership: '个人' });
    expect(res.status).toBe(201);
    expect(body.account).toMatchObject({ accountSerial: '个人01號', ownership: '个人' });
  });
  it('預覽值衝突（autoSerial）自動取下一號；手改衝突 409；手改序號尊重', async () => {
    await upsert(d1Env, { accountSerial: '公司01號', account: 'taken@x', ownership: '公司' });
    const auto = await callAccounts('/accounts', 'POST', {
      accountSerial: '公司01號', account: 'auto@x', ownership: '公司', autoSerial: true
    });
    expect(auto.res.status).toBe(201);
    expect(auto.body.account.accountSerial).toBe('公司02號');
    const manualConflict = await callAccounts('/accounts', 'POST', {
      accountSerial: '公司01號', account: 'manual@x', ownership: '公司'
    });
    expect(manualConflict.res.status).toBe(409);
    const manual = await callAccounts('/accounts', 'POST', {
      accountSerial: 'A-001', account: 'free@x', ownership: '个人'
    });
    expect(manual.res.status).toBe(201);
    expect(manual.body.account).toMatchObject({ accountSerial: 'A-001', ownership: '个人' });
  });
  it('編輯改公/私不重編序號', async () => {
    await upsert(d1Env, { accountSerial: '公司05號', account: 'edit@x', ownership: '公司' });
    const { res, body } = await callAccounts('/accounts/item?account=' + encodeURIComponent('edit@x'), 'PUT', {
      accountSerial: '公司05號', account: 'edit@x', ownership: '个人'
    });
    expect(res.status).toBe(200);
    expect(body.account).toMatchObject({ accountSerial: '公司05號', ownership: '个人' });
    expect((await getByAccount(d1Env, 'edit@x')).ownership).toBe('个人');
  });
});

describe('Batch C 匯入/還原/同步推斷與搜尋排序', () => {
  it('匯入明確公/私保留、缺欄依前綴推斷', async () => {
    const { body } = await callAccounts('/accounts/import', 'POST', {
      rows: [
        { __sourceRow: 2, accountSerial: 'X-1', account: 'imp1@x', ownership: '个人' },
        { __sourceRow: 3, accountSerial: '公司08號', account: 'imp2@x' },
        { __sourceRow: 4, accountSerial: '配音供应商', account: 'imp3@x' }
      ]
    });
    expect(body.created).toBe(3);
    expect((await getByAccount(d1Env, 'imp1@x')).ownership).toBe('个人');
    expect((await getByAccount(d1Env, 'imp2@x')).ownership).toBe('公司');
    expect((await getByAccount(d1Env, 'imp3@x')).ownership).toBe('');
  });
  it('舊備份無 ownership 還原依前綴推斷；訂閱同步推斷', async () => {
    const result = await restoreAccounts(d1Env, [
      { accountSerial: '个人03號', account: 'old1@x' },
      { accountSerial: 'B-2', account: 'old2@x', ownership: '公司' }
    ]);
    expect(result).toMatchObject({ success: true, imported: 2 });
    expect((await getByAccount(d1Env, 'old1@x')).ownership).toBe('个人');
    expect((await getByAccount(d1Env, 'old2@x')).ownership).toBe('公司');
    await syncFromSubscription(d1Env, { id: 's1', accountSerial: '公司09號', account: 'sync@x' });
    expect((await getByAccount(d1Env, 'sync@x')).ownership).toBe('公司');
  });
  it('listPaged 搜尋包含公/私且可依 ownership 排序', async () => {
    await upsert(d1Env, { accountSerial: '公司01號', account: 'p1@x', ownership: '公司' });
    await upsert(d1Env, { accountSerial: '个人01號', account: 'p2@x', ownership: '个人' });
    const search = await listPaged(d1Env, { q: '个人' });
    expect(search.items.map((i) => i.account)).toEqual(['p2@x']);
    expect(search.items[0].ownership).toBe('个人');
    const sorted = await listPaged(d1Env, { sortKey: 'ownership', sortDir: 'asc' });
    expect(sorted.items.map((i) => i.ownership)).toEqual(['个人', '公司'].sort((a, b) => a.localeCompare(b)));
  });
});
