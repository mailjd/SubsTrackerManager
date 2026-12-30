// @ts-check
/** Batch Q 後端（v03.06.12）：基礎資料庫批量新增、停用帳號重新激活接線。 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as menuOptions from '../src/data/menu-options.js';
import subscriptionsHandler from '../src/api/handlers/subscriptions.js?raw';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'password', JWT_SECRET: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key', TIMEZONE: 'UTC'
  }));
}
async function loginCookie() {
  const res = await app.request('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password' })
  }, env);
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

describe('需求1 基礎資料庫批量新增', () => {
  beforeEach(clearKv);
  it('addMenuOptionsBatch：去空白去重、已存在跳過、回報 added/skipped', async () => {
    const first = await menuOptions.addMenuOptionsBatch(env, 'users', [' 甲 ', '乙', '甲', '', '  ']);
    expect(first.added).toEqual(['甲', '乙']);
    expect(first.skipped).toEqual([]);
    const second = await menuOptions.addMenuOptionsBatch(env, 'users', ['乙', '丙', '丙']);
    expect(second.added).toEqual(['丙']);
    expect(second.skipped).toEqual(['乙']);
    const menus = await menuOptions.getMenuOptions(env);
    expect(menus.users).toContain('甲');
    expect(menus.users.filter((v) => v === '乙')).toHaveLength(1);
  });
  it('POST /api/menu-options names 陣列', async () => {
    const cookie = await loginCookie();
    const res = await app.request('/api/menu-options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ group: 'categories', names: ['新標籤一', '新標籤二', '已完成'] })
    }, env);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.added).toEqual(['新標籤一', '新標籤二']);
    expect(body.skipped).toEqual(['已完成']);
  });
  it('空 names / 無效組別拒絕', async () => {
    await expect(menuOptions.addMenuOptionsBatch(env, 'users', [' ', ''])).rejects.toThrow();
    await expect(menuOptions.addMenuOptionsBatch(env, 'nope', ['甲'])).rejects.toThrow();
  });
});

describe('需求3/4 重新激活接線', () => {
  it('manual create/update 帶 reactivateDisabled，批量導入不帶', () => {
    expect(subscriptionsHandler).toContain('reactivateDisabled: true');
    expect(subscriptionsHandler).toContain("status: 'reactivated'");
    expect(subscriptionsHandler).toContain("status: '生效'");
    // 導入路徑 collectAccountDatabaseResult 不傳 reactivateDisabled
    const importSection = subscriptionsHandler.slice(
      subscriptionsHandler.indexOf('collectAccountDatabaseResult'),
      subscriptionsHandler.indexOf('for (let index = 0; index < rows.length'));
    expect(importSection).not.toContain('reactivateDisabled');
  });
});
