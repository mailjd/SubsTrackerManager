// @ts-check
/**
 * Batch J 後端（v03.06.05）：基礎資料庫導入對比/新增/跳過/覆蓋語意、
 * 覆蓋需二次確認、帳號庫 SuperAdmin 導出含明文密碼、Admin 導出 403。
 * 基礎資料庫走 KV fallback + 真實路由；帳號導出用 minimal fake D1。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import { getMenuOptions, setMenuOptions, previewMenuImport, importMenuOptions, MENU_GROUP_DISPLAY_ORDER, MENU_GROUP_LABELS } from '../src/data/menu-options.js';
import { upsert } from '../src/data/accounts.repo.js';
import { handleAccounts } from '../src/api/handlers/accounts.js';
import { generateJWT } from '../src/core/auth.js';
import { encryptCredential } from '../src/core/credentials.js';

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

async function loginCookie() {
  const res = await app.request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password' })
  }, env);
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

async function api(cookie, path, method = 'GET', body) {
  const res = await app.request(path, {
    method,
    headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  }, env);
  return { res, body: await res.json() };
}

const SEED = {
  subscriptionNames: ['Alpha', 'Beta'],
  subscriptionTypes: ['开会员'],
  categories: ['未完成', '已完成'],
  memberLevels: ['Pro会员'],
  users: ['张三', '李四']
};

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
    if (s.startsWith('SELECT account_serial, account, real_name') && s.includes('ORDER BY account_serial')) {
      return [...tables.accounts].sort((a, b) => String(a.account_serial).localeCompare(String(b.account_serial)));
    }
    if (s.startsWith('SELECT account, credential_type, password_encrypted FROM account_credentials')) {
      return [...tables.account_credentials];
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

async function callAccounts(path, { superAdmin = true } = {}) {
  const headers = {};
  if (superAdmin) {
    const token = await generateJWT('admin', 'test-secret:superadmin', { ttlSeconds: 1800, extra: { role: 'superadmin' } });
    headers.Cookie = `superadmin_token=${token}`;
  }
  const res = await handleAccounts(new Request(`http://localhost/api${path}`, { method: 'GET', headers }), d1Env, path.split('?')[0]);
  return { res, body: await res.json() };
}

beforeEach(async () => {
  await clearKv();
  fakeDb.tables.accounts.length = 0;
  fakeDb.tables.account_credentials.length = 0;
  fakeDb.tables.account_history.length = 0;
  fakeDb.tables.account_serial_counters.length = 0;
});

describe('Batch J 需求5 基礎資料庫導入', () => {
  it('五組顯示順序與標籤（模板/導出欄位）', () => {
    expect(MENU_GROUP_DISPLAY_ORDER).toEqual(['users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories']);
    expect(MENU_GROUP_DISPLAY_ORDER.map((g) => MENU_GROUP_LABELS[g]))
      .toEqual(['使用人', '訂閱名稱', '會員級別', '訂閱類型', '分類標籤']);
  });

  it('對比預覽：新增/跳過/檔內重複，不寫入', async () => {
    await setMenuOptions(env, SEED);
    const diff = await previewMenuImport(env, {
      users: ['张三', '王五', '王五'],
      categories: ['已完成', '新分类']
    });
    expect(diff.totals).toMatchObject({ add: 2, skip: 2, remove: 0, duplicateInFile: 1 });
    expect(diff.groups.users.add).toEqual(['王五']);
    expect(diff.groups.users.skip).toEqual(['张三']);
    expect((await getMenuOptions(env)).users).toEqual(['张三', '李四']);
  });

  it('不勾覆蓋套用：只新增、相同跳過、絕不刪除、未包含組別不動', async () => {
    await setMenuOptions(env, SEED);
    const { diff, menus } = await importMenuOptions(env, { users: ['王五', '张三'] });
    expect(diff.totals).toMatchObject({ add: 1, skip: 1, remove: 0 });
    expect(menus.users).toEqual(['张三', '李四', '王五']);
    expect(menus.categories).toEqual(SEED.categories);
    expect((await getMenuOptions(env)).users).toEqual(['张三', '李四', '王五']);
  });

  it('覆蓋套用：包含組別整組取代（含排序、刪除未包含項），未包含組別不動', async () => {
    await setMenuOptions(env, SEED);
    const { diff, menus } = await importMenuOptions(env,
      { users: ['李四', '赵六'], categories: ['已完成'] }, { overwrite: true });
    expect(diff.totals).toMatchObject({ add: 1, skip: 2, remove: 2 });
    expect(diff.groups.users.remove).toEqual(['张三']);
    expect(diff.groups.categories.remove).toEqual(['未完成']);
    expect(menus.users).toEqual(['李四', '赵六']);
    expect(menus.categories).toEqual(['已完成']);
    expect(menus.subscriptionNames).toEqual(SEED.subscriptionNames);
    // categories legacy KV 同步
    expect(JSON.parse(await env.SUBSCRIPTIONS_KV.get('categories'))).toEqual(['已完成']);
  });

  it('API：預覽/套用分開，覆蓋未二次確認回 400 且不寫入', async () => {
    await setMenuOptions(env, SEED);
    const cookie = await loginCookie();
    const preview = await api(cookie, '/api/menu-options/import-preview', 'POST', {
      menus: { users: ['王五'] }, overwrite: true
    });
    expect(preview.res.status).toBe(200);
    expect(preview.body.diff.totals).toMatchObject({ add: 1, remove: 2 });

    const unconfirmed = await api(cookie, '/api/menu-options/import', 'POST', {
      menus: { users: ['王五'] }, overwrite: true
    });
    expect(unconfirmed.res.status).toBe(400);
    expect((await getMenuOptions(env)).users).toEqual(['张三', '李四']);

    const applied = await api(cookie, '/api/menu-options/import', 'POST', {
      menus: { users: ['王五'] }, overwrite: true, confirmOverwrite: true
    });
    expect(applied.res.status).toBe(200);
    expect(applied.body.menus.users).toEqual(['王五']);
    expect(Array.isArray(applied.body.items)).toBe(true);

    const bad = await api(cookie, '/api/menu-options/import', 'POST', { menus: { unknownGroup: ['x'] } });
    expect(bad.res.status).toBe(400);
  });

  it('導出再導入：完整五組相同內容全跳過、零刪除', async () => {
    await setMenuOptions(env, SEED);
    const exported = await getMenuOptions(env);
    const diff = await previewMenuImport(env, exported, true);
    expect(diff.totals.add).toBe(0);
    expect(diff.totals.remove).toBe(0);
    expect(diff.totals.skip).toBe(8);
  });
});

describe('Batch J 需求6 帳號庫 SuperAdmin 導出', () => {
  it('Admin 導出 403；SuperAdmin 導出全部欄位含明文密碼', async () => {
    await upsert(d1Env, {
      accountSerial: '公司01號', account: 'a@x', realName: '张三', accountType: '邮箱',
      ownership: '公司', status: '停用',
      credentialsEncrypted: {
        tapnow: await encryptCredential('tap-pass', 'test-key'),
        jimeng: await encryptCredential('jm-pass', 'test-key')
      },
      legacyPasswordEncrypted: await encryptCredential('legacy-pass', 'test-key')
    });
    await upsert(d1Env, { accountSerial: '个人01號', account: 'b@x' });

    const admin = await callAccounts('/accounts/export', { superAdmin: false });
    expect(admin.res.status).toBe(403);
    expect(JSON.stringify(admin.body)).not.toContain('tap-pass');

    const { res, body } = await callAccounts('/accounts/export');
    expect(res.status).toBe(200);
    expect(body.total).toBe(2);
    const first = body.items.find((i) => i.account === 'a@x');
    expect(first).toMatchObject({
      accountSerial: '公司01號', realName: '张三', accountType: '邮箱',
      tapnowPassword: 'tap-pass', jimengPassword: 'jm-pass',
      wechatPassword: '', qqPassword: '', legacyPassword: 'legacy-pass',
      ownership: '公司', status: '停用'
    });
    expect(first.createdAt).toBeTruthy();
    expect(first.updatedAt).toBeTruthy();
    const second = body.items.find((i) => i.account === 'b@x');
    expect(second.status).toBe('生效');
  });
});
