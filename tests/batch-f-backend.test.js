// @ts-check
/** Batch F 後端：寫入路由（需求12/13）、續訂入帳（14）、Dashboard 讀帳本。 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../src/app.js';
import * as subRepo from '../src/data/subscriptions.repo.js';
import * as remindersRepo from '../src/data/reminders.repo.js';
import { addSubscriptionRecord, manualRenewSubscription } from '../src/data/subscriptions.js';
import { ensureLedgerBackfill, listLedger } from '../src/data/subscription-ledger.repo.js';
import { checkExpiringSubscriptions } from '../src/services/scheduler.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
  await env.SUBSCRIPTIONS_KV.put('config', JSON.stringify({
    ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'password', JWT_SECRET: 'test-secret',
    CREDENTIALS_ENCRYPTION_KEY: 'test-key', TIMEZONE: 'UTC',
    NOTIFICATION_HOURS: ['*']
  }));
}
async function loginCookie(targetEnv) {
  const res = await app.request('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'password' })
  }, targetEnv);
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

function createFakeD1() {
  const tables = { subscription_ledger: [], schema_meta: new Map() };
  const datePart = (value) => {
    const m = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  };

  function splitTopLevel(text, separator) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
      else if (depth === 0 && text.startsWith(separator, i)) {
        parts.push(text.slice(start, i));
        i += separator.length - 1;
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    return parts.map((part) => part.trim()).filter(Boolean);
  }

  /** 把帳本 WHERE 編譯成 predicate，binds 依 SQL 文字順序消耗。 */
  function compileWhere(sql, binds) {
    const fromIndex = sql.indexOf('FROM subscription_ledger');
    const whereIndex = fromIndex === -1 ? -1 : sql.indexOf(' WHERE ', fromIndex);
    if (whereIndex === -1) return { predicate: () => true, consumed: 0 };
    let clause = sql.slice(whereIndex + ' WHERE '.length);
    for (const terminator of [' ORDER BY ', ' GROUP BY ', ' LIMIT ']) {
      const end = clause.indexOf(terminator);
      if (end !== -1) clause = clause.slice(0, end);
    }
    let cursor = 0;
    const take = (count) => binds.slice(cursor, (cursor += count));

    function compilePart(part) {
      let m;
      if (part.startsWith('(name LIKE ?')) {
        const patterns = take(5);
        const q = String(patterns[0]).slice(1, -1).replace(/\\(.)/g, '$1').toLowerCase();
        return (row) => [row.name, row.account, row.account_serial, row.custom_type, row.category]
          .some((v) => String(v || '').toLowerCase().includes(q));
      }
      if ((m = part.match(/^date\(occurred_at\) (>=|<=) \?$/))) {
        const [value] = take(1);
        return m[1] === '>='
          ? (row) => datePart(row.occurred_at) >= value
          : (row) => datePart(row.occurred_at) <= value;
      }
      if ((m = part.match(/^(\w+) = \?$/))) {
        const [value] = take(1);
        const column = m[1];
        return (row) => String(row[column] ?? '') === String(value);
      }
      throw new Error(`fake D1 未支援帳本 WHERE 條件: ${part}`);
    }

    const predicates = splitTopLevel(clause, ' AND ').map(compilePart);
    return {
      predicate: (row) => predicates.every((predicate) => predicate(row)),
      consumed: cursor
    };
  }

  function compareValues(a, b) {
    if (a === null || a === undefined) return (b === null || b === undefined) ? 0 : -1;
    if (b === null || b === undefined) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }

  function sortRows(rows, orderClause) {
    const keys = orderClause.split(',').map((part) => {
      const m = part.trim().match(/^(\w+) (ASC|DESC)$/);
      if (!m) throw new Error(`fake D1 未支援 ORDER BY: ${part}`);
      return { column: m[1], dir: m[2] === 'DESC' ? -1 : 1 };
    });
    return [...rows].sort((a, b) => {
      for (const { column, dir } of keys) {
        const cmp = compareValues(a[column], b[column]);
        if (cmp !== 0) return cmp * dir;
      }
      return 0;
    });
  }

  /** @returns {{ rows: any[], changes: number }} */
  function exec(sql, binds) {
    const s = sql.replace(/\s+/g, ' ').trim();
    // ensureD1Schema 建表/補欄與其他表（accounts/menu/history/current）一律忽略
    if (/^(CREATE|DROP TABLE|ALTER TABLE)/.test(s)) return { rows: [], changes: 0 };
    if (s.startsWith('PRAGMA table_info(accounts)')) {
      return {
        rows: ['account', 'account_serial', 'password_encrypted', 'source_subscription_id',
          'created_at', 'updated_at', 'real_name', 'account_type', 'ownership']
          .map((name) => ({ name, pk: name === 'account' ? 1 : 0 })),
        changes: 0
      };
    }
    if (s.startsWith('PRAGMA table_info(account_credentials)')) {
      return {
        rows: [{ name: 'account', pk: 1 }, { name: 'credential_type', pk: 2 },
          { name: 'password_encrypted', pk: 0 }],
        changes: 0
      };
    }
    let m;
    if ((m = s.match(/^INSERT OR IGNORE INTO subscription_ledger \(([^)]+)\) VALUES \(([\?, ]+)\)$/))) {
      const columns = m[1].split(',').map((c) => c.trim());
      const row = {};
      columns.forEach((column, i) => { row[column] = binds[i]; });
      const duplicate = tables.subscription_ledger.some(
        (r) => r.id === row.id || r.idempotency_key === row.idempotency_key
      );
      if (duplicate) return { rows: [], changes: 0 };
      tables.subscription_ledger.push(row);
      return { rows: [], changes: 1 };
    }
    if (s.startsWith('INSERT OR REPLACE INTO schema_meta')) {
      tables.schema_meta.set(binds[0], binds[1]);
      return { rows: [], changes: 1 };
    }
    if (s.startsWith('DELETE FROM schema_meta WHERE key = ?')) {
      const had = tables.schema_meta.delete(binds[0]);
      return { rows: [], changes: had ? 1 : 0 };
    }
    if (s.startsWith('SELECT idempotency_key FROM subscription_ledger WHERE idempotency_key = ?')) {
      const row = tables.subscription_ledger.find((r) => r.idempotency_key === binds[0]);
      return { rows: row ? [{ idempotency_key: row.idempotency_key }] : [], changes: 0 };
    }
    if (s.startsWith('SELECT value FROM schema_meta WHERE key = ?')) {
      const value = tables.schema_meta.get(binds[0]);
      return { rows: value === undefined ? [] : [{ value }], changes: 0 };
    }
    if (s.startsWith('SELECT COUNT(*) AS total FROM subscription_ledger')) {
      const { predicate } = compileWhere(s, binds);
      return { rows: [{ total: tables.subscription_ledger.filter(predicate).length }], changes: 0 };
    }
    if (s.startsWith('SELECT currency, SUM(amount) AS total_amount, COUNT(*) AS cnt FROM subscription_ledger')) {
      const { predicate } = compileWhere(s, binds);
      const groups = new Map();
      for (const row of tables.subscription_ledger.filter(predicate)) {
        const group = groups.get(row.currency) || { currency: row.currency, total_amount: 0, cnt: 0 };
        group.total_amount += Number(row.amount || 0);
        group.cnt += 1;
        groups.set(row.currency, group);
      }
      return { rows: [...groups.values()], changes: 0 };
    }
    if (s.includes('FROM subscription_ledger') && s.includes('ORDER BY')) {
      const { predicate, consumed } = compileWhere(s, binds);
      const [limit, offset] = binds.slice(consumed);
      const orderClause = s.slice(s.indexOf('ORDER BY ') + 'ORDER BY '.length, s.indexOf(' LIMIT '));
      const rows = sortRows(tables.subscription_ledger.filter(predicate), orderClause);
      return { rows: rows.slice(offset, offset + limit).map((r) => ({ ...r })), changes: 0 };
    }
    // accounts / menu_options / subscription_history / subscriptions_current 等：
    // 本批測試不驗這些表，SELECT 回空、寫入忽略（batch 不中斷）。
    return { rows: [], changes: 0 };
  }

  return {
    tables,
    prepare(sql) {
      const stmt = {
        sql,
        binds: [],
        bind(...args) { stmt.binds = args; return stmt; },
        async first() { return exec(sql, stmt.binds).rows[0] ?? null; },
        async all() { return { results: exec(sql, stmt.binds).rows }; },
        async run() {
          const { changes } = exec(sql, stmt.binds);
          return { success: true, meta: { changes } };
        }
      };
      return stmt;
    },
    async batch(statements) {
      return statements.map((stmt) => {
        const { changes } = exec(stmt.sql, stmt.binds);
        return { success: true, meta: { changes } };
      });
    }
  };
}


