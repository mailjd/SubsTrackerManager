// @ts-check
/**
 * Batch E 後端：訂閱帳本（subscription_ledger）migration / 回填 / 列表篩選 /
 * CSV 匯出 / 備份 v6 語意。
 * 測試環境只有 KV 綁定，D1 路徑以 fake D1 驗證：實作 prepare/bind/run/all/
 * first/batch，求值帳本 repo 實際產生的 SQL 形狀；ensureD1Schema 的
 * CREATE/PRAGMA 與 accounts/menu/history 相關語句忽略回空（本批不驗那些表）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
// @ts-ignore
import migrationSql from '../migrations/0008_subscription_ledger.sql?raw';
import * as subRepo from '../src/data/subscriptions.repo.js';
import {
  legacyPaymentIdempotencyKey,
  buildLegacyLedgerEntries,
  ensureLedgerBackfill,
  listLedger,
  exportLedger,
  listAllLedgerForBackup,
  restoreLedger,
  LEDGER_BACKFILL_META_KEY
} from '../src/data/subscription-ledger.repo.js';
import { handleSubscriptionLedger } from '../src/api/handlers/subscription-ledger.js';
import { handleExportBackup, handleImportBackup } from '../src/api/handlers/backup.js';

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
  await clearKv();
  fakeDb.tables.subscription_ledger.length = 0;
  fakeDb.tables.schema_meta.clear();
});

function sampleSubscription(overrides = {}) {
  return {
    id: 's1',
    name: 'Netflix',
    customType: '开会员',
    category: '已完成',
    memberLevel: '高级会员',
    points: null,
    account: 'a@x',
    accountSerial: '公司01號',
    users: ['張三', '李四'],
    amount: 100,
    currency: 'CNY',
    periodValue: 1,
    periodUnit: 'month',
    startDate: '2026-01-01T00:00:00.000Z',
    expiryDate: '2026-02-01T00:00:00.000Z',
    passwordEncrypted: 'CIPHER-SECRET',
    paymentHistory: [
      {
        id: 'p1', date: '2026-01-01T00:00:00.000Z', amount: 90, currency: 'USD',
        type: 'initial', note: '首付',
        periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2026-02-01T00:00:00.000Z'
      },
      { date: '2026-02-01T00:00:00.000Z', amount: 100, type: 'renew', note: '續費' }
    ],
    ...overrides
  };
}

describe('Batch E migration 0008', () => {
  it('含帳本表、冪等唯一鍵、user_name 與四個索引', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS subscription_ledger');
    expect(migrationSql).toContain('idempotency_key TEXT NOT NULL UNIQUE');
    expect(migrationSql).toContain('user_name TEXT');
    expect(migrationSql).toContain('occurred_at TEXT NOT NULL');
    expect(migrationSql).toContain('recorded_at TEXT NOT NULL');
    expect(migrationSql).toContain('idx_subscription_ledger_occurred_at');
    expect(migrationSql).toContain('ON subscription_ledger(occurred_at DESC)');
    expect(migrationSql).toContain('idx_subscription_ledger_name');
    expect(migrationSql).toContain('idx_subscription_ledger_custom_type');
    expect(migrationSql).toContain('idx_subscription_ledger_subscription_id');
  });
});

describe('Batch E buildLegacyLedgerEntries', () => {
  it('只取 paymentHistory，payment 欄位優先、缺失回退訂閱值，無效日期跳過', () => {
    const sub = sampleSubscription({
      paymentHistory: [
        ...sampleSubscription().paymentHistory,
        { id: 'bad1', date: 'not-a-date', amount: 1 },
        { id: 'bad2', date: '2026-02-30', amount: 1 },
        null
      ]
    });
    const entries = buildLegacyLedgerEntries([
      sub,
      { id: 's2', name: 'NoPayments', expiryDate: '2026-01-01' },
      { id: 's3', name: 'Broken', paymentHistory: 'nope' }
    ], '2026-12-26T00:00:00.000Z');

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      eventType: 'legacy_payment',
      source: 'payment_history_backfill',
      subscriptionId: 's1',
      name: 'Netflix',
      customType: '开会员',
      account: 'a@x',
      accountSerial: '公司01號',
      user: '張三, 李四',
      amount: 90,
      currency: 'USD',
      periodValue: 1,
      periodUnit: 'month',
      startDate: '2026-01-01T00:00:00.000Z',
      expiryDate: '2026-02-01T00:00:00.000Z',
      occurredAt: '2026-01-01T00:00:00.000Z',
      recordedAt: '2026-12-26T00:00:00.000Z'
    });
    expect(entries[0].metadata).toMatchObject({ paymentType: 'initial', note: '首付', paymentId: 'p1' });
    expect(entries[0].snapshot.payment.id).toBe('p1');
    expect(entries[0].snapshot.subscription.name).toBe('Netflix');
    expect(JSON.stringify(entries)).not.toContain('CIPHER-SECRET');

    // 第二筆 payment 無 currency/period：回退訂閱值
    expect(entries[1]).toMatchObject({
      amount: 100,
      currency: 'CNY',
      startDate: '2026-01-01T00:00:00.000Z',
      expiryDate: '2026-02-01T00:00:00.000Z'
    });
    expect(entries[1].metadata).toMatchObject({ paymentType: 'renew', note: '續費', paymentId: null });
  });

  it('冪等鍵確定性：有 payment id 含訂閱 id+payment id，無 id 以日期+金額+序號區分', () => {
    const sub = sampleSubscription();
    const [p1, p2] = sub.paymentHistory;
    expect(legacyPaymentIdempotencyKey(sub, p1, 0)).toBe(legacyPaymentIdempotencyKey(sub, p1, 0));
    expect(legacyPaymentIdempotencyKey(sub, p1, 0)).toContain('s1');
    expect(legacyPaymentIdempotencyKey(sub, p1, 0)).toContain('p1');
    expect(legacyPaymentIdempotencyKey(sub, p2, 1)).toBe(legacyPaymentIdempotencyKey(sub, { ...p2 }, 1));
    expect(legacyPaymentIdempotencyKey(sub, p2, 1)).not.toBe(legacyPaymentIdempotencyKey(sub, p2, 2));
    expect(legacyPaymentIdempotencyKey({ ...sub, id: 'other' }, p2, 1))
      .not.toBe(legacyPaymentIdempotencyKey(sub, p2, 1));
  });
});

describe('Batch E ensureLedgerBackfill 冪等', () => {
  it('回填一次、標記存在跳過、標記刪除重跑靠 UNIQUE 不重複', async () => {
    await subRepo.save(env, sampleSubscription());
    await subRepo.save(env, sampleSubscription({
      id: 's2', name: 'ChatGPT', account: 'b@x', accountSerial: '公司02號',
      paymentHistory: [{ id: 'p9', date: '2026-01-15T00:00:00.000Z', amount: 20, currency: 'USD', type: 'initial', note: '' }]
    }));

    const first = await ensureLedgerBackfill(d1Env);
    expect(first).toMatchObject({ skipped: false, imported: 3, total: 3 });
    expect(fakeDb.tables.subscription_ledger).toHaveLength(3);
    expect(fakeDb.tables.schema_meta.has(LEDGER_BACKFILL_META_KEY)).toBe(true);

    const second = await ensureLedgerBackfill(d1Env);
    expect(second.skipped).toBe(true);
    expect(fakeDb.tables.subscription_ledger).toHaveLength(3);

    fakeDb.tables.schema_meta.delete(LEDGER_BACKFILL_META_KEY);
    const rerun = await ensureLedgerBackfill(d1Env);
    expect(rerun).toMatchObject({ skipped: false, imported: 0, total: 3 });
    expect(fakeDb.tables.subscription_ledger).toHaveLength(3);
    expect(fakeDb.tables.schema_meta.has(LEDGER_BACKFILL_META_KEY)).toBe(true);

    const listed = await listLedger(d1Env, {});
    expect(listed.total).toBe(3);
    expect(listed.items[0].user).toBe('張三, 李四');
  });

  it('無 D1：回填 skipped、列表回空集不 throw', async () => {
    expect((await ensureLedgerBackfill(kvOnlyEnv)).skipped).toBe(true);
    const listed = await listLedger(kvOnlyEnv, {});
    expect(listed).toMatchObject({ items: [], total: 0, totals: { count: 0, amountByCurrency: {} } });
    expect(await exportLedger(kvOnlyEnv, {})).toEqual([]);
    expect(await listAllLedgerForBackup(kvOnlyEnv)).toEqual([]);
    expect(await restoreLedger(kvOnlyEnv, [{ idempotencyKey: 'k', name: 'X', occurredAt: '2026-01-01' }]))
      .toEqual({ imported: 0, skipped: 1 });
  });
});

describe('Batch E listLedger 篩選/分頁/合計/排序', () => {
  const seedEntries = [
    { id: 'e1', idempotencyKey: 'k1', name: 'Netflix', customType: '开会员', category: '已完成', account: 'a@x', accountSerial: '公司01號', user: '張三', amount: 100, currency: 'CNY', periodValue: 1, periodUnit: 'month', occurredAt: '2026-01-05', recordedAt: '2026-01-05T00:00:00.000Z', eventType: 'legacy_payment', source: 'payment_history_backfill' },
    { id: 'e2', idempotencyKey: 'k2', name: 'Netflix', customType: '开会员', category: '已完成', account: 'a@x', accountSerial: '公司01號', user: '張三', amount: 100, currency: 'CNY', periodValue: 1, periodUnit: 'month', occurredAt: '2026-02-05', recordedAt: '2026-02-05T00:00:00.000Z', eventType: 'legacy_payment', source: 'payment_history_backfill' },
    { id: 'e3', idempotencyKey: 'k3', name: 'ChatGPT', customType: '开会员', category: '已完成', account: 'b@x', accountSerial: '公司02號', user: '李四', amount: 20, currency: 'USD', periodValue: 1, periodUnit: 'month', occurredAt: '2026-02-10', recordedAt: '2026-02-10T00:00:00.000Z', eventType: 'legacy_payment', source: 'payment_history_backfill' },
    { id: 'e4', idempotencyKey: 'k4', name: 'Midjourney', customType: '充积分', category: '未完成', account: 'c@x', accountSerial: '公司03號', user: '王五', amount: 60, currency: 'USD', periodValue: 1, periodUnit: 'month', occurredAt: '2026-03-01', recordedAt: '2026-03-01T00:00:00.000Z', eventType: 'legacy_payment', source: 'payment_history_backfill' },
    { id: 'e5', idempotencyKey: 'k5', name: '配音服務', customType: '配音费用', category: '已完成', account: 'd@x', accountSerial: '配音供应商', user: '', amount: 500, currency: 'CNY', periodValue: 1, periodUnit: 'single', occurredAt: '2026-03-15', recordedAt: '2026-03-15T00:00:00.000Z', eventType: 'legacy_payment', source: 'payment_history_backfill' }
  ];
  const ids = (result) => result.items.map((item) => item.id);

  beforeEach(async () => {
    const restored = await restoreLedger(d1Env, seedEntries);
    expect(restored).toEqual({ imported: 5, skipped: 0 });
  });

  it('預設 occurred_desc，合計對篩選後全集按貨幣分組', async () => {
    const result = await listLedger(d1Env, {});
    expect(ids(result)).toEqual(['e5', 'e4', 'e3', 'e2', 'e1']);
    expect(result.total).toBe(5);
    expect(result.totals).toEqual({ count: 5, amountByCurrency: { CNY: 700, USD: 80 } });
    expect(result.items[0]).toMatchObject({ user: '', customType: '配音费用' });
  });

  it('q 子字串、type/name/account 精確、from/to 日期範圍', async () => {
    expect(ids(await listLedger(d1Env, { q: 'net' }))).toEqual(['e2', 'e1']);
    expect(ids(await listLedger(d1Env, { q: '未完成' }))).toEqual(['e4']);
    expect(ids(await listLedger(d1Env, { q: '公司02號' }))).toEqual(['e3']);
    expect((await listLedger(d1Env, { type: '开会员' })).total).toBe(3);
    expect((await listLedger(d1Env, { name: 'Netflix' })).total).toBe(2);
    expect((await listLedger(d1Env, { name: 'Net' })).total).toBe(0);
    expect((await listLedger(d1Env, { account: 'a@x' })).total).toBe(2);
    expect((await listLedger(d1Env, { account: 'a@' })).total).toBe(0);

    const ranged = await listLedger(d1Env, { from: '2026-02-01', to: '2026-02-28' });
    expect(ids(ranged)).toEqual(['e3', 'e2']);
    expect(ranged.totals.amountByCurrency).toEqual({ USD: 20, CNY: 100 });
  });

  it('排序白名單與分頁鉗制', async () => {
    expect(ids(await listLedger(d1Env, { sort: 'occurred_asc' })))
      .toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(ids(await listLedger(d1Env, { sort: 'amount_desc' })))
      .toEqual(['e5', 'e2', 'e1', 'e4', 'e3']);
    expect(ids(await listLedger(d1Env, { sort: 'amount_asc' })))
      .toEqual(['e3', 'e4', 'e1', 'e2', 'e5']);
    // 未知 sort 回退預設（handler 層另回 400）
    expect(ids(await listLedger(d1Env, { sort: 'bogus' })))
      .toEqual(['e5', 'e4', 'e3', 'e2', 'e1']);

    const page2 = await listLedger(d1Env, { page: 2, pageSize: 2 });
    expect(ids(page2)).toEqual(['e3', 'e2']);
    expect(page2).toMatchObject({ total: 5, page: 2, pageSize: 2, totalPages: 3 });
    expect((await listLedger(d1Env, { pageSize: 999 })).pageSize).toBe(200);
    expect((await listLedger(d1Env, { page: 0, pageSize: 0 }))).toMatchObject({ page: 1, pageSize: 50 });
  });

  it('exportLedger 同篩選不限分頁；restoreLedger 驗證與去重', async () => {
    const exported = await exportLedger(d1Env, { type: '开会员' });
    expect(exported.map((item) => item.id)).toEqual(['e3', 'e2', 'e1']);

    const again = await restoreLedger(d1Env, [
      seedEntries[0],
      { idempotencyKey: '', name: 'X', occurredAt: '2026-01-01' },
      { idempotencyKey: 'bad-date', name: 'X', occurredAt: '2026-02-30' },
      { idempotencyKey: 'no-name', name: '', occurredAt: '2026-01-01' },
      { idempotencyKey: 'k6', name: 'NewOne', occurredAt: '2026-04-01', amount: 9, currency: 'CNY' }
    ]);
    expect(again).toEqual({ imported: 1, skipped: 4 });
    const all = await listAllLedgerForBackup(d1Env);
    expect(all).toHaveLength(6);
    // 缺 id 者由 key 確定性生成，snapshot/metadata 往返為物件
    const generated = all.find((item) => item.idempotencyKey === 'k6');
    expect(generated.id).toMatch(/^ledger_[0-9a-f]{16}$/);
  });
});

describe('Batch E handler CSV / 405 / 400', () => {
  async function callLedger(path, method = 'GET') {
    const res = await handleSubscriptionLedger(
      new Request(`http://localhost/api${path}`, { method }),
      d1Env,
      path.split('?')[0]
    );
    return res;
  }

  beforeEach(async () => {
    await restoreLedger(d1Env, [{
      id: 'csv1', idempotencyKey: 'csv-k1', name: 'Netflix, "Pro"\nPlus',
      customType: '开会员', category: '已完成', memberLevel: '高级会员',
      account: 'a@x', accountSerial: '公司01號', user: '張三, 李四',
      amount: 100, currency: 'CNY', periodValue: 1, periodUnit: 'month',
      startDate: '2026-01-01', expiryDate: '2026-02-01',
      occurredAt: '2026-01-01', recordedAt: '2026-01-01T00:00:00.000Z',
      eventType: 'legacy_payment', source: 'payment_history_backfill'
    }]);
  });

  it('GET 列表回 JSON；export 與 format=csv 回 BOM CSV、中文表頭、引號跳脫', async () => {
    const listRes = await callLedger('/subscription-ledger');
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody).toMatchObject({ success: true, total: 1 });
    expect(listBody.totals.amountByCurrency).toEqual({ CNY: 100 });

    for (const path of ['/subscription-ledger/export', '/subscription-ledger?format=csv']) {
      const res = await callLedger(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/csv');
      expect(res.headers.get('Content-Disposition')).toContain('subscription-ledger.csv');
      const text = await res.text();
      expect(text.startsWith('\uFEFF')).toBe(true);
      const header = text.slice(1).split('\r\n')[0];
      expect(header).toBe('日期,訂閱名稱,類型,分類,會員級別,帳號,帳號序號,使用人,金額,貨幣,週期,開始日期,到期日期,事件,來源');
      expect(text).toContain('"Netflix, ""Pro""\nPlus"');
      expect(text).toContain('"張三, 李四"');
      expect(text).toContain('1月');
      expect(text).toContain('legacy_payment');
    }
  });

  it('非 GET 405；日期/sort/分頁參數錯誤 400', async () => {
    expect((await callLedger('/subscription-ledger', 'POST')).status).toBe(405);
    expect((await callLedger('/subscription-ledger/export', 'DELETE')).status).toBe(405);
    expect((await callLedger('/subscription-ledger?from=2026-13-01')).status).toBe(400);
    expect((await callLedger('/subscription-ledger?from=bad')).status).toBe(400);
    expect((await callLedger('/subscription-ledger?from=2026-02-01&to=2026-01-01')).status).toBe(400);
    expect((await callLedger('/subscription-ledger?sort=bogus')).status).toBe(400);
    expect((await callLedger('/subscription-ledger?page=0')).status).toBe(400);
    expect((await callLedger('/subscription-ledger?pageSize=abc')).status).toBe(400);
  });
});

describe('Batch E 備份 v6 語意', () => {
  async function exportBackup() {
    const res = await handleExportBackup(new Request('http://localhost/api/backup'), d1Env);
    expect(res.status).toBe(200);
    return res.json();
  }

  async function importBackup(backup, mode) {
    const res = await handleImportBackup(new Request('http://localhost/api/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup, mode })
    }), d1Env);
    return { res, body: await res.json() };
  }

  it('匯出 version 6 含帳本（先回填）；還原新備份去重；舊備份 replace 保留現有帳本', async () => {
    await subRepo.save(env, sampleSubscription());

    const backup = await exportBackup();
    expect(backup.version).toBe(6);
    expect(backup.subscriptionLedger).toHaveLength(2);
    expect(backup.subscriptionLedger[0].idempotencyKey).toContain('s1');
    expect(fakeDb.tables.subscription_ledger).toHaveLength(2);

    // 同一份新備份 merge 還原：帳本全數去重
    const merged = await importBackup(backup, 'merge');
    expect(merged.res.status).toBe(200);
    expect(merged.body.stats.subscriptionLedger).toBe(0);
    expect(fakeDb.tables.subscription_ledger).toHaveLength(2);

    // 新備份帶一筆新帳本 + replace：新筆帶入、現有不刪
    const withExtra = {
      ...backup,
      subscriptionLedger: [
        ...backup.subscriptionLedger,
        {
          idempotencyKey: 'extra-k1', name: 'Extra', customType: '开会员',
          account: 'z@x', amount: 33, currency: 'CNY',
          occurredAt: '2026-03-01', eventType: 'legacy_payment', source: 'payment_history_backfill'
        }
      ]
    };
    const replaced = await importBackup(withExtra, 'replace');
    expect(replaced.res.status).toBe(200);
    expect(replaced.body.stats.subscriptionLedger).toBe(1);
    expect(fakeDb.tables.subscription_ledger).toHaveLength(3);

    // 舊備份（無 subscriptionLedger 欄）replace：訂閱被換、帳本完整保留
    const oldBackup = {
      format: 'substracker-backup',
      version: 5,
      subscriptions: [{ id: 'only', name: 'Only', expiryDate: '2027-01-01T00:00:00.000Z', isActive: true }],
      reminderRules: {}
    };
    const oldRestored = await importBackup(oldBackup, 'replace');
    expect(oldRestored.res.status).toBe(200);
    expect(oldRestored.body.stats.subscriptionLedger).toBe(0);
    expect(fakeDb.tables.subscription_ledger).toHaveLength(3);
    expect((await subRepo.listAll(env)).map((s) => s.id)).toEqual(['only']);
    expect(await listAllLedgerForBackup(d1Env)).toHaveLength(3);
  });

  it('subscriptionLedger 非陣列 → 400', async () => {
    const { res } = await importBackup({
      format: 'substracker-backup',
      version: 6,
      subscriptions: [{ id: 'x', name: 'X', expiryDate: '2027-01-01T00:00:00.000Z' }],
      subscriptionLedger: 'nope'
    }, 'merge');
    expect(res.status).toBe(400);
  });
});
