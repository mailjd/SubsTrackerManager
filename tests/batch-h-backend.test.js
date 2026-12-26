// @ts-check
/** Batch H 後端：批量更新周期欄位與提醒規則多選套用。 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as subRepo from '../src/data/subscriptions.repo.js';
import * as remindersRepo from '../src/data/reminders.repo.js';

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
function seed(id) {
  return subRepo.save(env, {
    id, name: 'Svc ' + id, customType: '开会员', category: 'A', users: 'Mile',
    subscriptionMode: 'cycle', isActive: true, autoRenew: true,
    startDate: '2026-12-01T00:00:00.000Z', expiryDate: '2027-01-01T00:00:00.000Z',
    periodValue: 1, periodUnit: 'month', amount: 10, currency: 'CNY', notes: ''
  });
}
async function bulkUpdate(cookie, ids, changes) {
  const res = await app.request('/api/subscriptions/bulk-update', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ ids, changes })
  }, env);
  return { status: res.status, body: await res.json() };
}

beforeEach(clearKv);

describe('Batch H 批量周期', () => {
  it('套用 periodValue/periodUnit 到每筆，到期日不自動推算', async () => {
    const cookie = await loginCookie();
    await seed('h1'); await seed('h2');
    const { status, body } = await bulkUpdate(cookie, ['h1', 'h2'], { periodValue: 3, periodUnit: 'month' });
    expect(status).toBe(200);
    expect(body.updated).toBe(2);
    for (const id of ['h1', 'h2']) {
      const sub = await subRepo.getById(env, id);
      expect(sub.periodValue).toBe(3);
      expect(sub.periodUnit).toBe('month');
      expect(sub.expiryDate).toBe('2027-01-01T00:00:00.000Z');
    }
  });

  it('改為單次：periodValue=1 且 autoRenew 關閉', async () => {
    const cookie = await loginCookie();
    await seed('h3');
    const { body } = await bulkUpdate(cookie, ['h3'], { periodValue: 6, periodUnit: 'single', autoRenew: true });
    expect(body.updated).toBe(1);
    const sub = await subRepo.getById(env, 'h3');
    expect(sub.periodUnit).toBe('single');
    expect(sub.periodValue).toBe(1);
    expect(sub.autoRenew).toBe(false);
  });

  it('不合法周期單位/數值回 400 且不寫入', async () => {
    const cookie = await loginCookie();
    await seed('h4');
    expect((await bulkUpdate(cookie, ['h4'], { periodValue: 1, periodUnit: 'week' })).status).toBe(400);
    expect((await bulkUpdate(cookie, ['h4'], { periodValue: 0, periodUnit: 'month' })).status).toBe(400);
    const sub = await subRepo.getById(env, 'h4');
    expect(sub.periodValue).toBe(1);
    expect(sub.periodUnit).toBe('month');
  });
});

describe('Batch H 批量提醒規則多選', () => {
  it('多選規則（含未勾選預建項）寫入每筆', async () => {
    const cookie = await loginCookie();
    await seed('h5'); await seed('h6');
    const rules = [
      { type: 'before_expiry', value: 7, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: false },
      { type: 'before_expiry', value: 3, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true },
      { type: 'before_expiry', value: 1, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true },
      { type: 'on_expiry', value: 0, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true }
    ];
    const { status, body } = await bulkUpdate(cookie, ['h5', 'h6'], { reminderRules: rules, periodValue: 1, periodUnit: 'year' });
    expect(status).toBe(200);
    expect(body.updated).toBe(2);
    for (const id of ['h5', 'h6']) {
      const stored = await remindersRepo.listForSubscription(env, id);
      expect(stored).toHaveLength(4);
      expect(stored.map((r) => [r.type, r.value, r.isEnabled])).toEqual([
        ['before_expiry', 7, false], ['before_expiry', 3, true],
        ['before_expiry', 1, true], ['on_expiry', 0, true]
      ]);
      const sub = await subRepo.getById(env, id);
      expect(sub.periodUnit).toBe('year');
    }
  });
});
