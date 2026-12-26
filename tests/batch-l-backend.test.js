// @ts-check
/**
 * Batch L 後端（v03.06.07）：通知歷史刪除 API（單/批/重置、權限、冪等、
 * 不動 sched_log）+ 基礎資料庫批量編輯 endpoint（改名/空值刪除/交換/
 * 衝突逐項失敗/冪等/categories legacy 同步）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import { setMenuOptions, getMenuOptions, batchEditMenuOptions } from '../src/data/menu-options.js';
import * as notifyLogsRepo from '../src/data/notification-logs.repo.js';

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
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  }, env);
  return { res, body: await res.json() };
}

async function seedNotifyLogs() {
  const keys = [];
  for (let i = 0; i < 3; i++) {
    const entry = await notifyLogsRepo.writeLog(env, {
      subId: 'sub' + i, ruleId: 'manual', channel: 'telegram',
      status: i === 2 ? 'failed' : 'success', title: 't' + i,
      timestamp: new Date(Date.now() - i * 3600 * 1000)
    });
    keys.push(entry.key);
  }
  await env.SUBSCRIPTIONS_KV.put('sched_log:2026122617:abc', JSON.stringify({ status: 'ok' }));
  return keys;
}

beforeEach(clearKv);

describe('Batch L 需求6 通知歷史刪除 API', () => {
  it('單獨移除：刪一條，其餘與 sched_log 不受影響；重刪冪等', async () => {
    const cookie = await loginCookie();
    const keys = await seedNotifyLogs();
    const { res, body } = await api(cookie, '/api/notification-logs', 'DELETE', { keys: [keys[0]] });
    expect(res.status).toBe(200);
    expect(body.deleted).toBe(1);
    expect(await env.SUBSCRIPTIONS_KV.get(keys[0])).toBeNull();
    expect(await env.SUBSCRIPTIONS_KV.get(keys[1])).not.toBeNull();
    expect(await env.SUBSCRIPTIONS_KV.get('sched_log:2026122617:abc')).not.toBeNull();
    const again = await api(cookie, '/api/notification-logs', 'DELETE', { keys: [keys[0]] });
    expect(again.res.status).toBe(200);
    expect(again.body.deleted).toBe(1); // 冪等：不存在亦成功
  });

  it('批量移除：多條一次刪；非 notify_log 前綴 key 被拒絕不誤刪', async () => {
    const cookie = await loginCookie();
    const keys = await seedNotifyLogs();
    const { body } = await api(cookie, '/api/notification-logs', 'DELETE',
      { keys: [keys[1], keys[2], 'sched_log:2026122617:abc', 'config'] });
    expect(body.deleted).toBe(2);
    expect(body.rejected).toEqual(expect.arrayContaining(['sched_log:2026122617:abc', 'config']));
    expect(await env.SUBSCRIPTIONS_KV.get('sched_log:2026122617:abc')).not.toBeNull();
    expect(await env.SUBSCRIPTIONS_KV.get('config')).not.toBeNull();
    const list = await api(cookie, '/api/notification-logs?limit=100');
    expect(list.body.logs).toHaveLength(1);
  });

  it('重置記錄：需 confirm=true，清空全部 notify_log 不動 sched_log；再重置冪等', async () => {
    const cookie = await loginCookie();
    await seedNotifyLogs();
    const noConfirm = await api(cookie, '/api/notification-logs/reset', 'POST', {});
    expect(noConfirm.res.status).toBe(400);
    const { res, body } = await api(cookie, '/api/notification-logs/reset', 'POST', { confirm: true });
    expect(res.status).toBe(200);
    expect(body.deleted).toBe(3);
    const list = await api(cookie, '/api/notification-logs?limit=100');
    expect(list.body.logs).toHaveLength(0);
    expect(await env.SUBSCRIPTIONS_KV.get('sched_log:2026122617:abc')).not.toBeNull();
    const again = await api(cookie, '/api/notification-logs/reset', 'POST', { confirm: true });
    expect(again.body.deleted).toBe(0);
  });

  it('權限：未登入刪除/重置回 401；keys 空陣列回 400', async () => {
    const keys = await seedNotifyLogs();
    const del = await api('', '/api/notification-logs', 'DELETE', { keys: [keys[0]] });
    expect(del.res.status).toBe(401);
    const reset = await api('', '/api/notification-logs/reset', 'POST', { confirm: true });
    expect(reset.res.status).toBe(401);
    expect(await env.SUBSCRIPTIONS_KV.get(keys[0])).not.toBeNull();
    const cookie = await loginCookie();
    const empty = await api(cookie, '/api/notification-logs', 'DELETE', { keys: [] });
    expect(empty.res.status).toBe(400);
  });
});

describe('Batch L 需求5 基礎資料庫批量編輯 endpoint', () => {
  const SEED = {
    subscriptionNames: ['Alpha', 'Beta', 'Gamma'],
    subscriptionTypes: ['开会员'],
    categories: ['未完成', '已完成'],
    memberLevels: ['Pro会员'],
    users: ['张三', '李四']
  };

  it('改名+空值刪除統一保存，保留順序；回 items/applied/failures', async () => {
    await setMenuOptions(env, SEED);
    const cookie = await loginCookie();
    const { res, body } = await api(cookie, '/api/menu-options/batch-edit', 'POST', {
      group: 'subscriptionNames',
      changes: [
        { oldName: 'Alpha', newName: 'Alpha2' },
        { oldName: 'Beta', newName: '' }
      ]
    });
    expect(res.status).toBe(200);
    expect(body.failures).toEqual([]);
    expect(body.applied.map((a) => a.action).sort()).toEqual(['delete', 'rename']);
    expect((await getMenuOptions(env)).subscriptionNames).toEqual(['Alpha2', 'Gamma']);
    expect(body.items.some((i) => i.value === 'Alpha2')).toBe(true);
  });

  it('交換名稱支援；撞名逐項失敗、其餘照常套用；重送冪等', async () => {
    await setMenuOptions(env, SEED);
    const swap = await batchEditMenuOptions(env, 'users', [
      { oldName: '张三', newName: '李四' },
      { oldName: '李四', newName: '张三' }
    ]);
    expect(swap.failures).toEqual([]);
    expect((await getMenuOptions(env)).users).toEqual(['李四', '张三']);

    const conflict = await batchEditMenuOptions(env, 'subscriptionNames', [
      { oldName: 'Alpha', newName: 'Beta' },   // 撞未改動項 → 失敗
      { oldName: 'Gamma', newName: 'Delta' }   // 正常套用
    ]);
    expect(conflict.failures).toHaveLength(1);
    expect(conflict.failures[0].oldName).toBe('Alpha');
    expect((await getMenuOptions(env)).subscriptionNames).toEqual(['Alpha', 'Beta', 'Delta']);

    // 冪等：重送已套用的改名/刪除不報錯、不重複改動
    const resend = await batchEditMenuOptions(env, 'subscriptionNames', [
      { oldName: 'Gamma', newName: 'Delta' },
      { oldName: '不存在', newName: '' }
    ]);
    expect(resend.failures).toEqual([]);
    expect(resend.applied.every((a) => a.action === 'already-applied')).toBe(true);
    expect((await getMenuOptions(env)).subscriptionNames).toEqual(['Alpha', 'Beta', 'Delta']);
  });

  it('categories 批量編輯同步 legacy KV；無效組別 400；未登入 401', async () => {
    await setMenuOptions(env, SEED);
    const cookie = await loginCookie();
    const { res } = await api(cookie, '/api/menu-options/batch-edit', 'POST', {
      group: 'categories',
      changes: [{ oldName: '未完成', newName: '進行中' }]
    });
    expect(res.status).toBe(200);
    const legacy = JSON.parse(await env.SUBSCRIPTIONS_KV.get('categories'));
    expect(legacy).toEqual(['已完成', '進行中'].sort());
    const bad = await api(cookie, '/api/menu-options/batch-edit', 'POST', { group: 'nope', changes: [] });
    expect(bad.res.status).toBe(400);
    const unauth = await api('', '/api/menu-options/batch-edit', 'POST', { group: 'users', changes: [] });
    expect(unauth.res.status).toBe(401);
  });
});
