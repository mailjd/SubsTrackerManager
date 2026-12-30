// @ts-check
/**
 * 訂閱帳本（subscription_ledger）倉庫 — Batch E 後端。
 *
 * 帳本是累計、唯讀、不可變的付款事件流水（歷史頁資料來源），與
 * subscription_history 變更審計分開：審計記「資料被改了什麼」，帳本記
 * 「實際付了什麼」。帳本只增不改不刪；所有寫入都以 idempotency_key
 * UNIQUE + INSERT OR IGNORE 去重，回填/備份還原重跑不會重複入帳。
 *
 * 欄位映射：DB 的 user_name（避開 SQL 保留字 user）↔ camelCase 的 user；
 * snapshot_json / metadata_json ↔ snapshot / metadata（已 parse 的物件）。
 *
 * 無 D1 綁定時所有讀取回空集、寫入回 skipped，不 throw（舊部署相容）。
 * SQL 刻意保持簡單規律形狀，方便 fake D1 測試求值。
 */
import { ensureD1Schema, hasD1Binding } from './d1-schema.js';
import * as subRepo from './subscriptions.repo.js';

export const LEDGER_BACKFILL_META_KEY = 'subscription_ledger_backfill_v2';
export const LEDGER_BACKFILL_V1_META_KEY = 'subscription_ledger_backfill_v1';
export const LEDGER_BACKFILL_DIRTY_META_KEY = 'subscription_ledger_backfill_dirty';

const LEDGER_COLUMNS = [
  'id', 'idempotency_key', 'event_type', 'source', 'subscription_id',
  'name', 'custom_type', 'category', 'member_level', 'points',
  'account', 'account_serial', 'user_name', 'amount', 'currency',
  'period_value', 'period_unit', 'start_date', 'expiry_date',
  'occurred_at', 'recorded_at', 'snapshot_json', 'metadata_json'
];

const SORT_ORDERS = {
  occurred_desc: 'occurred_at DESC, recorded_at DESC, id DESC',
  occurred_asc: 'occurred_at ASC, recorded_at ASC, id ASC',
  amount_desc: 'amount DESC, occurred_at DESC, recorded_at DESC, id DESC',
  amount_asc: 'amount ASC, occurred_at ASC, recorded_at ASC, id ASC'
};

export const LEDGER_SORTS = Object.keys(SORT_ORDERS);

/** @param {any} value */
function toText(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/** @param {any} value @returns {number|null} */
function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * 日期字串是否有效：須以 YYYY-MM-DD 開頭且為真實日期；
 * 若帶時間部分，整串也須可被 Date.parse。
 * @param {any} value
 */
export function isValidLedgerDate(value) {
  const text = toText(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) return false;
  if (text.length > 10 && Number.isNaN(Date.parse(text))) return false;
  return true;
}

/**
 * 確定性雜湊（FNV-1a + djb2 雙 32-bit → 16 hex），同步、無需 crypto。
 * 只用於冪等鍵/id 生成，不作安全用途。
 * @param {string} text
 */
export function ledgerHashHex(text) {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    fnv ^= code;
    fnv = Math.imul(fnv, 0x01000193) >>> 0;
    djb = (Math.imul(djb, 33) ^ code) >>> 0;
  }
  return fnv.toString(16).padStart(8, '0') + djb.toString(16).padStart(8, '0');
}

/**
 * 舊 paymentHistory 付款的冪等鍵（純函式、確定性）：
 * 含訂閱 id；payment 有 id 時直接用 payment id，
 * 無 id 時用 日期+金額+序號 的雜湊（序號區分同日同額的多筆）。
 * @param {any} sub
 * @param {any} payment
 * @param {number} index payment 在 paymentHistory 中的序號
 */
export function legacyPaymentIdempotencyKey(sub, payment, index) {
  const subscriptionId = toText(sub?.id) || `${toText(sub?.name)}|${toText(sub?.account)}`;
  const paymentId = toText(payment?.id);
  if (paymentId) return `legacy_payment:${subscriptionId}:${paymentId}`;
  const fingerprint = [
    toText(payment?.date),
    payment?.amount === null || payment?.amount === undefined ? '' : String(payment.amount),
    toText(payment?.currency),
    String(index)
  ].join('|');
  return `legacy_payment:${subscriptionId}:h:${ledgerHashHex(fingerprint)}`;
}

