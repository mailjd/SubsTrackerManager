// @ts-check
/**
 * Batch B 後端：基礎資料庫 menu-options 明細/改名/排序、categories legacy 同步、
 * 帳號類型 distinct、備份 merge 五組。
 *
 * 測試環境只有 KV 綁定（vitest.config.js 未綁 D1），因此：
 * - API 層測試走真實路由 + KV fallback 路徑；
 * - D1 路徑用下方 minimal fake D1 直接測 data 層與 handler，
 *   fake 只實作本批用到的 SQL 語意，未知 SQL 直接 throw，避免假通過。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as subRepo from '../src/data/subscriptions.repo.js';
import {
  getMenuOptions,
  getMenuOptionItems,
  setMenuOptions,
  removeMenuOption,
  resetMenuOptions,
  renameMenuOption,
  reorderMenuOptions
} from '../src/data/menu-options.js';
import { listAccountTypes } from '../src/data/accounts.repo.js';
import { handleExtraRoutes } from '../src/api/handlers/extras.js';
import { handleAccounts } from '../src/api/handlers/accounts.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'password',
    JWT_SECRET: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key',
    TIMEZONE: 'UTC'
  }));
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

const SEED_MENUS = {
  subscriptionNames: ['Alpha', 'Beta', 'Gamma'],
  subscriptionTypes: ['开会员', '充积分'],
  categories: ['未完成', '已完成'],
  memberLevels: ['Pro会员', 'Plus会员'],
  users: ['张三', '李四']
};

beforeEach(clearKv);

describe('Batch B menu-options API（KV fallback）', () => {
  it('GET 回傳 menus 相容形狀與 items 明細（固定 group 順序、sortOrder、updatedAt 欄位）', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, SEED_MENUS);
    const { res, body } = await api(cookie, '/api/menu-options');
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.menus).toEqual(SEED_MENUS);
    expect([...new Set(body.items.map((item) => item.group))]).toEqual([
      'subscriptionNames', 'subscriptionTypes', 'categories', 'memberLevels', 'users'
    ]);
    expect(body.items.filter((item) => item.group === 'subscriptionNames')).toEqual([
      { group: 'subscriptionNames', value: 'Alpha', sortOrder: 0, updatedAt: null, strikethrough: false, originalSerial: null },
      { group: 'subscriptionNames', value: 'Beta', sortOrder: 1, updatedAt: null, strikethrough: false, originalSerial: null },
      { group: 'subscriptionNames', value: 'Gamma', sortOrder: 2, updatedAt: null, strikethrough: false, originalSerial: null }
    ]);
  });

  it('rename 成功保留排序位置且不連動訂閱記錄', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, SEED_MENUS);
    await subRepo.save(env, {
      id: 'sub-rename', name: 'Beta', memberLevel: 'Pro会员', category: '未完成',
      expiryDate: '2027-01-01T00:00:00.000Z', isActive: true, currency: 'CNY', amount: 10,
      paymentHistory: []
    });
    const { res, body } = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'memberLevels', oldName: 'Pro会员', newName: '  Pro版  '
    });
    expect(res.status).toBe(200);
    expect(body.menus.memberLevels).toEqual(['Pro版', 'Plus会员']);
    expect(body.items.find((item) => item.value === 'Pro版'))
      .toEqual({ group: 'memberLevels', value: 'Pro版', sortOrder: 0, updatedAt: null, strikethrough: false, originalSerial: null });
    const sub = await subRepo.getById(env, 'sub-rename');
    expect(sub.memberLevel).toBe('Pro会员');
    expect(sub.name).toBe('Beta');
  });

  it('rename 重名 409、舊值不存在 404、無效 group/空新名 400', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, SEED_MENUS);
    const conflict = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'users', oldName: '张三', newName: '李四'
    });
    expect(conflict.res.status).toBe(409);
    expect(conflict.body.success).toBe(false);
    const missing = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'users', oldName: '王五', newName: '赵六'
    });
    expect(missing.res.status).toBe(404);
    const badGroup = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'nope', oldName: '张三', newName: '赵六'
    });
    expect(badGroup.res.status).toBe(400);
    const empty = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'users', oldName: '张三', newName: '   '
    });
    expect(empty.res.status).toBe(400);
    expect((await getMenuOptions(env)).users).toEqual(['张三', '李四']);
  });

  it('reorder 持久化，非法排列（缺項/多項/重複）拒絕且不寫入', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, SEED_MENUS);
    const ok = await api(cookie, '/api/menu-options/reorder', 'POST', {
      group: 'subscriptionNames', values: ['Gamma', 'Alpha', 'Beta']
    });
    expect(ok.res.status).toBe(200);
    expect(ok.body.menus.subscriptionNames).toEqual(['Gamma', 'Alpha', 'Beta']);
    const again = await api(cookie, '/api/menu-options');
    expect(again.body.menus.subscriptionNames).toEqual(['Gamma', 'Alpha', 'Beta']);
    expect(again.body.items.filter((item) => item.group === 'subscriptionNames')
      .map((item) => [item.value, item.sortOrder]))
      .toEqual([['Gamma', 0], ['Alpha', 1], ['Beta', 2]]);

    for (const values of [['Gamma', 'Alpha'], ['Gamma', 'Alpha', 'Beta', 'Delta'], ['Gamma', 'Gamma', 'Beta']]) {
      const bad = await api(cookie, '/api/menu-options/reorder', 'POST', {
        group: 'subscriptionNames', values
      });
      expect(bad.res.status).toBe(400);
      expect(bad.body.success).toBe(false);
    }
    expect((await getMenuOptions(env)).subscriptionNames).toEqual(['Gamma', 'Alpha', 'Beta']);
  });

  it('categories 改名/刪除/新增後 legacy KV 同步，舊值不復活', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, SEED_MENUS);
    await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['旧残留', '未完成']));

    const renamed = await api(cookie, '/api/menu-options/rename', 'POST', {
      group: 'categories', oldName: '未完成', newName: '待处理'
    });
    expect(renamed.res.status).toBe(200);
    let legacy = await api(cookie, '/api/categories');
    expect(legacy.body.categories).toEqual(['已完成', '待处理'].sort());
    expect(legacy.body.categories).not.toContain('旧残留');
    expect(legacy.body.categories).not.toContain('未完成');

    await api(cookie, '/api/menu-options', 'DELETE', { group: 'categories', name: '已完成' });
    legacy = await api(cookie, '/api/categories');
    expect(legacy.body.categories).toEqual(['待处理']);

    await api(cookie, '/api/menu-options', 'POST', { group: 'categories', name: '新分类' });
    legacy = await api(cookie, '/api/categories');
    expect(legacy.body.categories).toEqual(['待处理', '新分类'].sort());
  });
});

describe('Batch B 備份 merge 五組', () => {
  it('merge 保留 memberLevels/users 現值並合併備份值，不重置為預設', async () => {
    const cookie = await loginCookie();
    await setMenuOptions(env, {
      ...SEED_MENUS,
      memberLevels: ['自定义级别'],
      users: ['自定义用户']
    });
    const { res, body } = await api(cookie, '/api/restore', 'POST', {
      mode: 'merge',
      backup: {
        format: 'substracker-backup',
        version: 5,
        subscriptions: [{ id: 'bk-1', name: 'Delta', expiryDate: '2027-01-01T00:00:00.000Z' }],
        // 舊備份缺少 users；memberLevels 只有備份新增值
        menuOptions: {
          subscriptionNames: ['Delta'],
          memberLevels: ['备份级别']
        }
      }
    });
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    const menus = await getMenuOptions(env);
    expect(menus.memberLevels).toEqual(['自定义级别', '备份级别']);
    expect(menus.users).toEqual(['自定义用户']);
    expect(menus.subscriptionNames).toEqual(['Alpha', 'Beta', 'Gamma', 'Delta']);
    expect(menus.categories).toEqual(SEED_MENUS.categories);
    expect(menus.subscriptionTypes).toEqual(SEED_MENUS.subscriptionTypes);
  });
});

/** Minimal fake D1：只實作本批 SQL 語意，未知 SQL throw。 */
function createFakeD1() {
  const tables = { menu_option_groups: [], menu_options: [], accounts: [] };
  let rowid = 0;
  const bySort = (a, b) => (a.sort_order - b.sort_order) || (a._rowid - b._rowid);

  function exec(sql, binds) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(CREATE|DROP TABLE|ALTER TABLE)/.test(s)) return [];
    if (s.startsWith('PRAGMA table_info(accounts)')) {
      return [
        { name: 'account', pk: 1 }, { name: 'account_serial', pk: 0 },
        { name: 'real_name', pk: 0 }, { name: 'account_type', pk: 0 }
      ];
    }
    if (s.startsWith('PRAGMA table_info(account_credentials)')) {
      return [{ name: 'account', pk: 1 }, { name: 'credential_type', pk: 2 }];
    }
    if (s.includes('INSERT OR IGNORE INTO account_credentials')) return [];
    if (s.startsWith('SELECT group_key FROM menu_option_groups')) {
      return tables.menu_option_groups.filter((r) => r.group_key === binds[0]);
    }
    if (s.startsWith('INSERT OR IGNORE INTO menu_option_groups')) {
      if (!tables.menu_option_groups.some((r) => r.group_key === binds[0])) {
        tables.menu_option_groups.push({ group_key: binds[0], initialized_at: binds[1], updated_at: binds[2] });
      }
      return [];
    }
    if (s.startsWith('INSERT INTO menu_option_groups')) {
      const row = tables.menu_option_groups.find((r) => r.group_key === binds[0]);
      if (row) row.updated_at = binds[2];
      else tables.menu_option_groups.push({ group_key: binds[0], initialized_at: binds[1], updated_at: binds[2] });
      return [];
    }
    if (s.startsWith('UPDATE menu_option_groups SET updated_at')) {
      const row = tables.menu_option_groups.find((r) => r.group_key === binds[1]);
      if (row) row.updated_at = binds[0];
      return [];
    }
    if (/^INSERT( OR IGNORE)? INTO menu_options/.test(s)) {
      const dup = tables.menu_options.some((r) => r.group_key === binds[0] && r.value === binds[1]);
      if (!(dup && s.includes('OR IGNORE'))) {
        tables.menu_options.push({
          _rowid: ++rowid, group_key: binds[0], value: binds[1],
          sort_order: binds[2], created_at: binds[3], updated_at: binds[4]
        });
      }
      return [];
    }
    if (s.startsWith('SELECT group_key, value, sort_order, updated_at FROM menu_options')) {
      return [...tables.menu_options].sort(bySort);
    }
    if (s.startsWith('SELECT group_key, value FROM menu_options')) {
      return [...tables.menu_options].sort((a, b) => a.group_key.localeCompare(b.group_key) || bySort(a, b));
    }
    if (s.startsWith('SELECT value FROM menu_options WHERE group_key')) {
      return tables.menu_options.filter((r) => r.group_key === binds[0]).sort(bySort);
    }
    if (s.startsWith('SELECT value, sort_order, created_at, updated_at FROM menu_options')) {
      return tables.menu_options.filter((r) => r.group_key === binds[0] && r.value === binds[1]);
    }
    if (s.startsWith('SELECT 1 AS found FROM menu_options')) {
      return tables.menu_options
        .filter((r) => r.group_key === binds[0] && r.value === binds[1])
        .map(() => ({ found: 1 }));
    }
    if (s.startsWith('SELECT COUNT(*) AS count FROM menu_options')) {
      return [{ count: tables.menu_options.filter((r) => r.group_key === binds[0]).length }];
    }
    if (s.includes('MAX(sort_order)')) {
      const rows = tables.menu_options.filter((r) => r.group_key === binds[0]);
      return [{ max_sort: rows.length ? Math.max(...rows.map((r) => r.sort_order)) : -1 }];
    }
    if (s.startsWith('DELETE FROM menu_options WHERE group_key = ? AND value = ?')) {
      tables.menu_options = tables.menu_options.filter((r) => !(r.group_key === binds[0] && r.value === binds[1]));
      return [];
    }
    if (s.startsWith('DELETE FROM menu_options WHERE group_key = ?')) {
      tables.menu_options = tables.menu_options.filter((r) => r.group_key !== binds[0]);
      return [];
    }
    if (s.startsWith('UPDATE menu_options SET value = ?')) {
      const row = tables.menu_options.find((r) => r.group_key === binds[2] && r.value === binds[3]);
      if (row) { row.value = binds[0]; row.updated_at = binds[1]; }
      return [];
    }
    if (s.startsWith('UPDATE menu_options SET sort_order = ?')) {
      // v03.06.09 需求7：排序只改 sort_order，不刷新 updated_at
      const row = tables.menu_options.find((r) => r.group_key === binds[1] && r.value === binds[2]);
      if (row) { row.sort_order = binds[0]; }
      return [];
    }
    if (s.startsWith('SELECT DISTINCT TRIM(account_type)')) {
      const values = [...new Set(tables.accounts
        .map((r) => String(r.account_type ?? '').trim())
        .filter(Boolean))];
      values.sort((a, b) => {
        const x = a.toLowerCase(); const y = b.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      });
      return values.map((account_type) => ({ account_type }));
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
        async run() { exec(sql, stmt.binds); return { success: true }; }
      };
      return stmt;
    },
    async batch(statements) {
      for (const stmt of statements) await stmt.run();
      return statements.map(() => ({ success: true }));
    }
  };
}