const fakeDb = createFakeD1();
const d1Env = { SUBSCRIPTIONS_KV: env.SUBSCRIPTIONS_KV, SUBSCRIPTIONS_DB: fakeDb };
const kvOnlyEnv = { SUBSCRIPTIONS_KV: env.SUBSCRIPTIONS_KV };
beforeEach(async () => {
  vi.useRealTimers();
  await clearKv();
  fakeDb.tables.subscription_ledger.length = 0;
  fakeDb.tables.schema_meta.clear();
});

function seedSub(overrides = {}) {
  return {
    id: 's1', name: '即梦AI', customType: '开会员', category: 'AI', memberLevel: '高级会员',
    points: null, account: 'a@x', accountSerial: '公司01號', users: 'Mile',
    amount: 100, currency: 'CNY', periodValue: 1, periodUnit: 'month',
    subscriptionMode: 'cycle', isActive: true, autoRenew: true,
    startDate: '2026-01-01T00:00:00.000Z', expiryDate: '2027-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    paymentHistory: [{ id: 'p1', date: '2026-01-01T00:00:00.000Z', amount: 100, currency: 'CNY', type: 'initial', note: '初始订阅', periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z' }],
    ...overrides
  };
}
const ledgerRows = () => fakeDb.tables.subscription_ledger;