/** @param {any} users */
function joinUsers(users) {
  if (Array.isArray(users)) return users.map((u) => toText(u)).filter(Boolean).join(', ');
  return toText(users);
}

/**
 * 由訂閱清單建立舊付款帳本條目（純函式）。
 * 只取 paymentHistory（訂閱本體不是付款事件，不入帳）；
 * occurred_at = payment.date，無效日期跳過；
 * amount/currency 以 payment 優先、start/expiry 以 periodStart/periodEnd 優先，
 * 缺失時回退訂閱值。snapshot 不含任何密碼欄位。
 * @param {any[]} subscriptions
 * @param {string} [recordedAt] 入帳時間（預設現在；測試可注入固定值）
 */
export function buildLegacyLedgerEntries(subscriptions, recordedAt) {
  const recorded = recordedAt || new Date().toISOString();
  const entries = [];
  for (const sub of Array.isArray(subscriptions) ? subscriptions : []) {
    if (!sub || typeof sub !== 'object') continue;
    const payments = Array.isArray(sub.paymentHistory) ? sub.paymentHistory : [];
    payments.forEach((payment, index) => {
      if (!payment || typeof payment !== 'object') return;
      if (!isValidLedgerDate(payment.date)) return;
      const idempotencyKey = legacyPaymentIdempotencyKey(sub, payment, index);
      const amount = toNumberOrNull(payment.amount) ?? toNumberOrNull(sub.amount);
      entries.push({
        id: `ledger_${ledgerHashHex(idempotencyKey)}`,
        idempotencyKey,
        eventType: 'legacy_payment',
        source: 'payment_history_backfill',
        subscriptionId: toText(sub.id) || null,
        name: toText(sub.name),
        customType: toText(sub.customType),
        category: toText(sub.category),
        memberLevel: toText(sub.memberLevel),
        points: toNumberOrNull(sub.points),
        account: toText(sub.account),
        accountSerial: toText(sub.accountSerial),
        user: joinUsers(sub.users),
        amount,
        currency: toText(payment.currency) || toText(sub.currency) || 'CNY',
        periodValue: toNumberOrNull(sub.periodValue),
        periodUnit: toText(sub.periodUnit),
        startDate: toText(payment.periodStart) || toText(sub.startDate) || null,
        expiryDate: toText(payment.periodEnd) || toText(sub.expiryDate) || null,
        occurredAt: toText(payment.date),
        recordedAt: recorded,
        snapshot: {
          subscription: {
            id: toText(sub.id) || null,
            name: toText(sub.name),
            customType: toText(sub.customType),
            category: toText(sub.category),
            memberLevel: toText(sub.memberLevel),
            points: toNumberOrNull(sub.points),
            account: toText(sub.account),
            accountSerial: toText(sub.accountSerial),
            users: Array.isArray(sub.users) ? [...sub.users] : sub.users ?? null,
            amount: toNumberOrNull(sub.amount),
            currency: toText(sub.currency) || 'CNY',
            periodValue: toNumberOrNull(sub.periodValue),
            periodUnit: toText(sub.periodUnit),
            startDate: toText(sub.startDate) || null,
            expiryDate: toText(sub.expiryDate) || null
          },
          payment: { ...payment }
        },
        metadata: {
          paymentType: toText(payment.type),
          note: toText(payment.note),
          paymentId: toText(payment.id) || null,
          paymentIndex: index
        }
      });
    });
  }
  return entries;
}

