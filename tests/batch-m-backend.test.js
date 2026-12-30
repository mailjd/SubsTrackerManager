// @ts-check
/**
 * Batch M 後端（v03.06.08）：工具密碼分類 CRUD/刪除保護/還原（需求1）、
 * 帳號序號自然排序（需求3）、通知統計按工具/渠道分類與 subName
 * 同名全命中（需求8/9）。
 * D1 路徑用 minimal fake D1，未知 SQL throw，避免假通過。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as accountsRepo from '../src/data/accounts.repo.js';
import * as notifyLogsRepo from '../src/data/notification-logs.repo.js';
import * as subRepo from '../src/data/subscriptions.repo.js';

function createFakeD1() {
  const tables = { account_credential_categories: [], account_credentials: [] };
  function exec(sql, binds) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(CREATE|DROP TABLE|ALTER TABLE|PRAGMA)/.test(s)) return [];
    if (s.startsWith('INSERT OR IGNORE INTO account_credentials')) return [];
    if (s.startsWith('SELECT id, name, sort_order, created_at, updated_at FROM account_credential_categories')) {
      return [...tables.account_credential_categories]
        .sort((a, b) => (a.sort_order - b.sort_order) || a.name.localeCompare(b.name));
    }
    if (s.startsWith('INSERT INTO account_credential_categories')) {
      const row = { id: binds[0], name: binds[1], sort_order: binds[2], created_at: binds[3], updated_at: binds[4] };
      const idx = tables.account_credential_categories.findIndex((r) => r.id === row.id);
      if (idx >= 0) tables.account_credential_categories[idx] = { ...tables.account_credential_categories[idx], ...row };
      else tables.account_credential_categories.push(row);
      return [];
    }
    if (s.startsWith('UPDATE account_credential_categories SET name=?')) {
      const row = tables.account_credential_categories.find((r) => r.id === binds[2]);
      if (row) { row.name = binds[0]; row.updated_at = binds[1]; }
      return [];
    }
    if (s.startsWith('UPDATE account_credential_categories SET sort_order=?')) {
      const row = tables.account_credential_categories.find((r) => r.id === binds[2]);
      if (row) { row.sort_order = binds[0]; row.updated_at = binds[1]; }
      return [];
    }
    if (s === 'DELETE FROM account_credential_categories') {
      tables.account_credential_categories = [];
      return [];
    }
    if (s.startsWith('DELETE FROM account_credential_categories WHERE id=?')) {
      tables.account_credential_categories =
        tables.account_credential_categories.filter((r) => r.id !== binds[0]);
      return [];
    }
    if (s.startsWith('SELECT COUNT(*) AS count FROM account_credentials')) {
      return [{
        count: tables.account_credentials
          .filter((r) => r.credential_type === binds[0] && r.password_encrypted).length
      }];
    }
    if (s.startsWith('DELETE FROM account_credentials WHERE credential_type=?')) {
      tables.account_credentials =
        tables.account_credentials.filter((r) => r.credential_type !== binds[0]);
      return [];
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

const fakeDb = createFakeD1();
const d1Env = { SUBSCRIPTIONS_KV: env.SUBSCRIPTIONS_KV, SUBSCRIPTIONS_DB: fakeDb };

beforeEach(() => {
  fakeDb.tables.account_credential_categories = [];
  fakeDb.tables.account_credentials = [];
});

describe('Batch M 需求1 工具密碼分類', () => {
  it('名稱驗證：空、保留字（固定欄）拒絕；一般名稱通過並壓縮空白', () => {
    expect(accountsRepo.validateCredentialCategoryName('  ').ok).toBe(false);
    expect(accountsRepo.validateCredentialCategoryName('微信').ok).toBe(false);
    expect(accountsRepo.validateCredentialCategoryName('Tapnow').ok).toBe(false);
    expect(accountsRepo.validateCredentialCategoryName('旧版密码').ok).toBe(false);
    expect(accountsRepo.validateCredentialCategoryName(' LibTV  Pro '))
      .toEqual({ ok: true, name: 'LibTV Pro' });
    expect(accountsRepo.isToolCredentialType('tool:abc-123')).toBe(true);
    expect(accountsRepo.isToolCredentialType('tool:')).toBe(false);
    expect(accountsRepo.isToolCredentialType('tapnow')).toBe(false);
  });

  it('新增/重名拒絕/改名/排序/清單順序', async () => {
    const a = await accountsRepo.createCredentialCategory(d1Env, 'LibTV');
    const b = await accountsRepo.createCredentialCategory(d1Env, 'Runway');
    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect((await accountsRepo.createCredentialCategory(d1Env, 'libtv')).success).toBe(false);
    expect((await accountsRepo.listCredentialCategories(d1Env)).map((c) => c.name))
      .toEqual(['LibTV', 'Runway']);

    const renamed = await accountsRepo.renameCredentialCategory(d1Env, b.category.id, 'Kling');
    expect(renamed.success).toBe(true);
    expect((await accountsRepo.renameCredentialCategory(d1Env, b.category.id, 'LibTV')).success)
      .toBe(false);

    const reordered = await accountsRepo.reorderCredentialCategories(
      d1Env, [b.category.id, a.category.id]);
    expect(reordered.success).toBe(true);
    expect((await accountsRepo.listCredentialCategories(d1Env)).map((c) => c.name))
      .toEqual(['Kling', 'LibTV']);
  });

  it('刪除保護：有密碼先阻止並回 passwordCount，force 才連密碼刪除', async () => {
    const created = await accountsRepo.createCredentialCategory(d1Env, 'LibTV');
    const id = created.category.id;
    fakeDb.tables.account_credentials.push(
      { account: 'a1', credential_type: `tool:${id}`, password_encrypted: 'cipher' },
      { account: 'a2', credential_type: `tool:${id}`, password_encrypted: 'cipher2' },
      { account: 'a3', credential_type: 'tapnow', password_encrypted: 'keep' }
    );
    const blocked = await accountsRepo.deleteCredentialCategory(d1Env, id);
    expect(blocked.success).toBe(false);
    expect(blocked.code).toBe('CATEGORY_IN_USE');
    expect(blocked.passwordCount).toBe(2);
    expect(await accountsRepo.listCredentialCategories(d1Env)).toHaveLength(1);
    expect(fakeDb.tables.account_credentials).toHaveLength(3);

    const forced = await accountsRepo.deleteCredentialCategory(d1Env, id, { force: true });
    expect(forced.success).toBe(true);
    expect(forced.deletedPasswords).toBe(2);
    expect(await accountsRepo.listCredentialCategories(d1Env)).toHaveLength(0);
    expect(fakeDb.tables.account_credentials)
      .toEqual([{ account: 'a3', credential_type: 'tapnow', password_encrypted: 'keep' }]);
  });

  it('無密碼分類可直接刪除；ensureByName 冪等；還原保留 id、名稱衝突跳過', async () => {
    const first = await accountsRepo.ensureCredentialCategoryByName(d1Env, 'LibTV');
    const again = await accountsRepo.ensureCredentialCategoryByName(d1Env, 'libtv');
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.category.id).toBe(first.category.id);

    const restored = await accountsRepo.restoreCredentialCategories(d1Env, [
      { id: 'cat-fixed-1', name: 'Runway', sortOrder: 5 },
      { id: 'cat-other', name: 'LibTV', sortOrder: 6 }
    ]);
    expect(restored).toMatchObject({ success: true, restored: 1, skipped: ['LibTV'] });
    const list = await accountsRepo.listCredentialCategories(d1Env);
    expect(list.find((c) => c.name === 'Runway')?.id).toBe('cat-fixed-1');

    const removed = await accountsRepo.deleteCredentialCategory(d1Env, 'cat-fixed-1');
    expect(removed.success).toBe(true);
  });
});

describe('Batch M 需求3 帳號序號自然排序', () => {
  it('公司編號數值排序，公司→个人→未分類→配音供应商最後', () => {
    const serials = ['配音供应商', '个人10號', '公司10號', '未分類A', '公司02號', '个人02號', '公司01號'];
    expect([...serials].sort(accountsRepo.compareAccountSerialNatural)).toEqual([
      '公司01號', '公司02號', '公司10號', '个人02號', '个人10號', '未分類A', '配音供应商'
    ]);
    expect(accountsRepo.accountSerialSortGroup('配音供应商')).toBe(3);
  });
});

describe('Batch M 需求8/9 通知統計分類與同名命中', () => {
  it('groupNotifyLogStats：同名訂閱合併為一工具，另按渠道分類，最近成功正確', () => {
    const logs = [
      { subId: 's1', channel: 'telegram', status: 'success', timestamp: '2026-12-30T10:00:00.000Z' },
      { subId: 's2', channel: 'telegram', status: 'failed', timestamp: '2026-12-30T11:00:00.000Z' },
      { subId: 's2', channel: 'email', status: 'success', timestamp: '2026-12-30T12:00:00.000Z' },
      { subId: 's3', channel: 'email', status: 'success', timestamp: '2026-12-30T09:00:00.000Z' }
    ];
    const stats = notifyLogsRepo.groupNotifyLogStats(logs, { s1: 'ChatGPT', s2: 'ChatGPT', s3: 'LibTV' });
    expect(stats).toMatchObject({ total: 4, success: 3, failed: 1 });
    expect(stats.byTool).toHaveLength(2);
    expect(stats.byTool[0]).toMatchObject({
      name: 'ChatGPT', total: 3, success: 2, failed: 1,
      latestSuccessAt: '2026-12-30T12:00:00.000Z'
    });
    expect(stats.byChannel.map((c) => [c.name, c.total]))
      .toEqual(expect.arrayContaining([['telegram', 2], ['email', 2]]));
  });

  it('API subName 命中同名全部訂閱，stats 不受 limit 截斷', async () => {
    const list = await env.SUBSCRIPTIONS_KV.list();
    await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
    await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ['ADMIN' + '_PASSWORD']: 'password',
      ['JWT' + '_SECRET']: 'test-secret',
      CREDENTIALS_ENCRYPTION_KEY: 'test-key',
      TIMEZONE: 'UTC'
    }));
    await subRepo.save(env, { id: 'sub-a', name: 'ChatGPT', account: 'a@x' });
    await subRepo.save(env, { id: 'sub-b', name: 'ChatGPT', account: 'b@x' });
    await subRepo.save(env, { id: 'sub-c', name: 'LibTV', account: 'c@x' });
    for (const [subId, status, hour] of [
      ['sub-a', 'success', 1], ['sub-b', 'success', 2],
      ['sub-b', 'failed', 3], ['sub-c', 'success', 4]
    ]) {
      await notifyLogsRepo.writeLog(env, {
        subId, ruleId: 'manual', channel: 'telegram', status,
        title: 't', timestamp: new Date(Date.UTC(2026, 11, 30, hour))
      });
    }
    const login = await app.request('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    }, env);
    const cookie = login.headers.get('Set-Cookie')?.split(';')[0] || '';
    const res = await app.request('/api/notification-logs?subName=ChatGPT&limit=1',
      { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.logs).toHaveLength(1);
    expect(body.stats.total).toBe(3);
    expect(body.stats.byTool).toEqual([
      expect.objectContaining({ name: 'ChatGPT', total: 3, success: 2, failed: 1 })
    ]);
  });
});
