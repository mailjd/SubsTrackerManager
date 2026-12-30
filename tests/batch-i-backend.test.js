// @ts-check
/**
 * Batch I 後端：公/私含有推斷、帳號狀態、Admin 只讀 403、訂閱勾選新增帳號。
 * D1 以 minimal fake 驗證（未知 SQL throw）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import migrationSql from '../migrations/0009_account_status_ownership_contains.sql?raw';
import {
  inferOwnership,
  normalizeOwnership,
  normalizeAccountStatus,
  upsert,
  getByAccount,
  listOptions,
  listPaged,
  listAccountFacets,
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
    if (s.startsWith('INSERT OR IGNORE INTO account_serial_counters')) return [];
    if (s.startsWith('INSERT INTO account_serial_counters')) {
      const row = tables.account_serial_counters.find((r) => r.ownership === binds[0]);
      if (row) row.last_number = Math.max(row.last_number, binds[1]);
      else tables.account_serial_counters.push({ ownership: binds[0], last_number: binds[1] });
      return [];
    }
    if (s.startsWith('SELECT last_number FROM account_serial_counters')) {
      return tables.account_serial_counters.filter((r) => r.ownership === binds[0]);
    }
    if (s.includes('AS max_number FROM accounts')) return [{ max_number: 0 }];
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
    // listPaged count / list（只支援本測試用到的 status 篩選與排序）
    const applyStatusFilter = (rows) => {
      if (!s.includes('TRIM(a.status) IN')) return rows;
      const values = binds.filter((b) => b === '生效' || b === '停用');
      return rows.filter((r) => values.includes(String(r.status || '生效').trim()));
    };
    if (s.startsWith('SELECT COUNT(*) AS count FROM accounts a')) {
      return [{ count: applyStatusFilter(tables.accounts).length }];
    }
    if (s.startsWith('SELECT COALESCE(') && s.includes('TRIM(a.status)')) {
      const groups = new Map();
      for (const row of tables.accounts) {
        const value = String(row.status || '').trim();
        groups.set(value, (groups.get(value) || 0) + 1);
      }
      return [...groups.entries()].map(([value, count]) => ({ value, count }));
    }
    if (s.includes('FROM accounts a') && s.includes('has_tapnow')) {
      let rows = applyStatusFilter([...tables.accounts]);
      if (s.includes('ORDER BY a.status')) {
        const dir = s.includes('a.status COLLATE NOCASE ASC') ? 1 : -1;
        rows.sort((a, b) => String(a.status || '').localeCompare(String(b.status || '')) * dir);
      } else if (s.includes('ORDER BY a.updated_at')) {
        rows.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      } else if (s.includes('ORDER BY a.account_serial')) {
        rows.sort((a, b) => String(a.account_serial).localeCompare(String(b.account_serial)));
      } else {
        rows.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      }
      const limitMatch = s.match(/LIMIT (\d+)/);
      if (limitMatch) rows = rows.slice(0, Number(limitMatch[1]));
      else if (s.includes('LIMIT ? OFFSET ?')) rows = rows.slice(binds[binds.length - 1], binds[binds.length - 1] + binds[binds.length - 2]);
      return rows.map((r) => ({ ...r, has_tapnow: 0, has_jimeng: 0, has_wechat: 0, has_qq: 0, has_legacy: 0 }));
    }
    if (s.startsWith('SELECT account_serial, account,') && s.includes('WHERE account = ?')) {
      return tables.accounts.filter((r) => r.account === binds[0]);
    }
    if (s.startsWith('SELECT account_serial, account,') && s.includes('WHERE account_serial = ?')) {
      return tables.accounts.filter((r) => r.account_serial === binds[0]);
    }
    if (s.startsWith('SELECT COUNT(*) AS count FROM accounts')) return [{ count: tables.accounts.length }];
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

async function callAccounts(path, method = 'GET', body, { superAdmin = true } = {}) {
  const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}) };
  if (superAdmin) {
    const token = await generateJWT('admin', 'test-secret:superadmin', { ttlSeconds: 1800, extra: { role: 'superadmin' } });
    headers.Cookie = `superadmin_token=${token}`;
  }
  const res = await handleAccounts(new Request(`http://localhost/api${path}`, {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {})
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

describe('Batch I 公/私含有推斷', () => {
  it('含公司→公司、含个人→个人、其他留空；手動值優先', () => {
    expect(inferOwnership('XY公司01')).toBe('公司');
    expect(inferOwnership('某个人帐号')).toBe('个人');
    expect(inferOwnership('配音供应商')).toBe('');
    expect(inferOwnership('A-001')).toBe('');
    expect(normalizeOwnership('个人', 'XY公司01')).toBe('个人');
    expect(normalizeOwnership('', 'XY公司01')).toBe('公司');
  });
  it('migration 0009 additive：status 預設生效、含有回填、索引', () => {
    expect(migrationSql).toContain("ALTER TABLE accounts ADD COLUMN status TEXT NOT NULL DEFAULT '生效'");
    expect(migrationSql).toContain("account_serial LIKE '%公司%'");
    expect(migrationSql).toContain("account_serial LIKE '%个人%'");
    expect(migrationSql).toContain('idx_accounts_status');
    expect(migrationSql).not.toMatch(/DROP TABLE|DELETE FROM accounts/);
  });
  it('新增/編輯 ownership 空依序號含有推斷', async () => {
    await upsert(d1Env, { accountSerial: 'XY公司99', account: 'a@x' });
    expect((await getByAccount(d1Env, 'a@x')).ownership).toBe('公司');
    await upsert(d1Env, { accountSerial: '个人专用2', account: 'b@x', ownership: '' });
    expect((await getByAccount(d1Env, 'b@x')).ownership).toBe('个人');
  });
});

describe('Batch I 帳號狀態', () => {
  it('預設生效、明確停用保留、同步不覆蓋停用、無效值回生效', async () => {
    await upsert(d1Env, { accountSerial: 'S1', account: 's1@x' });
    expect((await getByAccount(d1Env, 's1@x')).status).toBe('生效');
    await upsert(d1Env, { accountSerial: 'S1', account: 's1@x', status: '停用' });
    expect((await getByAccount(d1Env, 's1@x')).status).toBe('停用');
    await syncFromSubscription(d1Env, { id: 'sub1', accountSerial: 'S1', account: 's1@x' });
    expect((await getByAccount(d1Env, 's1@x')).status).toBe('停用');
    expect(normalizeAccountStatus('其他')).toBe('生效');
    expect(normalizeAccountStatus('', '停用')).toBe('停用');
  });
  it('listOptions 帶 status（訂閱表單停用提示來源）；狀態篩選/facet/排序', async () => {
    await upsert(d1Env, { accountSerial: 'S1', account: 'on@x', status: '生效' });
    await upsert(d1Env, { accountSerial: 'S2', account: 'off@x', status: '停用' });
    const options = await listOptions(d1Env);
    expect(options.find((o) => o.account === 'off@x').status).toBe('停用');
    const filtered = await listPaged(d1Env, { filters: { status: ['停用'] } });
    expect(filtered.items.map((i) => i.account)).toEqual(['off@x']);
    const facets = await listAccountFacets(d1Env, 'status');
    expect(facets.values).toEqual(expect.arrayContaining([
      { value: '生效', count: 1 }, { value: '停用', count: 1 }
    ]));
    const sorted = await listPaged(d1Env, { sortKey: 'status', sortDir: 'asc' });
    expect(sorted.items.map((i) => i.status)).toEqual(['停用', '生效'].sort((a, b) => a.localeCompare(b)));
  });
  it('導入 status：明確值寫入、空白不洗回生效', async () => {
    await upsert(d1Env, { accountSerial: 'S1', account: 'off@x', status: '停用' });
    const { body } = await callAccounts('/accounts/import', 'POST', {
      rows: [
        { __sourceRow: 2, accountSerial: 'S1', account: 'off@x', realName: '新名' },
        { __sourceRow: 3, accountSerial: 'S2', account: 'new@x', status: '停用' },
        { __sourceRow: 4, accountSerial: 'S3', account: 'plain@x' }
      ]
    });
    expect(body.failed).toBe(0);
    expect((await getByAccount(d1Env, 'off@x')).status).toBe('停用');
    expect((await getByAccount(d1Env, 'new@x')).status).toBe('停用');
    expect((await getByAccount(d1Env, 'plain@x')).status).toBe('生效');
  });
});

describe('Batch I Admin 只讀', () => {
  it('所有帳號寫 API 對非 SuperAdmin 回 403，讀取不受限', async () => {
    await upsert(d1Env, { accountSerial: 'S1', account: 'a@x' });
    const writes = [
      ['/accounts', 'POST', { accountSerial: 'S2', account: 'b@x' }],
      ['/accounts/item?account=a%40x', 'PUT', { accountSerial: 'S1', account: 'a@x', status: '停用' }],
      ['/accounts/item?account=a%40x', 'DELETE', undefined],
      ['/accounts/import', 'POST', { rows: [{ accountSerial: 'S3', account: 'c@x' }] }],
      ['/accounts/bulk-delete', 'POST', { accounts: ['a@x'] }],
      ['/accounts/backups/1/restore', 'POST', { confirm: 'RESTORE' }],
      ['/accounts/S1', 'PUT', { account: 'a@x' }],
      ['/accounts/S1', 'DELETE', undefined]
    ];
    for (const [path, method, body] of writes) {
      const { res } = await callAccounts(path, method, body, { superAdmin: false });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await getByAccount(d1Env, 'a@x')).status).toBe('生效');
    const read = await callAccounts('/accounts/options', 'GET', undefined, { superAdmin: false });
    expect(read.res.status).toBe(200);
    const list = await callAccounts('/accounts', 'GET', undefined, { superAdmin: false });
    expect(list.res.status).toBe(200);
  });
  it('SuperAdmin 可切換狀態（PUT item）', async () => {
    await upsert(d1Env, { accountSerial: 'S1', account: 'a@x' });
    const { res, body } = await callAccounts('/accounts/item?account=a%40x', 'PUT', {
      accountSerial: 'S1', account: 'a@x', status: '停用', ownership: '公司'
    });
    expect(res.status).toBe(200);
    expect(body.account.status).toBe('停用');
    expect((await getByAccount(d1Env, 'a@x')).status).toBe('停用');
  });
});

describe('Batch I 訂閱勾選新增帳號（Admin 唯一例外路徑）', () => {
  it('syncFromSubscription onlyIfExists 不自動新建、既有帳號仍同步', async () => {
    const skipped = await syncFromSubscription(d1Env,
      { id: 's1', accountSerial: 'NEW公司1', account: 'new@x' }, { onlyIfExists: true });
    expect(skipped).toMatchObject({ success: true, skipped: true, reason: 'account_not_exists' });
    expect(await getByAccount(d1Env, 'new@x')).toBeNull();
    // 勾選路徑（upsert 直寫 repo）新建：狀態預設生效、公/私含有推斷、updated_at 最新排最頂
    await upsert(d1Env, { accountSerial: 'OLD1', account: 'old@x' });
    await new Promise((r) => setTimeout(r, 1100));
    await upsert(d1Env, { accountSerial: 'NEW公司1', account: 'new@x', realName: '', accountType: '' },
      { action: 'subscription_opt_in_import' });
    const created = await getByAccount(d1Env, 'new@x');
    expect(created).toMatchObject({ status: '生效', ownership: '公司' });
    const page = await listPaged(d1Env, { sortKey: 'updatedAt', sortDir: 'desc' });
    expect(page.items[0].account).toBe('new@x');
  });
});
