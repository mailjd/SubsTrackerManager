// @ts-check
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import { getExpenseByName } from '../src/core/currency.js';
import * as subRepo from '../src/data/subscriptions.repo.js';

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

beforeEach(clearKv);

describe('Batch A expenseByName', () => {
  it('同名 trim 合併、空名歸未命名、只計當年 paymentHistory', () => {
    const year = new Date().getUTCFullYear();
    const payment = (amount, y = year) => ({ amount, date: `${y}-06-15T00:00:00.000Z` });
    const result = getExpenseByName([
      { name: ' Netflix ', currency: 'CNY', paymentHistory: [payment(30), payment(999, year - 1)] },
      { name: 'Netflix', currency: 'CNY', paymentHistory: [payment(20)] },
      { name: '  ', currency: 'CNY', paymentHistory: [payment(10)] }
    ], 'UTC', { CNY: 1 });
    expect(result).toEqual([
      { name: 'Netflix', amount: 50, percentage: 83 },
      { name: '未命名', amount: 10, percentage: 17 }
    ]);
  });

  it('Top 10 之後聚合為其他，且既有其他名稱不重複', () => {
    const year = new Date().getUTCFullYear();
    const subs = [];
    for (let i = 1; i <= 12; i++) {
      subs.push({
        name: `S${String(i).padStart(2, '0')}`,
        currency: 'CNY',
        paymentHistory: [{ amount: 100 - i, date: `${year}-06-15T00:00:00.000Z` }]
      });
    }
    subs.push({
      name: '其他', currency: 'CNY',
      paymentHistory: [{ amount: 95, date: `${year}-06-15T00:00:00.000Z` }]
    });
    const result = getExpenseByName(subs, 'UTC', { CNY: 1 });
    expect(result).toHaveLength(10);
    expect(result.filter((item) => item.name === '其他')).toHaveLength(1);
    // 其他原有 95 + 排名 11-13 的 89+88+87（S10 已被其他擠出 Top 10 邊界時一併聚合）
    expect(result.find((item) => item.name === '其他').amount).toBeGreaterThan(95);
    expect(result.reduce((sum, item) => sum + item.amount, 0))
      .toBe(subs.reduce((sum, sub) => sum + sub.paymentHistory[0].amount, 0));
  });

  it('Dashboard API 回傳 expenseByName 且不再回傳 expenseByCategory', async () => {
    const cookie = await loginCookie();
    const year = new Date().getUTCFullYear();
    await env.SUBSCRIPTIONS_KV.put('SYSTEM_EXCHANGE_RATES', JSON.stringify({
      ts: Date.now(), rates: { CNY: 1 }
    }));
    await subRepo.save(env, {
      id: 'dash-1', name: 'Netflix', currency: 'CNY', isActive: true,
      expiryDate: `${year}-12-01T00:00:00.000Z`,
      paymentHistory: [{ amount: 42, date: `${year}-06-15T00:00:00.000Z` }]
    });
    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.expenseByName).toEqual([{ name: 'Netflix', amount: 42, percentage: 100 }]);
    expect(body.data.expenseByCategory).toBeUndefined();
  });
});

describe('Batch A 編輯保存零副作用', () => {
  const existing = {
    id: 'expired-1',
    name: 'Expired Pro',
    subscriptionMode: 'reset',
    customType: '开会员',
    category: 'Test',
    memberLevel: 'Pro',
    points: null,
    account: '',
    accountSerial: '',
    users: '',
    startDate: '2025-01-01T00:00:00.000Z',
    expiryDate: '2025-02-01T00:00:00.000Z',
    periodValue: 1,
    periodUnit: 'month',
    endOfMonth: false,
    reminderUnit: 'day',
    reminderValue: 1,
    reminderDays: 1,
    notes: 'Original',
    amount: 10,
    currency: 'CNY',
    lastPaymentDate: '2025-01-01T00:00:00.000Z',
    paymentHistory: [{
      id: 'pay-1', date: '2025-01-01T00:00:00.000Z', amount: 10,
      currency: 'CNY', type: 'initial', note: '初始订阅',
      periodStart: '2025-01-01T00:00:00.000Z',
      periodEnd: '2025-02-01T00:00:00.000Z'
    }],
    isActive: true,
    autoRenew: false,
    useLunar: false,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z'
  };
  const putBody = (overrides = {}) => ({
    name: existing.name,
    subscriptionMode: existing.subscriptionMode,
    customType: existing.customType,
    category: existing.category,
    memberLevel: existing.memberLevel,
    points: existing.points,
    account: existing.account,
    accountSerial: existing.accountSerial,
    users: existing.users,
    startDate: '2025-01-01',
    expiryDate: '2025-02-01',
    periodValue: existing.periodValue,
    periodUnit: existing.periodUnit,
    endOfMonth: existing.endOfMonth,
    reminderUnit: existing.reminderUnit,
    reminderValue: existing.reminderValue,
    notes: existing.notes,
    amount: existing.amount,
    currency: existing.currency,
    isActive: existing.isActive,
    autoRenew: existing.autoRenew,
    useLunar: existing.useLunar,
    ...overrides
  });

  it('未修改保存為 no-op，KV 原值與 updatedAt 不變', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, existing);
    const before = await env.SUBSCRIPTIONS_KV.get('sub:expired-1');
    const res = await app.request('/api/subscriptions/expired-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(putBody())
    }, env);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.unchanged).toBe(true);
    expect(await env.SUBSCRIPTIONS_KV.get('sub:expired-1')).toBe(before);
    expect((await subRepo.getById(env, 'expired-1')).updatedAt).toBe(existing.updatedAt);
  });

  it('只改備註不推進到期日、不改狀態與會員級別', async () => {
    const cookie = await loginCookie();
    await subRepo.save(env, existing);
    const res = await app.request('/api/subscriptions/expired-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(putBody({ notes: 'Only notes changed' }))
    }, env);
    const body = await res.json();
    expect(body.success).toBe(true);
    const stored = await subRepo.getById(env, 'expired-1');
    expect(stored.notes).toBe('Only notes changed');
    expect(stored.startDate).toBe(existing.startDate);
    expect(stored.expiryDate).toBe(existing.expiryDate);
    expect(stored.memberLevel).toBe('Pro');
    expect(stored.isActive).toBe(true);
  });
});