/** @param {any} value JSON 字串或物件 → 物件|null */
function parseJsonField(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

/** @param {any} row DB row（snake_case）→ camelCase 條目 */
function mapRow(row) {
  return {
    id: String(row.id || ''),
    idempotencyKey: String(row.idempotency_key || ''),
    eventType: String(row.event_type || ''),
    source: String(row.source || ''),
    subscriptionId: row.subscription_id ? String(row.subscription_id) : null,
    name: String(row.name || ''),
    customType: String(row.custom_type || ''),
    category: String(row.category || ''),
    memberLevel: String(row.member_level || ''),
    points: toNumberOrNull(row.points),
    account: String(row.account || ''),
    accountSerial: String(row.account_serial || ''),
    user: String(row.user_name || ''),
    amount: toNumberOrNull(row.amount),
    currency: String(row.currency || 'CNY'),
    periodValue: toNumberOrNull(row.period_value),
    periodUnit: String(row.period_unit || ''),
    startDate: row.start_date ? String(row.start_date) : null,
    expiryDate: row.expiry_date ? String(row.expiry_date) : null,
    occurredAt: String(row.occurred_at || ''),
    recordedAt: String(row.recorded_at || ''),
    snapshot: parseJsonField(row.snapshot_json),
    metadata: parseJsonField(row.metadata_json)
  };
}

/**
 * 把任意來源條目（camelCase 為主、容忍 snake_case）正規化為內部形狀。
 * 驗證失敗回 null：缺 idempotencyKey / name，或 occurredAt 無效日期。
 * 缺 id 時由 idempotencyKey 確定性生成。
 * @param {any} entry
 * @returns {any|null}
 */
function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const idempotencyKey = toText(entry.idempotencyKey ?? entry.idempotency_key);
  const name = toText(entry.name);
  const occurredAt = toText(entry.occurredAt ?? entry.occurred_at);
  if (!idempotencyKey || !name || !isValidLedgerDate(occurredAt)) return null;
  const recordedRaw = toText(entry.recordedAt ?? entry.recorded_at);
  const snapshot = entry.snapshot !== undefined ? entry.snapshot : parseJsonField(entry.snapshotJson ?? entry.snapshot_json);
  const metadata = entry.metadata !== undefined ? entry.metadata : parseJsonField(entry.metadataJson ?? entry.metadata_json);
  return {
    id: toText(entry.id) || `ledger_${ledgerHashHex(idempotencyKey)}`,
    idempotencyKey,
    eventType: toText(entry.eventType ?? entry.event_type) || 'payment',
    source: toText(entry.source),
    subscriptionId: toText(entry.subscriptionId ?? entry.subscription_id) || null,
    name,
    customType: toText(entry.customType ?? entry.custom_type),
    category: toText(entry.category),
    memberLevel: toText(entry.memberLevel ?? entry.member_level),
    points: toNumberOrNull(entry.points),
    account: toText(entry.account),
    accountSerial: toText(entry.accountSerial ?? entry.account_serial),
    user: toText(entry.user ?? entry.user_name ?? entry.userName) || joinUsers(entry.users),
    amount: toNumberOrNull(entry.amount),
    currency: toText(entry.currency) || 'CNY',
    periodValue: toNumberOrNull(entry.periodValue ?? entry.period_value),
    periodUnit: toText(entry.periodUnit ?? entry.period_unit),
    startDate: toText(entry.startDate ?? entry.start_date) || null,
    expiryDate: toText(entry.expiryDate ?? entry.expiry_date) || null,
    occurredAt,
    recordedAt: isValidLedgerDate(recordedRaw) ? recordedRaw : new Date().toISOString(),
    snapshot: snapshot ?? null,
    metadata: metadata ?? null
  };
}

/** @param {any} db @param {any} entry 已正規化條目 */
function buildInsertStatement(db, entry) {
  const placeholders = LEDGER_COLUMNS.map(() => '?').join(', ');
  return db.prepare(
    `INSERT OR IGNORE INTO subscription_ledger (${LEDGER_COLUMNS.join(', ')}) VALUES (${placeholders})`
  ).bind(
    entry.id,
    entry.idempotencyKey,
    entry.eventType,
    entry.source,
    entry.subscriptionId,
    entry.name,
    entry.customType,
    entry.category,
    entry.memberLevel,
    entry.points,
    entry.account,
    entry.accountSerial,
    entry.user,
    entry.amount,
    entry.currency,
    entry.periodValue,
    entry.periodUnit,
    entry.startDate,
    entry.expiryDate,
    entry.occurredAt,
    entry.recordedAt,
    entry.snapshot === null || entry.snapshot === undefined ? null : JSON.stringify(entry.snapshot),
    entry.metadata === null || entry.metadata === undefined ? null : JSON.stringify(entry.metadata)
  );
}

/**
 * 分段 batch 寫入並統計實際新增筆數（INSERT OR IGNORE 以 meta.changes 計；
 * 若環境不回 changes，退而以送出筆數計）。
 * @param {any} db @param {any[]} entries
 */
async function insertEntries(db, entries) {
  let imported = 0;
  const chunkSize = 50;
  for (let i = 0; i < entries.length; i += chunkSize) {
    const chunk = entries.slice(i, i + chunkSize);
    const results = await db.batch(chunk.map((entry) => buildInsertStatement(db, entry)));
    if (Array.isArray(results) && results.some((r) => r && r.meta && typeof r.meta.changes === 'number')) {
      imported += results.reduce((sum, r) => sum + Number(r?.meta?.changes || 0), 0);
    } else {
      imported += chunk.length;
    }
  }
  return imported;
}