// module-level schema/menu init 快取跨測試保留，故共用同一 fake 並以 setMenuOptions 重置狀態
const fakeDb = createFakeD1();
const d1Env = { SUBSCRIPTIONS_KV: env.SUBSCRIPTIONS_KV, SUBSCRIPTIONS_DB: fakeDb };

describe('Batch B D1 路徑（fake D1）', () => {
  beforeEach(async () => {
    fakeDb.tables.accounts.length = 0;
    await setMenuOptions(d1Env, SEED_MENUS);
  });

  it('items 含 updatedAt 字串；rename 保留 sort_order/created_at 並更新 updated_at 與 group', async () => {
    const sentinel = '2020-01-01T00:00:00.000Z';
    const beta = fakeDb.tables.menu_options.find((r) => r.group_key === 'subscriptionNames' && r.value === 'Beta');
    beta.created_at = sentinel;
    beta.updated_at = sentinel;
    fakeDb.tables.menu_option_groups.find((r) => r.group_key === 'subscriptionNames').updated_at = sentinel;

    const res = await handleExtraRoutes(new Request('http://localhost/api/menu-options/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ group: 'subscriptionNames', oldName: 'Beta', newName: 'Beta2' })
    }), d1Env, '/menu-options/rename');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.menus.subscriptionNames).toEqual(['Alpha', 'Beta2', 'Gamma']);
    const item = body.items.find((entry) => entry.value === 'Beta2');
    expect(item.sortOrder).toBe(1);
    expect(typeof item.updatedAt).toBe('string');
    expect(item.updatedAt).not.toBe(sentinel);
    const row = fakeDb.tables.menu_options.find((r) => r.value === 'Beta2');
    expect(row.created_at).toBe(sentinel);
    expect(row.sort_order).toBe(1);
    expect(fakeDb.tables.menu_option_groups
      .find((r) => r.group_key === 'subscriptionNames').updated_at).not.toBe(sentinel);
  });

  it('D1 rename 重名 409、舊值不存在 404', async () => {
    await expect(renameMenuOption(d1Env, 'users', '张三', '李四'))
      .rejects.toMatchObject({ status: 409 });
    await expect(renameMenuOption(d1Env, 'users', '王五', '赵六'))
      .rejects.toMatchObject({ status: 404 });
    expect((await getMenuOptions(d1Env)).users).toEqual(['张三', '李四']);
  });

  it('D1 reorder 持久化 sort_order，非法排列 400', async () => {
    await reorderMenuOptions(d1Env, 'categories', ['已完成', '未完成']);
    expect((await getMenuOptions(d1Env)).categories).toEqual(['已完成', '未完成']);
    const items = (await getMenuOptionItems(d1Env)).filter((item) => item.group === 'categories');
    expect(items.map((item) => [item.value, item.sortOrder, typeof item.updatedAt]))
      .toEqual([['已完成', 0, 'string'], ['未完成', 1, 'string']]);
    await expect(reorderMenuOptions(d1Env, 'categories', ['已完成']))
      .rejects.toMatchObject({ status: 400 });
    expect((await getMenuOptions(d1Env)).categories).toEqual(['已完成', '未完成']);
  });

  it('D1 categories remove/reset/set 後 legacy KV 同步為排序清單', async () => {
    await env.SUBSCRIPTIONS_KV.put('categories', JSON.stringify(['旧残留', '已完成']));
    await removeMenuOption(d1Env, 'categories', '已完成');
    expect(JSON.parse(await env.SUBSCRIPTIONS_KV.get('categories'))).toEqual(['未完成']);

    await resetMenuOptions(d1Env, 'categories');
    expect(JSON.parse(await env.SUBSCRIPTIONS_KV.get('categories')))
      .toEqual(['未完成', '钉钉报销中', '已完成', '未还代支付'].sort());

    await setMenuOptions(d1Env, { ...SEED_MENUS, categories: ['B类', 'A类'] });
    expect(JSON.parse(await env.SUBSCRIPTIONS_KV.get('categories'))).toEqual(['A类', 'B类']);
  });

  it('accountTypes distinct 跨分頁、trim 去空排序，路由不被 serial 兜底吞掉', async () => {
    const types = ['Pro', ' Pro ', '', '   ', 'Basic', '高级', null];
    for (let i = 0; i < 35; i++) {
      fakeDb.tables.accounts.push({
        account: `acct-${i}`,
        account_serial: `S${i}`,
        account_type: types[i % types.length]
      });
    }
    expect(await listAccountTypes(d1Env)).toEqual(['Basic', 'Pro', '高级']);

    const res = await handleAccounts(
      new Request('http://localhost/api/accounts/types'), d1Env, '/accounts/types'
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, accountTypes: ['Basic', 'Pro', '高级'] });
  });
});