describe('Batch F 需求12 开会员路由', () => {
  it('未命中新建目前記錄並追加帳本', async () => {
    const result = await addSubscriptionRecord({
      name: '新服务', customType: '開會員', account: 'n@x', accountSerial: '公司09號',
      amount: 88, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01',
      periodValue: 1, periodUnit: 'month'
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-1' });
    expect(result).toMatchObject({ success: true, outcome: 'created' });
    expect(await subRepo.listAll(env)).toHaveLength(1);
    expect(ledgerRows()).toHaveLength(1);
    expect(ledgerRows()[0]).toMatchObject({ event_type: 'membership_create', amount: 88 });
    const retry = await addSubscriptionRecord({
      name: '新服务', customType: '開會員', account: 'n@x', accountSerial: '公司09號',
      amount: 88, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-1' });
    expect(retry.outcome).toBe('duplicate');
    expect(await subRepo.listAll(env)).toHaveLength(1);
    expect(ledgerRows()).toHaveLength(1);
  });

  it('name+account 命中更新：空欄保留、提醒保留、paymentHistory 追加、帳本追加', async () => {
    await subRepo.save(env, seedSub());
    await remindersRepo.replaceForSubscription(env, 's1', [
      remindersRepo.normalizeRule({ type: 'before_expiry', value: 5, unit: 'days', isEnabled: true })
    ]);
    const result = await addSubscriptionRecord({
      name: '即梦AI', customType: '开会员', account: 'a@x', accountSerial: '',
      memberLevel: '', category: '', amount: 120, currency: 'CNY',
      startDate: '2026-12-01', expiryDate: '2027-12-01', notes: '',
      reminderRules: [{ type: 'before_expiry', value: 99, unit: 'days' }]
    }, d1Env, { source: 'excel_import', sourceRow: 2 });
    expect(result).toMatchObject({ success: true, outcome: 'updated' });
    const stored = await subRepo.getById(env, 's1');
    expect(stored.memberLevel).toBe('高级会员');
    expect(stored.category).toBe('AI');
    expect(stored.accountSerial).toBe('公司01號');
    expect(stored.amount).toBe(120);
    expect(stored.paymentHistory).toHaveLength(2);
    expect(stored.paymentHistory[0].amount).toBe(100);
    expect(stored.paymentHistory[1]).toMatchObject({ amount: 120, type: 'membership' });
    const rules = await remindersRepo.listForSubscription(env, 's1');
    expect(rules).toHaveLength(1);
    expect(rules[0].value).toBe(5);
    // legacy 回填 1 + membership_update 1
    expect(ledgerRows().map((r) => r.event_type).sort()).toEqual(['legacy_payment', 'membership_update']);
  });

  it('account 為空時以 name+serial 命中；配音供应商不以序號配對', async () => {
    await subRepo.save(env, seedSub());
    const bySerial = await addSubscriptionRecord({
      name: '即梦AI', customType: '开会员', account: '', accountSerial: '公司01號',
      amount: 50, startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-serial' });
    expect(bySerial.outcome).toBe('updated');
    expect(bySerial.subscription.id).toBe('s1');

    await subRepo.save(env, seedSub({ id: 's2', name: '配音', account: 'v@x', accountSerial: '配音供应商', paymentHistory: [] }));
    const voice = await addSubscriptionRecord({
      name: '配音', customType: '开会员', account: '', accountSerial: '配音供应商',
      amount: 50, startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-voice' });
    expect(voice.outcome).toBe('created');
    expect(voice.subscription.id).not.toBe('s2');
  });

  it('多筆命中回衝突，不更新任何記錄、不入帳', async () => {
    await subRepo.save(env, seedSub());
    await subRepo.save(env, seedSub({ id: 's2', accountSerial: '公司02號', paymentHistory: [] }));
    const result = await addSubscriptionRecord({
      name: '即梦AI', customType: '开会员', account: 'a@x',
      amount: 120, startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, d1Env, { source: 'excel_import', sourceRow: 2 });
    expect(result).toMatchObject({ success: false, outcome: 'conflict', code: 'multiple_matches' });
    expect(result.matches.sort()).toEqual(['s1', 's2']);
    expect((await subRepo.getById(env, 's1')).amount).toBe(100);
    expect(ledgerRows().filter((r) => r.event_type === 'membership_update')).toHaveLength(0);
  });
});

describe('Batch F 需求13 非开会员僅歷史', () => {
  it('只寫帳本，不建目前記錄與提醒', async () => {
    const result = await addSubscriptionRecord({
      name: '配音充值', customType: '充值积分', account: 'v@x', accountSerial: '配音供应商',
      amount: 1000, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-hist' });
    expect(result).toMatchObject({ success: true, outcome: 'history_only', subscription: null });
    expect(await subRepo.listAll(env)).toHaveLength(0);
    expect(ledgerRows()).toHaveLength(1);
    expect(ledgerRows()[0]).toMatchObject({ event_type: 'history_only', amount: 1000, custom_type: '充值积分' });
  });

  it('無 D1 時明確失敗，不遺失資料', async () => {
    const result = await addSubscriptionRecord({
      name: '配音充值', customType: '充值积分', amount: 10,
      startDate: '2026-12-01', expiryDate: '2027-12-01'
    }, kvOnlyEnv, { source: 'manual_create' });
    expect(result).toMatchObject({ success: false, outcome: 'failed', code: 'ledger_unavailable' });
    expect(await subRepo.listAll(env)).toHaveLength(0);
  });

  it('匯入混合類型統計與重複匯入去重', async () => {
    await subRepo.save(env, seedSub());
    const cookie = await loginCookie(d1Env);
    const rows = [
      { __sourceRow: 2, name: '即梦AI', customType: '开会员', account: 'a@x', amount: 120, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01' },
      { __sourceRow: 3, name: '新会员', customType: '开会员', account: 'b@x', amount: 60, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01' },
      { __sourceRow: 4, name: '配音充值', customType: '充值积分', account: 'v@x', amount: 1000, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01' },
      { __sourceRow: 5, name: '配音充值', customType: '充值积分', account: 'v@x', amount: 1000, currency: 'CNY', startDate: '2026-12-01', expiryDate: '2027-12-01' }
    ];
    const post = () => app.request('/api/subscriptions/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ rows })
    }, d1Env);
    const first = await (await post()).json();
    expect(first).toMatchObject({ created: 1, updated: 1, historyOnly: 1, skippedDuplicate: 1, conflicts: 0, failed: 0, imported: 3 });
    expect(first.results.map((r) => r.action)).toEqual(['updated', 'created', 'history_only', 'duplicate']);
    const ledgerCount = ledgerRows().length;
    const second = await (await post()).json();
    expect(second).toMatchObject({ created: 0, updated: 0, historyOnly: 0, skippedDuplicate: 4, imported: 0 });
    expect(ledgerRows()).toHaveLength(ledgerCount);
    expect(await subRepo.listAll(env)).toHaveLength(2);
  });
});

describe('Batch F 需求14 續訂入帳', () => {
  it('手動續訂入帳', async () => {
    await subRepo.save(env, seedSub());
    const result = await manualRenewSubscription('s1', d1Env, { paymentDate: '2026-12-15', amount: 130 });
    expect(result.success).toBe(true);
    const manual = ledgerRows().filter((r) => r.event_type === 'manual_renew');
    expect(manual).toHaveLength(1);
    expect(manual[0].amount).toBe(130);
  });

  it('自動續訂逐期入帳且重跑冪等；cycle autoRenew=false 不入帳', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T08:00:00Z'));
    await subRepo.save(env, seedSub({
      id: 'auto1', name: 'Auto', account: 'auto@x',
      startDate: '2026-03-01T00:00:00.000Z', expiryDate: '2026-04-01T00:00:00.000Z',
      paymentHistory: []
    }));
    await subRepo.save(env, seedSub({
      id: 'roll1', name: 'Roll', account: 'roll@x', autoRenew: false,
      startDate: '2026-03-01T00:00:00.000Z', expiryDate: '2026-04-01T00:00:00.000Z',
      paymentHistory: []
    }));
    await checkExpiringSubscriptions(d1Env);
    const autoEntries = ledgerRows().filter((r) => r.event_type === 'auto_renew');
    // 2026-04-01 起逐月補到未來：04/01、05/01、06/01 三期
    expect(autoEntries).toHaveLength(3);
    expect(autoEntries.every((r) => r.subscription_id === 'auto1')).toBe(true);
    const rolled = await subRepo.getById(env, 'roll1');
    expect(new Date(rolled.expiryDate).getTime()).toBeGreaterThan(new Date('2026-06-15').getTime());
    expect(rolled.paymentHistory).toHaveLength(0);
    await checkExpiringSubscriptions(d1Env);
    expect(ledgerRows().filter((r) => r.event_type === 'auto_renew')).toHaveLength(3);
    vi.useRealTimers();
  });

  it('回填 v2 增量補齊 Batch E 後新付款且不重複', async () => {
    await subRepo.save(env, seedSub());
    await ensureLedgerBackfill(d1Env);
    expect(ledgerRows()).toHaveLength(1);
    // 模擬 Batch E 已部署（v1 標記）期間產生的新付款
    fakeDb.tables.schema_meta.delete('subscription_ledger_backfill_v2');
    fakeDb.tables.schema_meta.set('subscription_ledger_backfill_v1', '{}');
    const sub = await subRepo.getById(env, 's1');
    sub.paymentHistory.push({ id: 'p2', date: '2026-02-01T00:00:00.000Z', amount: 100, currency: 'CNY', type: 'auto', note: '' });
    await subRepo.save(env, sub);
    const result = await ensureLedgerBackfill(d1Env);
    expect(result.imported).toBe(1);
    expect(ledgerRows()).toHaveLength(2);
    const again = await ensureLedgerBackfill(d1Env);
    expect(again.skipped).toBe(true);
    expect(ledgerRows()).toHaveLength(2);
  });
});

describe('Batch F Dashboard 讀帳本', () => {
  it('有 D1 只讀帳本不雙計，僅歷史金額計入；無 D1 fallback', async () => {
    const year = new Date().getUTCFullYear();
    await env.SUBSCRIPTIONS_KV.put('SYSTEM_EXCHANGE_RATES', JSON.stringify({ ts: Date.now(), rates: { CNY: 1 } }));
    await subRepo.save(env, seedSub({
      id: 'dash1', name: 'Netflix', customType: '开会员', isActive: true,
      expiryDate: `${year}-12-01T00:00:00.000Z`,
      paymentHistory: [{ id: 'dp1', date: `${year}-06-15T00:00:00.000Z`, amount: 42, currency: 'CNY', type: 'initial', note: '' }]
    }));
    await addSubscriptionRecord({
      name: '配音充值', customType: '充值积分', account: 'v@x',
      amount: 10, currency: 'CNY', startDate: `${year}-06-16`, expiryDate: `${year}-12-31`
    }, d1Env, { source: 'manual_create', clientRequestId: 'req-dash' });

    const cookie = await loginCookie(d1Env);
    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, d1Env);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.expenseSource).toBe('subscription_ledger');
    // legacy 42 + history_only 10 = 52，不是 paymentHistory+帳本雙計的 94
    expect(body.data.yearlyExpense.amount).toBe(52);
    expect(body.data.expenseByName.reduce((sum, item) => sum + item.amount, 0)).toBe(52);
    expect(body.data.expenseByType.reduce((sum, item) => sum + item.amount, 0)).toBe(52);
    expect(body.data.activeSubscriptions.total).toBe(1);

    const kvCookie = await loginCookie(kvOnlyEnv);
    const kvRes = await app.request('/api/dashboard/stats', { headers: { Cookie: kvCookie } }, kvOnlyEnv);
    const kvBody = await kvRes.json();
    expect(kvBody.data.expenseSource).toBe('payment_history');
    expect(kvBody.data.yearlyExpense.amount).toBe(42);
  });
});
