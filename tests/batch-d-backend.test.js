// @ts-check
/**
 * Batch D 後端：accounts 結構化欄位篩選（filters）與 facet distinct 值。
 * 測試環境只有 KV 綁定，D1 路徑以 minimal fake D1 驗證（未知 SQL throw）；
 * fake 只求值 repo 實際產生的 WHERE / facet SQL 語意，不比對密文。
 */
import { describe, it, expect, beforeEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import {
  listPaged,
  listAccountFacets,
  listAllRaw,
  ACCOUNT_FILTER_ERROR_CODE
} from '../src/data/accounts.repo.js';
import { handleAccounts } from '../src/api/handlers/accounts.js';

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
  const parseNum = (ownership, serial) => {
    const m = String(serial || '').match(new RegExp(`^${ownership}(\\d+)號$`));
    return m ? Number(m[1]) : null;
  };
  const hasCredential = (row, type) => tables.account_credentials.some(
    (c) => c.account === row.account && c.credential_type === type &&
      c.password_encrypted !== null && c.password_encrypted !== undefined && c.password_encrypted !== ''
  );
  const datePart = (value) => {
    const m = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  };

  /** 以括號深度切分頂層 AND/OR（EXISTS 子查詢內的 AND 不切）。 */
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

  /**
   * 把 repo 產生的 WHERE 編譯成 predicate，binds 依 SQL 文字順序消耗。
   * @returns {(row: any) => boolean}
   */
  function compileWhere(sql, binds) {
    const fromIndex = sql.indexOf('FROM accounts a');
    const whereIndex = fromIndex === -1 ? -1 : sql.indexOf(' WHERE ', fromIndex);
    if (whereIndex === -1) return () => true;
    let clause = sql.slice(whereIndex + ' WHERE '.length);
    for (const terminator of [' ORDER BY ', ' GROUP BY ', ' LIMIT ']) {
      const end = clause.indexOf(terminator);
      if (end !== -1) clause = clause.slice(0, end);
    }
    let cursor = 0;
    const take = (count) => binds.slice(cursor, (cursor += count));

    function compilePart(part) {
      let m;
      if (part.startsWith('(a.account_serial LIKE ?')) {
        const [pattern] = take(6);
        const q = String(pattern).replace(/^%|%$/g, '').toLowerCase();
        return (row) => [row.account_serial, row.account, row.real_name, row.account_type, row.ownership, row.status]
          .some((v) => String(v || '').toLowerCase().includes(q));
      }
      if ((m = part.match(/^(NOT )?EXISTS \(SELECT 1 FROM account_credentials c WHERE c\.account = a\.account AND c\.credential_type = \? AND c\.password_encrypted <> ''\)$/))) {
        const [type] = take(1);
        const negated = !!m[1];
        return (row) => hasCredential(row, type) !== negated;
      }
      if ((m = part.match(/^TRIM\(a\.(\w+)\) IN \(([\?, ]+)\)$/))) {
        const values = take(m[2].split(',').length);
        const column = m[1];
        return (row) => values.includes(String(row[column] ?? '').trim());
      }
      if ((m = part.match(/^\(a\.(\w+) IS NULL OR TRIM\(a\.\1\) = ''\)$/))) {
        const column = m[1];
        return (row) => row[column] === null || row[column] === undefined || String(row[column]).trim() === '';
      }
      if ((m = part.match(/^date\(a\.updated_at\) IN \(([\?, ]+)\)$/))) {
        const values = take(m[1].split(',').length);
        return (row) => values.includes(datePart(row.updated_at));
      }
      if (part === 'date(a.updated_at) IS NULL') {
        return (row) => datePart(row.updated_at) === '';
      }
      if (part.startsWith('(') && part.endsWith(')')) {
        const predicates = splitTopLevel(part.slice(1, -1), ' OR ').map(compilePart);
        return (row) => predicates.some((predicate) => predicate(row));
      }
      throw new Error(`fake D1 未支援 WHERE 條件: ${part}`);
    }

    const predicates = splitTopLevel(clause, ' AND ').map(compilePart);
    return (row) => predicates.every((predicate) => predicate(row));
  }

  function exec(sql, binds) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^(CREATE|DROP TABLE|ALTER TABLE)/.test(s)) return [];
    if (s.startsWith('PRAGMA table_info(accounts)')) {
      return ['account', 'account_serial', 'real_name', 'account_type', 'ownership']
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
    if (s.startsWith('INSERT OR IGNORE INTO account_credentials')) return [];
    if (s.startsWith('SELECT COUNT(*) AS count FROM accounts a')) {
      const predicate = compileWhere(s, binds);
      return [{ count: tables.accounts.filter(predicate).length }];
    }
    if (s.startsWith('SELECT CASE WHEN EXISTS')) {
      // facet 密碼欄：第一個 bind 是 SELECT 內的 credential_type，其餘是 WHERE binds。
      const [type, ...whereBinds] = binds;
      const predicate = compileWhere(s, whereBinds);
      const counts = { '已設置': 0, '未設置': 0 };
      for (const row of tables.accounts.filter(predicate)) {
        counts[hasCredential(row, type) ? '已設置' : '未設置'] += 1;
      }
      return Object.entries(counts).filter(([, count]) => count > 0)
        .map(([value, count]) => ({ value, count }));
    }
    if (s.startsWith('SELECT COALESCE(')) {
      const predicate = compileWhere(s, binds);
      const isDate = s.includes('date(a.updated_at)');
      const column = isDate ? null : s.match(/TRIM\(a\.(\w+)\)/)[1];
      const groups = new Map();
      for (const row of tables.accounts.filter(predicate)) {
        const value = isDate ? datePart(row.updated_at) : String(row[column] ?? '').trim();
        groups.set(value, (groups.get(value) || 0) + 1);
      }
      const rows = [...groups.entries()].map(([value, count]) => ({ value, count }));
      if (isDate) {
        rows.sort((a, b) => (a.value === '' ? 1 : b.value === '' ? -1 : (a.value < b.value ? 1 : -1)));
      } else {
        rows.sort((a, b) => (a.value === '' ? -1 : b.value === '' ? 1 : (a.value < b.value ? -1 : 1)));
      }
      const limit = Number(s.match(/LIMIT (\d+)$/)?.[1] || rows.length);
      return rows.slice(0, limit);
    }
    if (s.includes('FROM accounts a') && s.includes('has_tapnow')) {
      const [limit, offset] = binds.slice(-2);
      const predicate = compileWhere(s, binds.slice(0, -2));
      const rows = tables.accounts.filter(predicate).map((r) => ({
        ...r,
        has_tapnow: hasCredential(r, 'tapnow') ? 1 : 0,
        has_jimeng: hasCredential(r, 'jimeng') ? 1 : 0,
        has_wechat: hasCredential(r, 'wechat') ? 1 : 0,
        has_qq: hasCredential(r, 'qq') ? 1 : 0,
        has_legacy: 0
      }));
      // v03.06.08：序號自然排序 SQL（CASE WHEN ... GLOB）與其他排序的自然序號 tie-break
      const serialGroup = (v) => /^公司\d+號$/.test(v) ? 0 : /^个人\d+號$/.test(v) ? 1
        : v === '配音供应商' ? 3 : 2;
      const compareSerial = (x, y) => {
        const a = String(x || ''); const b = String(y || '');
        const ga = serialGroup(a); const gb = serialGroup(b);
        if (ga !== gb) return ga - gb;
        if (ga === 0 || ga === 1) {
          const diff = Number(a.slice(2, -1)) - Number(b.slice(2, -1));
          if (diff) return diff;
        }
        return a.localeCompare(b, 'zh-Hans-CN', { numeric: true });
      };
      if (s.includes('ORDER BY CASE WHEN')) {
        const dir = /END (ASC|DESC)/.exec(s)?.[1] === 'DESC' ? -1 : 1;
        rows.sort((a, b) => (compareSerial(a.account_serial, b.account_serial) ||
          String(a.account).localeCompare(String(b.account))) * dir);
        return rows.slice(offset, offset + limit);
      }
      const order = s.match(/ORDER BY (a\.\w+|has_\w+)(?: COLLATE NOCASE)? (ASC|DESC)/);
      const key = order[1].replace('a.', '');
      const dir = order[2] === 'DESC' ? -1 : 1;
      rows.sort((a, b) => {
        const cmp = typeof a[key] === 'number'
          ? a[key] - b[key]
          : String(a[key] || '').localeCompare(String(b[key] || ''));
        if (cmp !== 0) return cmp * dir;
        return compareSerial(a.account_serial, b.account_serial) ||
          String(a.account).localeCompare(String(b.account));
      });
      return rows.slice(offset, offset + limit);
    }
    if (s.includes('FROM accounts ORDER BY')) {
      return [...tables.accounts].sort((a, b) =>
        String(a.account_serial).localeCompare(String(b.account_serial)) ||
        String(a.account).localeCompare(String(b.account)));
    }
    if (s.startsWith('SELECT account, credential_type FROM account_credentials')) {
      return tables.account_credentials
        .filter((r) => String(r.credential_type).startsWith('tool:') && binds.includes(r.account));
    }
    if (s.startsWith('SELECT id, name, sort_order, created_at, updated_at FROM account_credential_categories')) {
      return [];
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

function seed() {
  const add = (row, credentials = {}) => {
    fakeDb.tables.accounts.push({
      password_encrypted: '', source_subscription_id: null,
      created_at: '2026-11-01T00:00:00.000Z', real_name: '', account_type: '', ownership: '', status: '生效',
      ...row
    });
    for (const [type, cipher] of Object.entries(credentials)) {
      fakeDb.tables.account_credentials.push({
        account: row.account, credential_type: type, password_encrypted: cipher,
        created_at: '2026-11-01T00:00:00.000Z', updated_at: row.updated_at
      });
    }
  };
  add({ account_serial: '公司01號', account: 'a1@x', real_name: '張三', account_type: '主账号', ownership: '公司', updated_at: '2026-12-20T10:00:00.000Z' },
    { tapnow: 'CIPHER-TAPNOW-A1', jimeng: 'CIPHER-JIMENG-A1' });
  add({ account_serial: '公司02號', account: 'a2@x', real_name: '李四', account_type: '主账号', ownership: '公司', updated_at: '2026-12-20T23:59:00.000Z' },
    { wechat: 'CIPHER-WECHAT-A2' });
  // tapnow 有列但密文為空 → 視為未設置
  add({ account_serial: '公司03號', account: 'a3@x', real_name: '張三', account_type: '备用号', ownership: '公司', updated_at: '2026-12-21T00:00:00.000Z' },
    { tapnow: '' });
  add({ account_serial: '个人01號', account: 'b1@x', real_name: '王五', account_type: '主账号', ownership: '个人', updated_at: '2026-12-21T12:00:00.000Z' },
    { tapnow: 'CIPHER-TAPNOW-B1', qq: 'CIPHER-QQ-B1' });
  add({ account_serial: '个人02號', account: 'b2@x', real_name: null, account_type: '', ownership: '个人', updated_at: '2026-12-22T09:00:00.000Z' });
  add({ account_serial: 'A-001', account: 'c1@x', real_name: '趙六', account_type: '备用号', ownership: '', updated_at: '' });
  for (let i = 4; i <= 15; i++) {
    add({
      account_serial: `公司${String(i).padStart(2, '0')}號`, account: `d${i}@x`,
      real_name: `員工${i}`, account_type: '主账号', ownership: '公司',
      updated_at: '2026-11-30T08:00:00.000Z'
    });
  }
}

async function callAccounts(path, method = 'GET', body) {
  const res = await handleAccounts(new Request(`http://localhost/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {})
  }), d1Env, path.split('?')[0]);
  return { res, body: await res.json() };
}

const accountsOf = (result) => result.items.map((item) => item.account).sort();

beforeEach(async () => {
  await clearKv();
  fakeDb.tables.accounts.length = 0;
  fakeDb.tables.account_credentials.length = 0;
  fakeDb.tables.account_history.length = 0;
  fakeDb.tables.account_serial_counters.length = 0;
  seed();
});

describe('Batch D filters 篩選組合', () => {
  it('無 filters / 只有 q 時語意不變', async () => {
    expect((await listPaged(d1Env, {})).total).toBe(18);
    const search = await listPaged(d1Env, { q: '張三' });
    expect(accountsOf(search)).toEqual(['a1@x', 'a3@x']);
  });

  it('文字欄欄內 OR、多欄 AND、精確比對（非子字串）、值 trim', async () => {
    const orResult = await listPaged(d1Env, { filters: { realName: ['張三', '李四'], ownership: ['公司'] } });
    expect(accountsOf(orResult)).toEqual(['a1@x', 'a2@x', 'a3@x']);
    expect(orResult.total).toBe(3);
    const andResult = await listPaged(d1Env, { filters: { realName: ['張三'], accountType: ['备用号'] } });
    expect(accountsOf(andResult)).toEqual(['a3@x']);
    expect((await listPaged(d1Env, { filters: { realName: ['張'] } })).total).toBe(0);
    expect(accountsOf(await listPaged(d1Env, { filters: { realName: [' 張三 '] } }))).toEqual(['a1@x', 'a3@x']);
    expect(accountsOf(await listPaged(d1Env, {
      filters: { accountSerial: ['公司01號', '个人01號'], account: ['b1@x', 'a2@x'] }
    }))).toEqual(['b1@x']);
  });

  it('空字串值代表欄位為空/NULL，可與非空值 OR', async () => {
    expect(accountsOf(await listPaged(d1Env, { filters: { realName: [''] } }))).toEqual(['b2@x']);
    expect(accountsOf(await listPaged(d1Env, { filters: { ownership: [''] } }))).toEqual(['c1@x']);
    const mixed = await listPaged(d1Env, { filters: { accountType: ['备用号', ''] } });
    expect(accountsOf(mixed)).toEqual(['a3@x', 'b2@x', 'c1@x']);
    expect(mixed.total).toBe(3);
  });

  it('updatedAt 以日期比對、多日期 OR、空字串代表無日期', async () => {
    expect(accountsOf(await listPaged(d1Env, { filters: { updatedAt: ['2026-12-20'] } })))
      .toEqual(['a1@x', 'a2@x']);
    expect(accountsOf(await listPaged(d1Env, { filters: { updatedAt: ['2026-12-21', '2026-12-22'] } })))
      .toEqual(['a3@x', 'b1@x', 'b2@x']);
    expect(accountsOf(await listPaged(d1Env, { filters: { updatedAt: [''] } }))).toEqual(['c1@x']);
    expect(accountsOf(await listPaged(d1Env, { filters: { updatedAt: ['2026-12-22', ''] } })))
      .toEqual(['b2@x', 'c1@x']);
  });

  it('密碼欄只以已設置/未設置篩選，空密文視為未設置，兩者全選等於不限制', async () => {
    expect(accountsOf(await listPaged(d1Env, { filters: { tapnow: ['已設置'] } }))).toEqual(['a1@x', 'b1@x']);
    const unset = await listPaged(d1Env, { filters: { tapnow: ['未設置'] } });
    expect(unset.total).toBe(16);
    expect(accountsOf(unset)).toContain('a3@x');
    expect((await listPaged(d1Env, { filters: { tapnow: ['已設置', '未設置'] } })).total).toBe(18);
    expect(accountsOf(await listPaged(d1Env, { filters: { tapnow: ['已設置'], qq: ['已設置'] } })))
      .toEqual(['b1@x']);
    expect(accountsOf(await listPaged(d1Env, { filters: { wechat: ['已設置'], jimeng: ['未設置'] } })))
      .toEqual(['a2@x']);
  });

  it('q 與 filters 組合，total 與分頁正確', async () => {
    expect(accountsOf(await listPaged(d1Env, { q: '張', filters: { ownership: ['个人'] } }))).toEqual([]);
    expect(accountsOf(await listPaged(d1Env, { q: '張', filters: { accountType: ['备用号'] } }))).toEqual(['a3@x']);

    const page1 = await listPaged(d1Env, { filters: { accountType: ['主账号'] }, page: 1, pageSize: 10 });
    expect(page1).toMatchObject({ total: 15, page: 1, pageSize: 10, totalPages: 2 });
    // v03.06.08 需求3：預設帳號序號自然升序（公司01→公司15→个人01）
    expect(page1.items.map((item) => item.account)).toEqual(
      ['a1@x', 'a2@x', 'd4@x', 'd5@x', 'd6@x', 'd7@x', 'd8@x', 'd9@x', 'd10@x', 'd11@x']);
    const page2 = await listPaged(d1Env, { filters: { accountType: ['主账号'] }, page: 2, pageSize: 10 });
    expect(page2.items.map((item) => item.account)).toEqual(['d12@x', 'd13@x', 'd14@x', 'd15@x', 'b1@x']);
    const clamped = await listPaged(d1Env, { filters: { accountType: ['主账号'] }, page: 99, pageSize: 10 });
    expect(clamped.page).toBe(2);
  });

  it('篩選結果不含密文；匯出 listAllRaw 語意不變（仍含密文）', async () => {
    const result = await listPaged(d1Env, { filters: { tapnow: ['已設置'] } });
    expect(JSON.stringify(result)).not.toContain('CIPHER');
    expect(result.items[0].credentialStatus.tapnow).toBe(true);
    expect(JSON.stringify(await listAllRaw(d1Env))).toContain('CIPHER-TAPNOW-A1');
  });
});

describe('Batch D facet distinct 值', () => {
  it('文字欄 distinct + 計數，空值以 "" 呈現並排最前', async () => {
    const typeFacet = await listAccountFacets(d1Env, 'accountType');
    expect(typeFacet.field).toBe('accountType');
    expect(typeFacet.truncated).toBe(false);
    expect(typeFacet.values).toEqual([
      { value: '', count: 1 },
      { value: '主账号', count: 15 },
      { value: '备用号', count: 2 }
    ]);
    const nameFacet = await listAccountFacets(d1Env, 'realName');
    expect(nameFacet.values[0]).toEqual({ value: '', count: 1 });
    expect(nameFacet.values).toContainEqual({ value: '張三', count: 2 });
    const ownershipFacet = await listAccountFacets(d1Env, 'ownership');
    expect(ownershipFacet.values).toContainEqual({ value: '', count: 1 });
    expect(ownershipFacet.values).toContainEqual({ value: '公司', count: 15 });
    expect(ownershipFacet.values).toContainEqual({ value: '个人', count: 2 });
  });

  it('updatedAt facet 回日期清單（新到舊、無日期 "" 排最後）', async () => {
    const facet = await listAccountFacets(d1Env, 'updatedAt');
    expect(facet.values).toEqual([
      { value: '2026-12-22', count: 1 },
      { value: '2026-12-21', count: 2 },
      { value: '2026-12-20', count: 2 },
      { value: '2026-11-30', count: 12 },
      { value: '', count: 1 }
    ]);
  });

  it('密碼欄 facet 只回已設置/未設置兩項計數，不洩漏密文', async () => {
    const facet = await listAccountFacets(d1Env, 'tapnow');
    expect(facet.values).toEqual([
      { value: '已設置', count: 2 },
      { value: '未設置', count: 16 }
    ]);
    expect(JSON.stringify(facet)).not.toContain('CIPHER');
    const qqFacet = await listAccountFacets(d1Env, 'qq', { filters: { ownership: ['公司'] } });
    expect(qqFacet.values).toEqual([
      { value: '已設置', count: 0 },
      { value: '未設置', count: 15 }
    ]);
  });

  it('facet 反映 q 與其他欄 filters 上下文，排除自身欄位', async () => {
    const byOwnership = await listAccountFacets(d1Env, 'accountType', { filters: { ownership: ['公司'] } });
    expect(byOwnership.values).toEqual([
      { value: '主账号', count: 14 },
      { value: '备用号', count: 1 }
    ]);
    // 自身欄位的既有選擇不應縮小自己的 facet
    const excludingSelf = await listAccountFacets(d1Env, 'accountType', {
      filters: { ownership: ['公司'], accountType: ['备用号'] }
    });
    expect(excludingSelf.values).toEqual(byOwnership.values);
    const byQ = await listAccountFacets(d1Env, 'accountType', { q: '張三' });
    expect(byQ.values).toEqual([
      { value: '主账号', count: 1 },
      { value: '备用号', count: 1 }
    ]);
    const byCredential = await listAccountFacets(d1Env, 'ownership', { filters: { tapnow: ['已設置'] } });
    expect(byCredential.values).toContainEqual({ value: '公司', count: 1 });
    expect(byCredential.values).toContainEqual({ value: '个人', count: 1 });
  });
});

describe('Batch D 非法欄位/值一致報錯', () => {
  it('repo：未知欄位、非陣列、非字串、非法密碼狀態/日期、超上限都拋 ACCOUNT_FILTER_INVALID', async () => {
    const invalidFilters = [
      { unknownField: ['x'] },
      { password: ['x'] },
      { realName: '張三' },
      { realName: [123] },
      { tapnow: ['有密碼'] },
      { tapnow: [''] },
      { updatedAt: ['2026-13-01'] },
      { updatedAt: ['2026-02-30'] },
      { updatedAt: ['20-12-2026'] },
      { realName: Array.from({ length: 51 }, (_, i) => `v${i}`) },
      {
        realName: Array.from({ length: 41 }, (_, i) => `v${i}`),
        accountType: Array.from({ length: 41 }, (_, i) => `t${i}`)
      }
    ];
    for (const filters of invalidFilters) {
      await expect(listPaged(d1Env, { filters })).rejects.toMatchObject({ code: ACCOUNT_FILTER_ERROR_CODE });
    }
    await expect(listPaged(d1Env, { filters: [] })).rejects.toMatchObject({ code: ACCOUNT_FILTER_ERROR_CODE });
    await expect(listAccountFacets(d1Env, 'password')).rejects.toMatchObject({ code: ACCOUNT_FILTER_ERROR_CODE });
    await expect(listAccountFacets(d1Env, '')).rejects.toMatchObject({ code: ACCOUNT_FILTER_ERROR_CODE });
    await expect(listAccountFacets(d1Env, 'realName', { filters: { bogus: ['x'] } }))
      .rejects.toMatchObject({ code: ACCOUNT_FILTER_ERROR_CODE });
  });

  it('handler：filters 解析失敗/非法欄位回 400，合法 filters 與 facets 正常', async () => {
    const badJson = await callAccounts('/accounts?filters=' + encodeURIComponent('{not json'));
    expect(badJson.res.status).toBe(400);
    expect(badJson.body.success).toBe(false);
    const arrayFilters = await callAccounts('/accounts?filters=' + encodeURIComponent('["realName"]'));
    expect(arrayFilters.res.status).toBe(400);
    const unknownField = await callAccounts('/accounts?filters=' +
      encodeURIComponent(JSON.stringify({ password: ['x'] })));
    expect(unknownField.res.status).toBe(400);

    const ok = await callAccounts('/accounts?filters=' +
      encodeURIComponent(JSON.stringify({ realName: ['張三'], tapnow: ['未設置'] })));
    expect(ok.res.status).toBe(200);
    expect(ok.body).toMatchObject({ success: true, total: 1 });
    expect(ok.body.items[0].account).toBe('a3@x');
    expect(JSON.stringify(ok.body)).not.toContain('CIPHER');

    const facet = await callAccounts('/accounts/facets?field=tapnow&filters=' +
      encodeURIComponent(JSON.stringify({ ownership: ['个人'] })));
    expect(facet.res.status).toBe(200);
    expect(facet.body).toMatchObject({
      success: true,
      field: 'tapnow',
      values: [{ value: '已設置', count: 1 }, { value: '未設置', count: 1 }]
    });
    expect(JSON.stringify(facet.body)).not.toContain('CIPHER');

    expect((await callAccounts('/accounts/facets')).res.status).toBe(400);
    expect((await callAccounts('/accounts/facets?field=password')).res.status).toBe(400);
    expect((await callAccounts('/accounts/facets?field=realName&filters=' +
      encodeURIComponent('{bad'))).res.status).toBe(400);
  });
});