/**
 * 舊 paymentHistory 一次性回填入帳本（冪等）。
 * - 無 D1：{ skipped: true }
 * - schema_meta 已有標記：直接回，不重掃 KV
 * - 否則讀全部訂閱、INSERT OR IGNORE 逐筆入帳、寫標記（含時間與筆數）
 * 標記遺失時重跑靠 idempotency_key UNIQUE 不會重複；併發下
 * INSERT OR IGNORE + 標記 INSERT OR REPLACE 可接受（最壞多掃一次）。
 * @param {any} env
 */
export async function ensureLedgerBackfill(env) {
  if (!hasD1Binding(env)) return { skipped: true, reason: 'd1_not_bound', imported: 0, total: 0 };
  await ensureD1Schema(env);
  const db = env.SUBSCRIPTIONS_DB;
  const marker = await db.prepare('SELECT value FROM schema_meta WHERE key = ?')
    .bind(LEDGER_BACKFILL_META_KEY).first();
  const dirty = await db.prepare('SELECT value FROM schema_meta WHERE key = ?')
    .bind(LEDGER_BACKFILL_DIRTY_META_KEY).first();
  if (marker && !dirty) return { skipped: true, reason: 'already_backfilled', imported: 0, total: 0 };

  const subscriptions = await subRepo.listAll(env);
  let entries = buildLegacyLedgerEntries(subscriptions);
  const totalEntries = entries.length;
  // Batch F 後新付款同時有 paymentHistory 與帳本事件（key 不同）。
  // 增量補跑時以既有 key 及 metadata.paymentId+subscriptionId 排除，避免重複。
  try {
    const existingResult = await db.prepare(
      `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger ORDER BY occurred_at ASC, recorded_at ASC, id ASC LIMIT ? OFFSET ?`
    ).bind(50000, 0).all();
    const existingKeys = new Set();
    const existingPayments = new Set();
    for (const row of existingResult.results || []) {
      const item = mapRow(row);
      existingKeys.add(item.idempotencyKey);
      const paymentId = toText(item.metadata?.paymentId);
      if (paymentId) existingPayments.add(`${item.subscriptionId || ''}|${paymentId}`);
    }
    entries = entries.filter((entry) => {
      if (existingKeys.has(entry.idempotencyKey)) return false;
      const paymentId = toText(entry.metadata?.paymentId);
      return !(paymentId && existingPayments.has(`${entry.subscriptionId || ''}|${paymentId}`));
    });
  } catch (error) {
    console.warn('[ledger] 讀取既有帳本鍵失敗，靠 UNIQUE 去重:', error?.message || error);
  }
  const imported = await insertEntries(db, entries);
  const now = new Date().toISOString();
  await db.prepare('INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(
      LEDGER_BACKFILL_META_KEY,
      JSON.stringify({ backfilledAt: now, entries: totalEntries, imported, incremental: true }),
      now
    ).run();
  await db.prepare('DELETE FROM schema_meta WHERE key = ?').bind(LEDGER_BACKFILL_DIRTY_META_KEY).run();
  return { skipped: false, imported, total: totalEntries };
}

/** 帳本 append 失敗後標記待補跑；下次 ensure 會以 paymentHistory 冪等補入。 */
export async function markLedgerBackfillDirty(env) {
  if (!hasD1Binding(env)) return false;
  try {
    await ensureD1Schema(env);
    const now = new Date().toISOString();
    await env.SUBSCRIPTIONS_DB.prepare('INSERT OR REPLACE INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?)')
      .bind(LEDGER_BACKFILL_DIRTY_META_KEY, now, now).run();
    return true;
  } catch (error) {
    console.error('[ledger] 標記待補跑失敗:', error);
    return false;
  }
}

/** 是否已有指定冪等鍵的帳本事件。無 D1 回 false。 */
export async function hasLedgerEntry(env, idempotencyKey) {
  if (!hasD1Binding(env) || !toText(idempotencyKey)) return false;
  await ensureD1Schema(env);
  const row = await env.SUBSCRIPTIONS_DB.prepare(
    'SELECT idempotency_key FROM subscription_ledger WHERE idempotency_key = ?'
  ).bind(toText(idempotencyKey)).first();
  return !!row;
}

/**
 * 追加帳本事件（Batch F 寫入路由/續訂）。
 * 回 { inserted, duplicates, invalid, skipped }；無 D1 skipped=true 不 throw，
 * D1 寫入錯誤則 throw 由呼叫端決定是否阻斷。
 */
export async function appendLedgerEntries(env, entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  if (!hasD1Binding(env)) return { inserted: 0, duplicates: 0, invalid: 0, skipped: true };
  await ensureD1Schema(env);
  const normalized = [];
  let invalid = 0;
  for (const entry of list) {
    const item = normalizeEntry(entry);
    if (item) normalized.push(item);
    else invalid += 1;
  }
  const inserted = normalized.length ? await insertEntries(env.SUBSCRIPTIONS_DB, normalized) : 0;
  return { inserted, duplicates: normalized.length - inserted, invalid, skipped: false };
}

/**
 * Dashboard 用：某日期起的全部帳本事件（先增量回填）。
 * 上限 50000，避免 exportLedger 的 10000 靜默截斷影響年初統計。
 */
export async function listLedgerEntriesSince(env, fromDate) {
  if (!hasD1Binding(env)) return [];
  await ensureLedgerBackfill(env);
  const from = toText(fromDate).slice(0, 10);
  const result = await env.SUBSCRIPTIONS_DB.prepare(
    `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger WHERE date(occurred_at) >= ? ORDER BY occurred_at DESC, recorded_at DESC, id DESC LIMIT ? OFFSET ?`
  ).bind(from, 50000, 0).all();
  return (result.results || []).map(mapRow);
}

/**
 * 組 WHERE 子句（參數化）。
 * q：name/account/account_serial/custom_type/category 子字串 LIKE；
 * type：custom_type 精確；name：精確；account：精確
 * （帳號是實體識別，精確比對避免部分帳號誤命中，模糊搜尋請用 q）；
 * from/to：date(occurred_at) 範圍（含端點，YYYY-MM-DD）。
 * @param {any} filters
 */
function buildWhere(filters = {}) {
  const clauses = [];
  const binds = [];
  const q = toText(filters.q);
  if (q) {
    const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    clauses.push(
      "(name LIKE ? ESCAPE '\\' OR account LIKE ? ESCAPE '\\' OR account_serial LIKE ? ESCAPE '\\' " +
      "OR custom_type LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')"
    );
    binds.push(pattern, pattern, pattern, pattern, pattern);
  }
  const type = toText(filters.type);
  if (type) {
    clauses.push('custom_type = ?');
    binds.push(type);
  }
  const name = toText(filters.name);
  if (name) {
    clauses.push('name = ?');
    binds.push(name);
  }
  const account = toText(filters.account);
  if (account) {
    clauses.push('account = ?');
    binds.push(account);
  }
  const from = toText(filters.from);
  if (from) {
    clauses.push('date(occurred_at) >= ?');
    binds.push(from);
  }
  const to = toText(filters.to);
  if (to) {
    clauses.push('date(occurred_at) <= ?');
    binds.push(to);
  }
  return {
    whereSql: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '',
    binds
  };
}

/** @param {any} sort */
function sortOrderSql(sort) {
  return SORT_ORDERS[toText(sort)] || SORT_ORDERS.occurred_desc;
}

/**
 * 帳本列表（先確保舊付款已回填）。
 * 回 { items, total, page, pageSize, totalPages, totals: { count, amountByCurrency } }；
 * 合計對篩選後全集 GROUP BY currency（amountByCurrency 為 { 貨幣: 金額 }，
 * 金額四捨五入至 2 位小數），不受分頁影響。無 D1 回空集、不 throw。
 * @param {any} env
 * @param {any} [options] { q, type, name, account, from, to, sort, page, pageSize }
 */
export async function listLedger(env, options = {}) {
  const pageSizeRaw = Math.floor(Number(options.pageSize));
  const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0
    ? Math.min(pageSizeRaw, 200)
    : 50;
  const pageRaw = Math.floor(Number(options.page));
  const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;

  if (!hasD1Binding(env)) {
    return {
      items: [], total: 0, page, pageSize, totalPages: 0,
      totals: { count: 0, amountByCurrency: {} }
    };
  }

  await ensureLedgerBackfill(env);
  const db = env.SUBSCRIPTIONS_DB;
  const { whereSql, binds } = buildWhere(options);

  const countRow = await db.prepare(
    `SELECT COUNT(*) AS total FROM subscription_ledger${whereSql}`
  ).bind(...binds).first();
  const total = Number(countRow?.total || 0);

  const totalsResult = await db.prepare(
    `SELECT currency, SUM(amount) AS total_amount, COUNT(*) AS cnt FROM subscription_ledger${whereSql} GROUP BY currency`
  ).bind(...binds).all();
  /** @type {Record<string, number>} */
  const amountByCurrency = {};
  for (const row of totalsResult.results || []) {
    const currency = String(row.currency || 'CNY');
    amountByCurrency[currency] = Math.round(Number(row.total_amount || 0) * 100) / 100;
  }

  const offset = (page - 1) * pageSize;
  const rowsResult = await db.prepare(
    `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger${whereSql} ORDER BY ${sortOrderSql(options.sort)} LIMIT ? OFFSET ?`
  ).bind(...binds, pageSize, offset).all();

  return {
    items: (rowsResult.results || []).map(mapRow),
    total,
    page,
    pageSize,
    totalPages: total === 0 ? 0 : Math.ceil(total / pageSize),
    totals: { count: total, amountByCurrency }
  };
}

/**
 * 匯出用：同篩選、同排序，不分頁，上限 10000 筆。無 D1 回 []。
 * @param {any} env @param {any} [filters]
 */
export async function exportLedger(env, filters = {}) {
  if (!hasD1Binding(env)) return [];
  await ensureLedgerBackfill(env);
  const { whereSql, binds } = buildWhere(filters);
  const result = await env.SUBSCRIPTIONS_DB.prepare(
    `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger${whereSql} ORDER BY ${sortOrderSql(filters.sort)} LIMIT ? OFFSET ?`
  ).bind(...binds, 10000, 0).all();
  return (result.results || []).map(mapRow);
}

/**
 * 備份用：全表 camelCase 陣列（上限 50000，依發生時間舊→新）。
 * 只確保 schema 存在；回填由呼叫端（備份匯出）先做 ensureLedgerBackfill。
 * 無 D1 回 []。
 * @param {any} env
 */
export async function listAllLedgerForBackup(env) {
  if (!hasD1Binding(env)) return [];
  await ensureD1Schema(env);
  const result = await env.SUBSCRIPTIONS_DB.prepare(
    `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger ORDER BY occurred_at ASC, recorded_at ASC, id ASC LIMIT ? OFFSET ?`
  ).bind(50000, 0).all();
  return (result.results || []).map(mapRow);
}

/**
 * 備份還原用：INSERT OR IGNORE 冪等帶入，不刪除任何現有帳本。
 * 驗證 idempotencyKey / name / occurredAt，缺 id 由 key 雜湊生成；
 * 無效或重複者計入 skipped。無 D1 全部 skipped。
 * @param {any} env @param {any[]} entries
 * @returns {Promise<{ imported: number, skipped: number }>}
 */
export async function restoreLedger(env, entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!hasD1Binding(env)) return { imported: 0, skipped: list.length };
  await ensureD1Schema(env);
  const normalized = [];
  let invalid = 0;
  for (const entry of list) {
    const item = normalizeEntry(entry);
    if (item) normalized.push(item);
    else invalid += 1;
  }
  const imported = await insertEntries(env.SUBSCRIPTIONS_DB, normalized);
  return { imported, skipped: invalid + (normalized.length - imported) };
}

/**
 * v03.06.09 需求8：SuperAdmin 編輯/刪除錯誤帳本記錄（handler 做門禁）。
 * 可編輯欄位白名單（名稱/類型/分類/會員級別/點數/帳號/序號/使用人/
 * 金額/幣種/週期/開始/到期/發生日期/事件/來源/備註）；id 與
 * idempotency_key 不變——備份還原 INSERT OR IGNORE 不會把舊值寫回來
 * 覆蓋修正，Dashboard 統計讀帳本自動跟隨。不動訂閱記錄本身。
 * 備註存 metadata.note（與回填/儀表板 recentPayments 口徑一致）。
 */
export const LEDGER_EDITABLE_FIELDS = [
  'name', 'customType', 'category', 'memberLevel', 'points', 'account',
  'accountSerial', 'user', 'amount', 'currency', 'periodValue',
  'periodUnit', 'startDate', 'expiryDate', 'occurredAt', 'eventType',
  'source', 'note'
];

function ledgerEditError(message, status) {
  const error = /** @type {any} */ (new Error(message));
  error.status = status;
  return error;
}

/** @param {any} env @param {string} id */
export async function getLedgerEntry(env, id) {
  if (!hasD1Binding(env)) return null;
  await ensureD1Schema(env);
  const row = await env.SUBSCRIPTIONS_DB.prepare(
    `SELECT ${LEDGER_COLUMNS.join(', ')} FROM subscription_ledger WHERE id = ?`
  ).bind(String(id || '')).first();
  return row ? mapRow(row) : null;
}

/**
 * @param {any} env @param {string} id @param {any} patch 白名單欄位子集
 * @returns {Promise<any>} 更新後條目
 */
export async function updateLedgerEntry(env, id, patch) {
  if (!hasD1Binding(env)) throw ledgerEditError('D1 数据库未绑定', 503);
  const current = await getLedgerEntry(env, id);
  if (!current) throw ledgerEditError('訂閱歷史記錄不存在', 404);
  const input = patch && typeof patch === 'object' ? patch : {};
  const next = { ...current };
  for (const field of LEDGER_EDITABLE_FIELDS) {
    if (field === 'note') continue;
    if (Object.prototype.hasOwnProperty.call(input, field)) next[field] = input[field];
  }
  next.name = toText(next.name);
  if (!next.name) throw ledgerEditError('訂閱名稱不能为空', 400);
  next.occurredAt = toText(next.occurredAt);
  if (!isValidLedgerDate(next.occurredAt)) throw ledgerEditError('日期格式錯誤，應為 YYYY-MM-DD', 400);
  for (const field of ['startDate', 'expiryDate']) {
    next[field] = toText(next[field]) || null;
    if (next[field] && !isValidLedgerDate(next[field])) {
      throw ledgerEditError(`${field} 日期格式錯誤，應為 YYYY-MM-DD`, 400);
    }
  }
  for (const field of ['amount', 'points', 'periodValue']) {
    if (next[field] === '' || next[field] === null || next[field] === undefined) next[field] = null;
    else if (!Number.isFinite(Number(next[field]))) throw ledgerEditError(`${field} 必須是數字`, 400);
    else next[field] = Number(next[field]);
  }
  for (const field of ['customType', 'category', 'memberLevel', 'account', 'accountSerial', 'user', 'periodUnit', 'eventType', 'source']) {
    next[field] = toText(next[field]);
  }
  next.currency = toText(next.currency) || 'CNY';
  const metadata = { ...(current.metadata && typeof current.metadata === 'object' ? current.metadata : {}) };
  if (Object.prototype.hasOwnProperty.call(input, 'note')) {
    const note = toText(input.note);
    if (note) metadata.note = note; else delete metadata.note;
  }
  metadata.editedAt = new Date().toISOString();
  await env.SUBSCRIPTIONS_DB.prepare(
    `UPDATE subscription_ledger SET name = ?, custom_type = ?, category = ?,
     member_level = ?, points = ?, account = ?, account_serial = ?,
     user_name = ?, amount = ?, currency = ?, period_value = ?,
     period_unit = ?, start_date = ?, expiry_date = ?, occurred_at = ?,
     event_type = ?, source = ?, metadata_json = ? WHERE id = ?`
  ).bind(
    next.name, next.customType, next.category, next.memberLevel, next.points,
    next.account, next.accountSerial, next.user, next.amount, next.currency,
    next.periodValue, next.periodUnit, next.startDate, next.expiryDate,
    next.occurredAt, next.eventType, next.source,
    JSON.stringify(metadata), current.id
  ).run();
  return getLedgerEntry(env, current.id);
}

/** @param {any} env @param {string} id @returns {Promise<boolean>} 是否刪到 */
export async function deleteLedgerEntry(env, id) {
  if (!hasD1Binding(env)) throw ledgerEditError('D1 数据库未绑定', 503);
  await ensureD1Schema(env);
  const result = await env.SUBSCRIPTIONS_DB.prepare(
    'DELETE FROM subscription_ledger WHERE id = ?'
  ).bind(String(id || '')).run();
  const changes = result && result.meta && typeof result.meta.changes === 'number'
    ? result.meta.changes : null;
  if (changes !== null) return changes > 0;
  return !(await getLedgerEntry(env, id));
}
