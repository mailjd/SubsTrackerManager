// @ts-check
/**
 * D1 独立账号数据库。
 *
 * 数据模型：
 * - accounts：账号序号、账号、实名人、账号类型等账号资料。
 * - account_credentials：按工具独立保存 AES-GCM 密文，并以唯一账号(account)关联。
 *   当前工具：Tapnow / 即梦 / 微信 / QQ；另保留 legacy 槽位兼容旧版单一密码。
 *
 * 账号默认仍是一对一映射；仅“配音供应商”允许多个不同账号共用同一个账号序号。
 * 账号(account)始终保持唯一，避免重复建立同一登录账号。
 */

import * as subRepo from './subscriptions.repo.js';
import { recordSubscriptionChange } from './subscription-history.repo.js';
import { ensureD1Schema } from './d1-schema.js';

export const ACCOUNT_CREDENTIAL_TYPES = ['tapnow', 'jimeng', 'wechat', 'qq'];
const ALL_CREDENTIAL_TYPES = [...ACCOUNT_CREDENTIAL_TYPES, 'legacy'];

// v03.06.08 需求1：工具密碼分類。分類註冊於 account_credential_categories，
// 密碼值沿用 account_credentials，credential_type='tool:<分類id>'，
// 與固定欄同為 AES-GCM 密文；改名只改註冊表名稱，不動任何密文。
export const TOOL_CREDENTIAL_PREFIX = 'tool:';
export function isToolCredentialType(type) {
  return /^tool:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(String(type || ''));
}
export function toolCredentialType(categoryId) {
  return TOOL_CREDENTIAL_PREFIX + String(categoryId || '');
}
/** 固定欄顯示名保留字：分類名不可與既有密碼欄重名，避免表單/導出混淆。 */
export const RESERVED_CREDENTIAL_CATEGORY_NAMES = [
  'tapnow', 'jimeng', 'wechat', 'qq', 'legacy', '即梦', '即夢', '微信', '旧版', '舊版', '旧版密码', '舊版密碼'
];
export const DUPLICATE_SERIAL_EXCEPTIONS = ['配音供应商'];

let accountsSeedReady = false;

/** @param {any} env */
export function hasAccountsDb(env) {
  return !!(env && env.SUBSCRIPTIONS_DB && typeof env.SUBSCRIPTIONS_DB.prepare === 'function');
}

function normalizeSerial(value) { return String(value || '').trim(); }
function normalizeAccount(value) { return String(value || '').trim(); }
function normalizeText(value) { return String(value || '').trim(); }

/** 公/私（ownership）值域：'公司' / '个人' / ''（未分類）。 */
export const ACCOUNT_OWNERSHIPS = ['公司', '个人'];

/** 依序號「含有」推斷公/私（Batch I 需求 7）：含「公司」→ 公司、含「个人」→ 个人，其餘未分類。 */
export function inferOwnership(serial) {
  const value = normalizeSerial(serial);
  if (value.includes('公司')) return '公司';
  if (value.includes('个人')) return '个人';
  return '';
}

/** 帳號狀態值域（Batch I 需求 8）：'生效' / '停用'，預設生效。 */
export const ACCOUNT_STATUSES = ['生效', '停用'];

/** 正規化狀態：合法值原樣保留，否則回 fallback（預設生效，舊資料/舊備份相容）。 */
export function normalizeAccountStatus(value, fallback = '生效') {
  const status = normalizeText(value);
  if (ACCOUNT_STATUSES.includes(status)) return status;
  return ACCOUNT_STATUSES.includes(fallback) ? fallback : '生效';
}

/** 正規化 ownership：合法值原樣保留，否則依序號前綴推斷（舊資料/舊備份相容）。 */
export function normalizeOwnership(value, serial = '') {
  const ownership = normalizeText(value);
  if (ACCOUNT_OWNERSHIPS.includes(ownership)) return ownership;
  return inferOwnership(serial);
}

/** 解析序號編號：公司01號 → 1；不符合該公/私格式回傳 null。 */
export function parseSerialNumber(ownership, serial) {
  if (!ACCOUNT_OWNERSHIPS.includes(ownership)) return null;
  const match = normalizeSerial(serial).match(new RegExp(`^${ownership}(\\d+)號$`));
  return match ? Number(match[1]) : null;
}

/** 格式化自動序號：公司01號 / 个人01號，>99 自然三位數。 */
export function formatAccountSerial(ownership, number) {
  return `${ownership}${String(number).padStart(2, '0')}號`;
}

const serialDigitsCondition = (prefix) =>
  `account_serial GLOB '${prefix}*號' AND substr(account_serial, 3, length(account_serial) - 3) <> '' ` +
  `AND substr(account_serial, 3, length(account_serial) - 3) NOT GLOB '*[^0-9]*'`;

/** 現存序號最大編號與計數器取大者，確保手動匯入大序號後自動分配不衝突。 */
async function currentSerialBase(env, ownership) {
  const db = env.SUBSCRIPTIONS_DB;
  const counterRow = await db.prepare(
    'SELECT last_number FROM account_serial_counters WHERE ownership = ?'
  ).bind(ownership).first();
  const maxRow = await db.prepare(
    `SELECT COALESCE(MAX(CAST(substr(account_serial, 3, length(account_serial) - 3) AS INTEGER)), 0) AS max_number
     FROM accounts WHERE ${serialDigitsCondition(ownership)}`
  ).first();
  return Math.max(Number(counterRow?.last_number || 0), Number(maxRow?.max_number || 0));
}

/** 預覽下一個自動序號（不保留、不寫入）。 */
export async function previewNextSerial(env, ownership) {
  const value = normalizeText(ownership);
  if (!ACCOUNT_OWNERSHIPS.includes(value)) return { success: false, message: '公/私只能是「公司」或「个人」' };
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const next = (await currentSerialBase(env, value)) + 1;
  return { success: true, ownership: value, nextNumber: next, accountSerial: formatAccountSerial(value, next) };
}

/**
 * 權威分配下一個自動序號並推進計數器（只增不減，刪除不重用）。
 * 併發下若序號已被占用，自動取下一號重試（上限 50 次）。
 */
export async function allocateNextSerial(env, ownership) {
  const value = normalizeText(ownership);
  if (!ACCOUNT_OWNERSHIPS.includes(value)) return { success: false, message: '公/私只能是「公司」或「个人」' };
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const db = env.SUBSCRIPTIONS_DB;
  for (let attempt = 0; attempt < 50; attempt++) {
    const next = (await currentSerialBase(env, value)) + 1;
    await db.prepare(`INSERT INTO account_serial_counters (ownership, last_number, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(ownership) DO UPDATE SET
        last_number = MAX(last_number, excluded.last_number),
        updated_at = excluded.updated_at`)
      .bind(value, next, new Date().toISOString()).run();
    const serial = formatAccountSerial(value, next);
    const taken = await getBySerial(env, serial);
    if (!taken) return { success: true, ownership: value, nextNumber: next, accountSerial: serial };
  }
  return { success: false, message: '自动分配账号序号失败，请重试' };
}

/** 手改序號符合公/私格式時推進計數器，避免日後自動分配撞號/重用。 */
export async function bumpSerialCounter(env, ownership, serial) {
  const number = parseSerialNumber(ownership, serial);
  if (number === null || !hasAccountsDb(env)) return;
  try {
    await env.SUBSCRIPTIONS_DB.prepare(`INSERT INTO account_serial_counters (ownership, last_number, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(ownership) DO UPDATE SET
        last_number = MAX(last_number, excluded.last_number),
        updated_at = excluded.updated_at`)
      .bind(ownership, number, new Date().toISOString()).run();
  } catch (error) {
    console.warn('[accounts] 推进序号计数器失败:', error?.message || error);
  }
}

export function isDuplicateSerialAllowed(serial) {
  return DUPLICATE_SERIAL_EXCEPTIONS.includes(normalizeSerial(serial));
}

function emptyCredentialMap() {
  return { tapnow: '', jimeng: '', wechat: '', qq: '', legacy: '' };
}

function credentialStatusFromMap(map = {}) {
  const status = {
    tapnow: !!map.tapnow,
    jimeng: !!map.jimeng,
    wechat: !!map.wechat,
    qq: !!map.qq,
    legacy: !!map.legacy
  };
  for (const [type, value] of Object.entries(map || {})) {
    if (isToolCredentialType(type)) status[type] = !!value;
  }
  return status;
}

function anyCredential(status = {}) {
  return Object.values(status || {}).some(Boolean);
}

function mapBaseRow(row) {
  if (!row) return null;
  return {
    accountSerial: String(row.account_serial || ''),
    account: String(row.account || ''),
    realName: String(row.real_name || ''),
    accountType: String(row.account_type || ''),
    ownership: normalizeOwnership(row.ownership, row.account_serial),
    status: normalizeAccountStatus(row.status),
    legacyPasswordEncrypted: String(row.password_encrypted || ''),
    sourceSubscriptionId: row.source_subscription_id ? String(row.source_subscription_id) : '',
    createdAt: row.created_at ? String(row.created_at) : '',
    updatedAt: row.updated_at ? String(row.updated_at) : ''
  };
}

/** @param {any} env @param {string} account */
async function loadCredentialMap(env, account) {
  const map = emptyCredentialMap();
  const value = normalizeAccount(account);
  if (!value) return map;
  try {
    const result = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT credential_type, password_encrypted
      FROM account_credentials
      WHERE account = ?
    `).bind(value).all();
    for (const row of result.results || []) {
      const type = String(row.credential_type || '');
      if (ALL_CREDENTIAL_TYPES.includes(type) || isToolCredentialType(type)) map[type] = String(row.password_encrypted || '');
    }
  } catch (error) {
    console.error('[accounts] 读取账号凭据失败:', error);
  }
  return map;
}

/** @param {any} env @param {any} base */
async function hydrateRow(env, base) {
  const mapped = mapBaseRow(base);
  if (!mapped) return null;
  const credentialsEncrypted = await loadCredentialMap(env, mapped.account);
  if (!credentialsEncrypted.legacy && mapped.legacyPasswordEncrypted) {
    credentialsEncrypted.legacy = mapped.legacyPasswordEncrypted;
  }
  const credentialStatus = credentialStatusFromMap(credentialsEncrypted);
  return {
    ...mapped,
    credentialsEncrypted,
    credentialStatus,
    hasPassword: anyCredential(credentialStatus),
    hasLegacyPassword: credentialStatus.legacy,
    passwordEncrypted: credentialsEncrypted.legacy || mapped.legacyPasswordEncrypted || ''
  };
}

function safeRow(row) {
  if (!row) return null;
  const {
    credentialsEncrypted: _credentialsEncrypted,
    legacyPasswordEncrypted: _legacyPasswordEncrypted,
    passwordEncrypted: _passwordEncrypted,
    ...safe
  } = row;
  return safe;
}

/** @param {D1Database} db @param {string} action @param {any} row @param {any} [metadata] */
function buildHistoryStatement(db, action, row, metadata = {}) {
  const accountSerial = normalizeSerial(row?.accountSerial || row?.account_serial);
  const account = normalizeAccount(row?.account);
  const realName = normalizeText(row?.realName || row?.real_name);
  const accountType = normalizeText(row?.accountType || row?.account_type);
  const ownership = normalizeOwnership(row?.ownership, accountSerial);
  const accountStatus = normalizeAccountStatus(row?.status);
  const status = row?.credentialStatus || credentialStatusFromMap(row?.credentialsEncrypted || {
    legacy: row?.passwordEncrypted || row?.password_encrypted || ''
  });
  const enrichedMetadata = {
    ...metadata,
    realName,
    accountType,
    ownership,
    status: accountStatus,
    credentialStatus: status
  };
  return db.prepare(`
    INSERT INTO account_history (
      account_serial, action, changed_at, account, has_password, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    accountSerial,
    action || 'update',
    new Date().toISOString(),
    account,
    anyCredential(status) ? 1 : 0,
    JSON.stringify(enrichedMetadata)
  );
}

/** @param {any} env @param {string} serial */
export async function getBySerial(env, serial) {
  if (!hasAccountsDb(env)) return null;
  try { await ensureD1Schema(env); } catch { return null; }
  const value = normalizeSerial(serial);
  if (!value) return null;
  try {
    const row = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT account_serial, account, real_name, account_type, ownership, status, password_encrypted,
             source_subscription_id, created_at, updated_at
      FROM accounts
      WHERE account_serial = ?
      ORDER BY updated_at DESC, account COLLATE NOCASE ASC
      LIMIT 1
    `).bind(value).first();
    return await hydrateRow(env, row);
  } catch (error) {
    console.error('[accounts] 按账号序号查询失败:', error);
    return null;
  }
}

/** @param {any} env @param {string} account */
export async function getByAccount(env, account) {
  if (!hasAccountsDb(env)) return null;
  try { await ensureD1Schema(env); } catch { return null; }
  const value = normalizeAccount(account);
  if (!value) return null;
  try {
    const row = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT account_serial, account, real_name, account_type, ownership, status, password_encrypted,
             source_subscription_id, created_at, updated_at
      FROM accounts WHERE account = ?
    `).bind(value).first();
    return await hydrateRow(env, row);
  } catch (error) {
    console.error('[accounts] 按账号查询失败:', error);
    return null;
  }
}

/** 返回订阅编辑页双向联动所需映射，不包含任何密码密文。 */
export async function listOptions(env) {
  if (!hasAccountsDb(env)) return [];
  try {
    await ensureD1Schema(env);
    const result = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT a.account_serial, a.account, a.real_name, a.account_type, a.ownership, a.status, a.updated_at,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='tapnow' AND c.password_encrypted<>'') AS has_tapnow,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='jimeng' AND c.password_encrypted<>'') AS has_jimeng,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='wechat' AND c.password_encrypted<>'') AS has_wechat,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='qq' AND c.password_encrypted<>'') AS has_qq,
        (a.password_encrypted<>'' OR EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='legacy' AND c.password_encrypted<>'')) AS has_legacy,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type LIKE 'tool:%' AND c.password_encrypted<>'') AS has_tool
      FROM accounts a
      ORDER BY a.account_serial COLLATE NOCASE ASC, a.account COLLATE NOCASE ASC
      LIMIT 5000
    `).all();
    return (result.results || []).map((row) => {
      const credentialStatus = {
        tapnow: Number(row.has_tapnow || 0) === 1,
        jimeng: Number(row.has_jimeng || 0) === 1,
        wechat: Number(row.has_wechat || 0) === 1,
        qq: Number(row.has_qq || 0) === 1,
        legacy: Number(row.has_legacy || 0) === 1
      };
      return {
        accountSerial: String(row.account_serial || ''),
        account: String(row.account || ''),
        realName: String(row.real_name || ''),
        accountType: String(row.account_type || ''),
        ownership: normalizeOwnership(row.ownership, row.account_serial),
        status: normalizeAccountStatus(row.status),
        credentialStatus,
        hasPassword: anyCredential(credentialStatus) || Number(row.has_tool || 0) === 1,
        updatedAt: row.updated_at ? String(row.updated_at) : ''
      };
    });
  } catch (error) {
    console.error('[accounts] 读取账号选项失败:', error);
    return [];
  }
}

/**
 * 帳號類型選項：取自 accounts.account_type 的 distinct 值（trim、去空、排序），
 * 不受分頁影響，供基礎資料庫下拉使用。無 D1 時回傳空陣列（與 listOptions 一致）。
 * @param {any} env
 * @returns {Promise<string[]>}
 */
export async function listAccountTypes(env) {
  if (!hasAccountsDb(env)) return [];
  try {
    await ensureD1Schema(env);
    const result = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT DISTINCT TRIM(account_type) AS account_type
      FROM accounts
      WHERE account_type IS NOT NULL AND TRIM(account_type) <> ''
      ORDER BY TRIM(account_type) COLLATE NOCASE ASC
    `).all();
    return (result.results || [])
      .map((row) => String(row.account_type || '').trim())
      .filter(Boolean);
  } catch (error) {
    console.error('[accounts] 读取账号类型失败:', error);
    return [];
  }
}

/**
 * Batch D 表頭結構化篩選（filters）與 facet distinct 值。
 *
 * filters 形狀：{ field: [value, ...] }，多欄 AND、欄內 OR。
 * - 文字欄 accountSerial/ownership/account/realName/accountType：trim 後精確比對；
 *   空字串值代表該欄為空（NULL 或 trim 後為空）。
 * - updatedAt：值為 YYYY-MM-DD，以 date(updated_at) 比對；空字串代表無有效日期。
 * - 密碼欄 tapnow/jimeng/wechat/qq：值只接受「已設置」/「未設置」，以
 *   account_credentials 是否存在非空密文判斷（與列表 credentialStatus 同語意），
 *   絕不選取、回傳或比對密文本身。
 *
 * 非法策略一致為「報錯」：未知欄位、非陣列/非字串值、非法日期/密碼狀態、
 * 超過值數上限都拋出 code=ACCOUNT_FILTER_INVALID 的 Error，由 handler 回 400，
 * 不靜默忽略（避免前端以為已篩選、實際拿到未篩選資料）。
 * 上限同時受 D1 單一 statement bind 參數上限（100）約束：
 * 每欄最多 50 值、全部欄位合計最多 80 值（另加 q 的 5 個與分頁 2 個 bind 仍 < 100）。
 */
export const ACCOUNT_FILTER_FIELDS = [
  'accountSerial', 'ownership', 'status', 'account', 'realName', 'accountType',
  'tapnow', 'jimeng', 'wechat', 'qq', 'updatedAt'
];
export const ACCOUNT_CREDENTIAL_FILTER_VALUES = ['已設置', '未設置'];
export const ACCOUNT_FILTER_ERROR_CODE = 'ACCOUNT_FILTER_INVALID';
export const ACCOUNT_FILTER_MAX_VALUES_PER_FIELD = 50;
export const ACCOUNT_FILTER_MAX_VALUES_TOTAL = 80;
export const ACCOUNT_FACET_MAX_VALUES = 1000;

const ACCOUNT_TEXT_FILTER_COLUMNS = {
  accountSerial: 'a.account_serial',
  ownership: 'a.ownership',
  status: 'a.status',
  account: 'a.account',
  realName: 'a.real_name',
  accountType: 'a.account_type'
};

function accountFilterError(message) {
  const error = /** @type {Error & { code?: string }} */ (new Error(message));
  error.code = ACCOUNT_FILTER_ERROR_CODE;
  return error;
}

function isValidFilterDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * 驗證並正規化 filters，回傳 Map<field, string[]>（去重、trim）。
 * excludeField（facet 排除自身欄位）的值不驗證也不套用，但欄位名仍須合法。
 */
function normalizeAccountFilters(filters, excludeField = '') {
  const normalized = new Map();
  if (filters === undefined || filters === null) return normalized;
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    throw accountFilterError('filters 必須是物件，形狀為 { 欄位: [值, ...] }');
  }
  let totalValues = 0;
  for (const [field, rawValues] of Object.entries(filters)) {
    if (!ACCOUNT_FILTER_FIELDS.includes(field) && !isToolCredentialType(field)) {
      throw accountFilterError(`不支援的篩選欄位：${field}`);
    }
    if (field === excludeField) continue;
    if (!Array.isArray(rawValues)) {
      throw accountFilterError(`篩選欄位 ${field} 的值必須是陣列`);
    }
    if (rawValues.length > ACCOUNT_FILTER_MAX_VALUES_PER_FIELD) {
      throw accountFilterError(`篩選欄位 ${field} 最多 ${ACCOUNT_FILTER_MAX_VALUES_PER_FIELD} 個值`);
    }
    totalValues += rawValues.length;
    if (totalValues > ACCOUNT_FILTER_MAX_VALUES_TOTAL) {
      throw accountFilterError(`篩選值合計最多 ${ACCOUNT_FILTER_MAX_VALUES_TOTAL} 個`);
    }
    const values = [];
    for (const raw of rawValues) {
      if (typeof raw !== 'string') {
        throw accountFilterError(`篩選欄位 ${field} 的值必須是字串`);
      }
      const value = raw.trim();
      if ((ACCOUNT_CREDENTIAL_TYPES.includes(field) || isToolCredentialType(field)) && !ACCOUNT_CREDENTIAL_FILTER_VALUES.includes(value)) {
        throw accountFilterError(`篩選欄位 ${field} 的值只能是「已設置」或「未設置」`);
      }
      if (field === 'updatedAt' && value !== '' && !isValidFilterDate(value)) {
        throw accountFilterError('篩選欄位 updatedAt 的值必須是 YYYY-MM-DD 日期');
      }
      if (!values.includes(value)) values.push(value);
    }
    if (values.length) normalized.set(field, values);
  }
  return normalized;
}

function credentialExistsSql(negated) {
  return `${negated ? 'NOT ' : ''}EXISTS (SELECT 1 FROM account_credentials c ` +
    `WHERE c.account = a.account AND c.credential_type = ? AND c.password_encrypted <> '')`;
}

/**
 * 組合 q 搜尋與 filters 的 WHERE（別名統一 a），供 listPaged 與 facet 共用，
 * 確保 total / 分頁 / facet 計數的篩選語意一致。
 * @returns {{ whereSql: string, binds: any[] }}
 */
function buildAccountWhere(options = {}, excludeField = '') {
  const conditions = [];
  const binds = [];
  const q = String(options.q || '').trim();
  if (q) {
    conditions.push('(a.account_serial LIKE ? OR a.account LIKE ? OR a.real_name LIKE ? OR a.account_type LIKE ? OR a.ownership LIKE ? OR a.status LIKE ?)');
    binds.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const filters = normalizeAccountFilters(options.filters, excludeField);
  for (const [field, values] of filters) {
    if (ACCOUNT_CREDENTIAL_TYPES.includes(field) || isToolCredentialType(field)) {
      // 同時選「已設置」+「未設置」等於不限制該欄。
      if (values.length === 1) {
        conditions.push(credentialExistsSql(values[0] === '未設置'));
        binds.push(field);
      }
      continue;
    }
    const nonEmpty = values.filter((value) => value !== '');
    const hasEmpty = values.includes('');
    const parts = [];
    if (field === 'updatedAt') {
      if (nonEmpty.length) {
        parts.push(`date(a.updated_at) IN (${nonEmpty.map(() => '?').join(', ')})`);
        binds.push(...nonEmpty);
      }
      if (hasEmpty) parts.push('date(a.updated_at) IS NULL');
    } else {
      const column = ACCOUNT_TEXT_FILTER_COLUMNS[field];
      if (nonEmpty.length) {
        parts.push(`TRIM(${column}) IN (${nonEmpty.map(() => '?').join(', ')})`);
        binds.push(...nonEmpty);
      }
      if (hasEmpty) parts.push(`(${column} IS NULL OR TRIM(${column}) = '')`);
    }
    if (parts.length) conditions.push(parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`);
  }
  return {
    whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    binds
  };
}

/**
 * Facet distinct 值 + 計數，供表頭下拉多選。
 * 支援 q 與其他欄 filters（排除自身欄位），反映當前篩選上下文；
 * 文字欄空值以 '' 呈現，updatedAt 回日期（無日期為 ''，排最後），
 * 密碼欄永遠只回「已設置」/「未設置」兩項（含 0 計數）。
 * @returns {Promise<{field: string, values: {value: string, count: number}[], truncated: boolean}>}
 */
export async function listAccountFacets(env, field, options = {}) {
  const facetField = String(field || '').trim();
  if (!ACCOUNT_FILTER_FIELDS.includes(facetField) && !isToolCredentialType(facetField)) {
    throw accountFilterError(`不支援的篩選欄位：${facetField || '(空)'}`);
  }
  const isCredential = ACCOUNT_CREDENTIAL_TYPES.includes(facetField) || isToolCredentialType(facetField);
  if (!hasAccountsDb(env)) {
    return {
      field: facetField,
      values: isCredential
        ? ACCOUNT_CREDENTIAL_FILTER_VALUES.map((value) => ({ value, count: 0 }))
        : [],
      truncated: false
    };
  }
  await ensureD1Schema(env);
  const { whereSql, binds } = buildAccountWhere(options, facetField);
  let sql;
  if (isCredential) {
    sql = `
      SELECT CASE WHEN ${credentialExistsSql(false)} THEN '已設置' ELSE '未設置' END AS value,
             COUNT(*) AS count
      FROM accounts a
      ${whereSql}
      GROUP BY value
    `;
    binds.unshift(facetField);
  } else if (facetField === 'updatedAt') {
    sql = `
      SELECT COALESCE(date(a.updated_at), '') AS value, COUNT(*) AS count
      FROM accounts a
      ${whereSql}
      GROUP BY value
      ORDER BY (value = '') ASC, value DESC
      LIMIT ${ACCOUNT_FACET_MAX_VALUES + 1}
    `;
  } else {
    const column = ACCOUNT_TEXT_FILTER_COLUMNS[facetField];
    sql = `
      SELECT COALESCE(NULLIF(TRIM(${column}), ''), '') AS value, COUNT(*) AS count
      FROM accounts a
      ${whereSql}
      GROUP BY value
      ORDER BY (value = '') DESC, value COLLATE NOCASE ASC
      LIMIT ${ACCOUNT_FACET_MAX_VALUES + 1}
    `;
  }
  const result = await env.SUBSCRIPTIONS_DB.prepare(sql).bind(...binds).all();
  const rows = (result.results || []).map((row) => ({
    value: String(row.value ?? ''),
    count: Number(row.count || 0)
  }));
  if (isCredential) {
    const byValue = new Map(rows.map((row) => [row.value, row.count]));
    return {
      field: facetField,
      values: ACCOUNT_CREDENTIAL_FILTER_VALUES.map((value) => ({ value, count: byValue.get(value) || 0 })),
      truncated: false
    };
  }
  return {
    field: facetField,
    values: rows.slice(0, ACCOUNT_FACET_MAX_VALUES),
    truncated: rows.length > ACCOUNT_FACET_MAX_VALUES
  };
}

/**
 * v03.06.08 需求3：帳號序號自然排序。
 * 分組：公司NN號(0) → 个人NN號(1) → 其他未分類序號(2，依序號文字) → 配音供应商(3，最後，
 * 因其為多帳號共用序號、非個人編號)。組內依編號數值（公司02號 < 公司10號），
 * 再依序號/帳號文字。desc 為 asc 的完整反序。
 */
export function accountSerialSortGroup(serial) {
  const value = normalizeSerial(serial);
  if (/^公司\d+號$/.test(value)) return 0;
  if (/^个人\d+號$/.test(value)) return 1;
  if (value === '配音供应商') return 3;
  return 2;
}
export function compareAccountSerialNatural(a, b) {
  const sa = normalizeSerial(a); const sb = normalizeSerial(b);
  const ga = accountSerialSortGroup(sa); const gb = accountSerialSortGroup(sb);
  if (ga !== gb) return ga - gb;
  if (ga === 0 || ga === 1) {
    const na = Number(sa.slice(2, -1)); const nb = Number(sb.slice(2, -1));
    if (na !== nb) return na - nb;
  }
  return sa.localeCompare(sb, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}
function naturalSerialOrderSql(dir) {
  const digits = (prefix) =>
    `a.account_serial GLOB '${prefix}*號' AND substr(a.account_serial, 3, length(a.account_serial) - 3) <> '' ` +
    `AND substr(a.account_serial, 3, length(a.account_serial) - 3) NOT GLOB '*[^0-9]*'`;
  const group = `CASE WHEN ${digits('公司')} THEN 0 WHEN ${digits('个人')} THEN 1 ` +
    `WHEN a.account_serial = '配音供应商' THEN 3 ELSE 2 END`;
  const num = `CAST(substr(a.account_serial, 3, length(a.account_serial) - 3) AS INTEGER)`;
  return `${group} ${dir}, ${num} ${dir}, a.account_serial COLLATE NOCASE ${dir}, a.account COLLATE NOCASE ${dir}`;
}

/** 分页查询账号库。options.filters 見上方 Batch D 篩選說明。 */
export async function listPaged(env, options = {}) {
  if (!hasAccountsDb(env)) return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 };
  await ensureD1Schema(env);
  const pageSize = Math.min(100, Math.max(10, Number(options.pageSize) || 20));
  const page = Math.max(1, Number(options.page) || 1);
  const sortMap = {
    accountSerial: 'a.account_serial',
    account: 'a.account',
    realName: 'a.real_name',
    accountType: 'a.account_type',
    ownership: 'a.ownership',
    status: 'a.status',
    tapnow: 'has_tapnow',
    jimeng: 'has_jimeng',
    wechat: 'has_wechat',
    qq: 'has_qq',
    updatedAt: 'a.updated_at'
  };
  // v03.06.08 需求3：預設帳號序號自然升序；工具密碼欄（tool:<id>）可依已設置排序。
  const isToolSort = isToolCredentialType(options.sortKey);
  const sortKey = isToolSort || Object.prototype.hasOwnProperty.call(sortMap, options.sortKey)
    ? options.sortKey : 'accountSerial';
  const rawDir = String(options.sortDir || '').toLowerCase();
  const sortDir = rawDir === 'asc' ? 'ASC' : rawDir === 'desc' ? 'DESC'
    : (sortKey === 'accountSerial' ? 'ASC' : 'DESC');
  const numericSort = ['tapnow', 'jimeng', 'wechat', 'qq'].includes(sortKey);
  const sortBinds = [];
  let sortSql;
  if (sortKey === 'accountSerial') {
    sortSql = naturalSerialOrderSql(sortDir);
  } else if (isToolSort) {
    sortSql = `EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account ` +
      `AND c.credential_type=? AND c.password_encrypted<>'') ${sortDir}, ${naturalSerialOrderSql('ASC')}`;
    sortBinds.push(sortKey);
  } else if (sortKey === 'updatedAt' || numericSort) {
    sortSql = `${sortMap[sortKey]} ${sortDir}, ${naturalSerialOrderSql('ASC')}`;
  } else {
    sortSql = `${sortMap[sortKey]} COLLATE NOCASE ${sortDir}, ${naturalSerialOrderSql('ASC')}`;
  }
  const { whereSql: where, binds } = buildAccountWhere(options);
  const countRow = await env.SUBSCRIPTIONS_DB
    .prepare(`SELECT COUNT(*) AS count FROM accounts a ${where}`)
    .bind(...binds).first();
  const total = Number(countRow?.count || 0);
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const safePage = totalPages > 0 ? Math.min(page, totalPages) : 1;
  const offset = (safePage - 1) * pageSize;
  const sql = `
    SELECT a.account_serial, a.account, a.real_name, a.account_type, a.ownership, a.status, a.source_subscription_id,
           a.created_at, a.updated_at,
      EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='tapnow' AND c.password_encrypted<>'') AS has_tapnow,
      EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='jimeng' AND c.password_encrypted<>'') AS has_jimeng,
      EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='wechat' AND c.password_encrypted<>'') AS has_wechat,
      EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='qq' AND c.password_encrypted<>'') AS has_qq,
      (a.password_encrypted<>'' OR EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='legacy' AND c.password_encrypted<>'')) AS has_legacy
    FROM accounts a
    ${where}
    ORDER BY ${sortSql}
    LIMIT ? OFFSET ?
  `;
  const result = await env.SUBSCRIPTIONS_DB.prepare(sql).bind(...binds, ...sortBinds, pageSize, offset).all();
  const pageRows = result.results || [];
  // 工具密碼分類狀態（只查本頁帳號）；舊 DB/未建表時降級為無分類，不影響列表。
  const toolStatusByAccount = new Map();
  if (pageRows.length) {
    try {
      const accounts = pageRows.map((row) => String(row.account || ''));
      const toolResult = await env.SUBSCRIPTIONS_DB.prepare(
        `SELECT account, credential_type FROM account_credentials
         WHERE credential_type LIKE 'tool:%' AND password_encrypted <> ''
           AND account IN (${accounts.map(() => '?').join(', ')})`
      ).bind(...accounts).all();
      for (const row of toolResult.results || []) {
        const account = String(row.account || '');
        if (!toolStatusByAccount.has(account)) toolStatusByAccount.set(account, {});
        toolStatusByAccount.get(account)[String(row.credential_type || '')] = true;
      }
    } catch (error) {
      console.warn('[accounts] 讀取工具密碼分類狀態跳過:', error?.message || error);
    }
  }
  return {
    passwordCategories: await listCredentialCategories(env),
    items: pageRows.map((row) => {
      const credentialStatus = {
        tapnow: Number(row.has_tapnow || 0) === 1,
        jimeng: Number(row.has_jimeng || 0) === 1,
        wechat: Number(row.has_wechat || 0) === 1,
        qq: Number(row.has_qq || 0) === 1,
        legacy: Number(row.has_legacy || 0) === 1
      };
      Object.assign(credentialStatus, toolStatusByAccount.get(String(row.account || '')) || {});
      return {
        accountSerial: String(row.account_serial || ''),
        account: String(row.account || ''),
        realName: String(row.real_name || ''),
        accountType: String(row.account_type || ''),
        ownership: normalizeOwnership(row.ownership, row.account_serial),
        status: normalizeAccountStatus(row.status),
        credentialStatus,
        hasPassword: anyCredential(credentialStatus),
        hasLegacyPassword: credentialStatus.legacy,
        sourceSubscriptionId: row.source_subscription_id ? String(row.source_subscription_id) : '',
        createdAt: row.created_at ? String(row.created_at) : '',
        updatedAt: row.updated_at ? String(row.updated_at) : ''
      };
    }),
    total,
    page: safePage,
    pageSize,
    totalPages
  };
}

/** 检查账号映射冲突：账号始终唯一；“配音供应商”允许账号序号重复。 */
export async function validatePair(env, serial, account, excludeAccount = '') {
  if (!hasAccountsDb(env)) return { ok: true, reason: 'd1_not_bound' };
  const normalizedSerial = normalizeSerial(serial);
  const normalizedAccount = normalizeAccount(account);
  const excluded = normalizeAccount(excludeAccount);
  if (!normalizedSerial && !normalizedAccount) return { ok: true, reason: 'empty' };
  if (!normalizedSerial || !normalizedAccount) return { ok: false, message: '账号序号和账号必须同时填写' };
  try {
    if (!isDuplicateSerialAllowed(normalizedSerial)) {
      const serialRow = await getBySerial(env, normalizedSerial);
      if (serialRow && serialRow.account !== normalizedAccount && serialRow.account !== excluded) {
        return { ok: false, message: `账号序号 ${normalizedSerial} 已绑定账号 ${serialRow.account}` };
      }
    }
    const accountRow = await getByAccount(env, normalizedAccount);
    if (accountRow && accountRow.account !== excluded && accountRow.accountSerial !== normalizedSerial) {
      return { ok: false, message: `账号 ${normalizedAccount} 已绑定账号序号 ${accountRow.accountSerial}` };
    }
    return { ok: true };
  } catch (error) {
    console.error('[accounts] 校验账号映射失败:', error);
    return { ok: true, reason: 'accounts_table_unavailable' };
  }
}

function mergeCredentials(existingMap, updates) {
  const next = { ...emptyCredentialMap(), ...(existingMap || {}) };
  if (updates && typeof updates === 'object') {
    for (const type of Object.keys(updates)) {
      if (ALL_CREDENTIAL_TYPES.includes(type) || isToolCredentialType(type)) {
        next[type] = String(updates[type] || '');
      }
    }
  }
  return next;
}

function credentialStatements(db, account, credentialsEncrypted, createdAt, updatedAt) {
  const statements = [];
  const types = [...ALL_CREDENTIAL_TYPES,
    ...Object.keys(credentialsEncrypted || {}).filter((type) => isToolCredentialType(type))];
  for (const type of types) {
    const encrypted = String(credentialsEncrypted?.[type] || '');
    if (encrypted) {
      statements.push(db.prepare(`
        INSERT INTO account_credentials (account, credential_type, password_encrypted, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account, credential_type) DO UPDATE SET
          password_encrypted=excluded.password_encrypted,
          updated_at=excluded.updated_at
      `).bind(account, type, encrypted, createdAt, updatedAt));
    } else {
      statements.push(db.prepare('DELETE FROM account_credentials WHERE account=? AND credential_type=?').bind(account, type));
    }
  }
  return statements;
}

/** 新增/同步账号。账号(account)是唯一实体标识。 */
export async function upsert(env, data, options = {}) {
  if (!hasAccountsDb(env)) return { success: true, skipped: true, reason: 'd1_not_bound' };
  await ensureD1Schema(env);
  const accountSerial = normalizeSerial(data.accountSerial);
  const account = normalizeAccount(data.account);
  if (!accountSerial && !account) return { success: true, skipped: true, reason: 'empty' };
  if (!accountSerial || !account) return { success: false, message: '账号序号和账号必须同时填写' };
  const check = await validatePair(env, accountSerial, account, account);
  if (!check.ok) return { success: false, message: check.message };

  const existingByAccount = await getByAccount(env, account);
  const existingBySerial = isDuplicateSerialAllowed(accountSerial) ? null : await getBySerial(env, accountSerial);
  const existing = existingByAccount || existingBySerial;
  if (existingBySerial && existingBySerial.account !== account) {
    return { success: false, message: `账号序号 ${accountSerial} 已绑定账号 ${existingBySerial.account}` };
  }

  const now = new Date().toISOString();
  const createdAt = existing?.createdAt || now;
  const realName = data.realName !== undefined ? normalizeText(data.realName) : (existing?.realName || '');
  const accountType = data.accountType !== undefined ? normalizeText(data.accountType) : (existing?.accountType || '');
  // ownership：明確提供（含空字串=未分類，但空值依序號前綴推斷）優先；
  // 未提供時保留既有值，新建則依序號前綴推斷（訂閱同步/舊備份相容）。
  const ownership = data.ownership !== undefined
    ? normalizeOwnership(data.ownership, accountSerial)
    : (existing?.ownership || inferOwnership(accountSerial));
  // 狀態：明確提供優先；未提供保留既有，新建預設生效（訂閱同步不覆蓋停用狀態）。
  const accountStatus = data.status !== undefined
    ? normalizeAccountStatus(data.status, existing?.status || '生效')
    : (existing?.status || '生效');
  const sourceSubscriptionId = String(data.sourceSubscriptionId || existing?.sourceSubscriptionId || '');
  const credentialUpdates = { ...(data.credentialsEncrypted || {}) };
  if (data.legacyPasswordEncrypted !== undefined) credentialUpdates.legacy = String(data.legacyPasswordEncrypted || '');
  if (data.passwordEncrypted !== undefined) credentialUpdates.legacy = String(data.passwordEncrypted || '');
  const credentialsEncrypted = mergeCredentials(existing?.credentialsEncrypted, credentialUpdates);
  const status = credentialStatusFromMap(credentialsEncrypted);
  const db = env.SUBSCRIPTIONS_DB;

  try {
    await db.prepare(`
      INSERT INTO accounts (
        account, account_serial, password_encrypted, source_subscription_id, created_at, updated_at, real_name, account_type, ownership, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account) DO UPDATE SET
        account_serial=excluded.account_serial,
        password_encrypted=excluded.password_encrypted,
        source_subscription_id=excluded.source_subscription_id,
        updated_at=excluded.updated_at,
        real_name=excluded.real_name,
        account_type=excluded.account_type,
        ownership=excluded.ownership,
        status=excluded.status
    `).bind(account, accountSerial, credentialsEncrypted.legacy || '', sourceSubscriptionId || null, createdAt, now, realName, accountType, ownership, accountStatus).run();
    await bumpSerialCounter(env, ownership, accountSerial);

    await db.batch([
      ...credentialStatements(db, account, credentialsEncrypted, createdAt, now),
      buildHistoryStatement(db, options.action || (existing ? 'sync' : 'create'), {
        accountSerial, account, realName, accountType, ownership, status: accountStatus, credentialsEncrypted, credentialStatus: status
      }, options.metadata || {})
    ]);

    return {
      success: true,
      account: { accountSerial, account, realName, accountType, ownership, status: accountStatus, credentialStatus: status, hasPassword: anyCredential(status), createdAt, updatedAt: now }
    };
  } catch (error) {
    console.error('[accounts] 保存账号失败:', error);
    return { success: false, message: '保存账号失败: ' + (error?.message || String(error)) };
  }
}

/** 从订阅同步账号库；旧订阅单一密码只进入 legacy 槽位。 */
export async function syncFromSubscription(env, subscription, options = {}) {
  if (!subscription) return { success: true, skipped: true, reason: 'empty_subscription' };
  // Batch I：訂閱新增/編輯不再自動新建帳號庫記錄（Admin 只讀，唯一例外是表單勾選
  // 「同時新增到帳號庫」）；既有帳號的序號對應仍同步。初始種子匯入不帶此選項，照常新建。
  if (options.onlyIfExists) {
    const account = normalizeAccount(subscription.account);
    const serial = normalizeSerial(subscription.accountSerial);
    if (!account || !serial) return { success: true, skipped: true, reason: 'incomplete_pair' };
    const existing = await getByAccount(env, account)
      || (isDuplicateSerialAllowed(serial) ? null : await getBySerial(env, serial));
    if (!existing) return { success: true, skipped: true, reason: 'account_not_exists' };
  }
  const payload = {
    accountSerial: subscription.accountSerial || '',
    account: subscription.account || '',
    sourceSubscriptionId: subscription.id || ''
  };
  if (options.syncPassword !== false && subscription.passwordEncrypted) {
    payload.legacyPasswordEncrypted = subscription.passwordEncrypted;
  }
  return upsert(env, payload, {
    action: options.action || 'subscription_sync',
    metadata: { source: 'subscription', ...(options.metadata || {}) }
  });
}

/** 修改账号资料，并把账号/序号同步到该账号关联订阅。 */
export async function updateAndPropagate(env, originalAccount, data) {
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const originalKey = normalizeAccount(originalAccount);
  let current = await getByAccount(env, originalKey);
  if (!current) current = await getBySerial(env, originalKey); // 兼容旧调用
  if (!current) return { success: false, message: '账号记录不存在' };

  const oldSerial = current.accountSerial;
  const oldAccount = current.account;
  const newSerial = normalizeSerial(data.accountSerial);
  const newAccount = normalizeAccount(data.account);
  if (!newSerial || !newAccount) return { success: false, message: '账号序号和账号不能为空' };
  const check = await validatePair(env, newSerial, newAccount, oldAccount);
  if (!check.ok) return { success: false, message: check.message };

  const otherAccountRow = await getByAccount(env, newAccount);
  if (otherAccountRow && otherAccountRow.account !== oldAccount) {
    return { success: false, message: `账号 ${newAccount} 已存在` };
  }
  if (!isDuplicateSerialAllowed(newSerial)) {
    const serialRow = await getBySerial(env, newSerial);
    if (serialRow && serialRow.account !== oldAccount) {
      return { success: false, message: `账号序号 ${newSerial} 已存在` };
    }
  }

  const realName = data.realName !== undefined ? normalizeText(data.realName) : current.realName;
  const accountType = data.accountType !== undefined ? normalizeText(data.accountType) : current.accountType;
  // 改公/私不自動重編序號；未提供時保留既有值。
  const ownership = data.ownership !== undefined
    ? normalizeOwnership(data.ownership, newSerial)
    : (current.ownership || inferOwnership(newSerial));
  const accountStatus = data.status !== undefined
    ? normalizeAccountStatus(data.status, current.status || '生效')
    : (current.status || '生效');
  const credentialUpdates = { ...(data.credentialsEncrypted || {}) };
  if (data.legacyPasswordEncrypted !== undefined) credentialUpdates.legacy = String(data.legacyPasswordEncrypted || '');
  if (data.passwordEncrypted !== undefined) credentialUpdates.legacy = String(data.passwordEncrypted || '');
  const credentialsEncrypted = mergeCredentials(current.credentialsEncrypted, credentialUpdates);
  const status = credentialStatusFromMap(credentialsEncrypted);
  const now = new Date().toISOString();
  const db = env.SUBSCRIPTIONS_DB;

  try {
    await db.prepare(`UPDATE accounts
      SET account_serial=?, account=?, password_encrypted=?, real_name=?, account_type=?, ownership=?, status=?, updated_at=?
      WHERE account=?`)
      .bind(newSerial, newAccount, credentialsEncrypted.legacy || '', realName, accountType, ownership, accountStatus, now, oldAccount).run();
    await bumpSerialCounter(env, ownership, newSerial);

    // 新结构使用 account 作为账号记录/凭据的唯一标识。D1 外键开启时会 ON UPDATE CASCADE；
    // 这里再做一次兼容性更新，覆盖旧环境或外键未开启的情况。
    if (newAccount !== oldAccount) {
      try {
        await db.prepare('UPDATE account_credentials SET account=? WHERE account=?')
          .bind(newAccount, oldAccount).run();
      } catch (credentialKeyError) {
        console.warn('[accounts] 凭据账号键兼容更新跳过:', credentialKeyError?.message || credentialKeyError);
      }
    }

    await db.batch([
      ...credentialStatements(db, newAccount, credentialsEncrypted, current.createdAt || now, now),
      buildHistoryStatement(db, 'update', {
        accountSerial: newSerial, account: newAccount, realName, accountType, ownership, status: accountStatus, credentialsEncrypted, credentialStatus: status
      }, { previousSerial: oldSerial, previousAccount: oldAccount })
    ]);

    const subscriptions = await subRepo.listAll(env);
    const affected = subscriptions.filter((sub) => {
      const serial = normalizeSerial(sub.accountSerial);
      const account = normalizeAccount(sub.account);
      if (account === oldAccount) return true;
      if (!isDuplicateSerialAllowed(oldSerial) && serial === oldSerial) return true;
      return serial === '' && account === oldAccount;
    });

    let syncedSubscriptions = 0;
    let syncFailures = 0;
    for (const sub of affected) {
      const { passwordEncrypted: _legacyPasswordEncrypted, password: _legacyPassword, ...subscriptionWithoutPassword } = sub;
      const updated = { ...subscriptionWithoutPassword, accountSerial: newSerial, account: newAccount, updatedAt: new Date().toISOString() };
      try {
        await subRepo.save(env, updated);
        await recordSubscriptionChange(env, 'account_database_sync', updated, {
          source: 'accounts_database', previousSerial: oldSerial, accountSerial: newSerial, previousAccount: oldAccount, account: newAccount
        });
        syncedSubscriptions += 1;
      } catch (syncError) {
        syncFailures += 1;
        console.error('[accounts] 同步关联订阅失败:', sub.id, syncError);
      }
    }

    return {
      success: true,
      account: { accountSerial: newSerial, account: newAccount, realName, accountType, ownership, status: accountStatus, credentialStatus: status, hasPassword: anyCredential(status), updatedAt: now },
      affectedSubscriptions: syncedSubscriptions,
      syncFailures
    };
  } catch (error) {
    console.error('[accounts] 更新并同步账号失败:', error);
    return { success: false, message: '更新账号失败: ' + (error?.message || String(error)) };
  }
}

export async function countLinkedSubscriptions(env, accountOrSerial) {
  const key = normalizeText(accountOrSerial);
  if (!key) return 0;
  const existing = await getByAccount(env, key) || await getBySerial(env, key);
  if (!existing) return 0;

  let d1Count = 0;
  if (hasAccountsDb(env)) {
    try {
      const row = await env.SUBSCRIPTIONS_DB.prepare(
        'SELECT COUNT(*) AS count FROM subscriptions_current WHERE account=? AND account_serial=?'
      ).bind(existing.account, existing.accountSerial).first();
      d1Count = Number(row?.count || 0);
    } catch { d1Count = 0; }
  }
  const subs = await subRepo.listAll(env);
  const kvCount = subs.filter((sub) =>
    normalizeAccount(sub.account) === existing.account &&
    normalizeSerial(sub.accountSerial) === existing.accountSerial
  ).length;
  return Math.max(d1Count, kvCount);
}

export async function deleteAccount(env, accountOrSerial) {
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  const key = normalizeText(accountOrSerial);
  const existing = await getByAccount(env, key) || await getBySerial(env, key);
  if (!existing) return { success: false, message: '账号记录不存在' };
  const linked = await countLinkedSubscriptions(env, existing.account);
  if (linked > 0) return { success: false, message: `该账号仍被 ${linked} 条订阅引用，请先调整关联订阅`, linkedSubscriptions: linked };
  try {
    const db = env.SUBSCRIPTIONS_DB;
    await db.batch([
      db.prepare('DELETE FROM account_credentials WHERE account=?').bind(existing.account),
      db.prepare('DELETE FROM accounts WHERE account=?').bind(existing.account),
      buildHistoryStatement(db, 'delete', existing)
    ]);
    return { success: true };
  } catch (error) {
    console.error('[accounts] 删除账号失败:', error);
    return { success: false, message: '删除账号失败' };
  }
}

/**
 * 批量删除账号。一次请求内完整处理全部选中项，避免前端逐条 DELETE 在网络波动、
 * 浏览器并发或 Worker 请求限制下出现“删到一半停止”。
 *
 * 仍保留安全规则：被订阅引用的账号不会删除，并逐条返回失败原因。
 * @param {any} env
 * @param {string[]} accountKeys
 */
export async function bulkDeleteAccounts(env, accountKeys) {
  if (!hasAccountsDb(env)) return { success: false, deleted: 0, failed: 0, results: [], message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const keys = [...new Set((Array.isArray(accountKeys) ? accountKeys : []).map(normalizeAccount).filter(Boolean))];
  if (!keys.length) return { success: false, deleted: 0, failed: 0, results: [], message: '没有可删除的账号' };
  if (keys.length > 500) return { success: false, deleted: 0, failed: keys.length, results: [], message: '单次批量删除最多 500 条，请分批处理' };

  const db = env.SUBSCRIPTIONS_DB;
  const accountMap = new Map();
  const d1LinkedMap = new Map();
  const chunkSize = 80;

  // 一次性读取账号资料与 D1 订阅引用计数，避免逐条重复查询。
  for (let offset = 0; offset < keys.length; offset += chunkSize) {
    const chunk = keys.slice(offset, offset + chunkSize);
    const placeholders = chunk.map(() => '?').join(',');
    const accountRows = await db.prepare(`
      SELECT a.account_serial, a.account, a.real_name, a.account_type, a.ownership, a.status, a.password_encrypted,
             a.source_subscription_id, a.created_at, a.updated_at,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='tapnow' AND c.password_encrypted<>'') AS has_tapnow,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='jimeng' AND c.password_encrypted<>'') AS has_jimeng,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='wechat' AND c.password_encrypted<>'') AS has_wechat,
        EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='qq' AND c.password_encrypted<>'') AS has_qq,
        (a.password_encrypted<>'' OR EXISTS(SELECT 1 FROM account_credentials c WHERE c.account=a.account AND c.credential_type='legacy' AND c.password_encrypted<>'')) AS has_legacy
      FROM accounts a WHERE a.account IN (${placeholders})
    `).bind(...chunk).all();
    for (const row of accountRows.results || []) {
      const credentialStatus = {
        tapnow: Number(row.has_tapnow || 0) === 1,
        jimeng: Number(row.has_jimeng || 0) === 1,
        wechat: Number(row.has_wechat || 0) === 1,
        qq: Number(row.has_qq || 0) === 1,
        legacy: Number(row.has_legacy || 0) === 1
      };
      accountMap.set(String(row.account || ''), {
        accountSerial: String(row.account_serial || ''),
        account: String(row.account || ''),
        realName: String(row.real_name || ''),
        accountType: String(row.account_type || ''),
        ownership: normalizeOwnership(row.ownership, row.account_serial),
        status: normalizeAccountStatus(row.status),
        passwordEncrypted: String(row.password_encrypted || ''),
        sourceSubscriptionId: row.source_subscription_id ? String(row.source_subscription_id) : '',
        createdAt: row.created_at ? String(row.created_at) : '',
        updatedAt: row.updated_at ? String(row.updated_at) : '',
        credentialStatus,
        hasPassword: anyCredential(credentialStatus),
        hasLegacyPassword: credentialStatus.legacy
      });
    }

    const linkedRows = await db.prepare(`
      SELECT account, COUNT(*) AS count
      FROM subscriptions_current
      WHERE account IN (${placeholders})
      GROUP BY account
    `).bind(...chunk).all();
    for (const row of linkedRows.results || []) d1LinkedMap.set(String(row.account || ''), Number(row.count || 0));
  }

  // KV 订阅只读取一次；旧部署仍以 KV 为来源时也能正确保护被引用账号。
  let subscriptions = [];
  try { subscriptions = await subRepo.listAll(env); } catch (error) { console.warn('[accounts] 批量删除读取 KV 订阅失败:', error); }
  const kvLinkedMap = new Map();
  for (const sub of subscriptions) {
    const account = normalizeAccount(sub?.account);
    const serial = normalizeSerial(sub?.accountSerial);
    if (!account || !serial) continue;
    const pair = `${account}\u0000${serial}`;
    kvLinkedMap.set(pair, (kvLinkedMap.get(pair) || 0) + 1);
  }

  const results = [];
  const deletable = [];
  for (const key of keys) {
    const existing = accountMap.get(key);
    if (!existing) {
      results.push({ account: key, success: false, message: '账号记录不存在' });
      continue;
    }
    const kvLinked = kvLinkedMap.get(`${existing.account}\u0000${existing.accountSerial}`) || 0;
    const linked = Math.max(d1LinkedMap.get(existing.account) || 0, kvLinked);
    if (linked > 0) {
      results.push({ account: existing.account, accountSerial: existing.accountSerial, success: false, linkedSubscriptions: linked, message: `该账号仍被 ${linked} 条订阅引用，请先调整关联订阅` });
      continue;
    }
    deletable.push(existing);
  }

  // 正常情况下按批次提交；若某批失败，则回退到逐条处理，确保不会因为其中一条异常而“中途停止”。
  const deleteChunkSize = 30;
  for (let offset = 0; offset < deletable.length; offset += deleteChunkSize) {
    const chunk = deletable.slice(offset, offset + deleteChunkSize);
    const statements = [];
    for (const existing of chunk) {
      statements.push(
        db.prepare('DELETE FROM account_credentials WHERE account=?').bind(existing.account),
        db.prepare('DELETE FROM accounts WHERE account=?').bind(existing.account),
        buildHistoryStatement(db, 'delete', existing, { source: 'bulk_delete' })
      );
    }
    try {
      await db.batch(statements);
      for (const existing of chunk) results.push({ account: existing.account, accountSerial: existing.accountSerial, success: true });
    } catch (batchError) {
      console.error('[accounts] 批量删除分批提交失败，回退逐条处理:', batchError);
      for (const existing of chunk) {
        try {
          await db.batch([
            db.prepare('DELETE FROM account_credentials WHERE account=?').bind(existing.account),
            db.prepare('DELETE FROM accounts WHERE account=?').bind(existing.account),
            buildHistoryStatement(db, 'delete', existing, { source: 'bulk_delete_fallback' })
          ]);
          results.push({ account: existing.account, accountSerial: existing.accountSerial, success: true });
        } catch (error) {
          results.push({ account: existing.account, accountSerial: existing.accountSerial, success: false, message: '删除账号失败: ' + (error?.message || String(error)) });
        }
      }
    }
  }

  // 返回顺序按用户传入的账号排列，方便前端准确移除已成功项。
  const byAccount = new Map(results.map((item) => [String(item.account || ''), item]));
  const ordered = keys.map((key) => byAccount.get(key) || { account: key, success: false, message: '删除结果未知' });
  const deleted = ordered.filter((item) => item.success).length;
  const failed = ordered.length - deleted;
  return { success: failed === 0, partial: deleted > 0 && failed > 0, deleted, failed, total: ordered.length, results: ordered };
}

/** 首次部署从旧订阅抽取账号；“配音供应商”可重复序号，账号仍唯一。 */
export async function ensureAccountsSeed(env, knownSubscriptions) {
  if (!hasAccountsDb(env)) return { seeded: false, reason: 'd1_not_bound' };
  try { await ensureD1Schema(env); } catch { return { seeded: false, reason: 'schema_init_failed' }; }
  if (accountsSeedReady) return { seeded: false, reason: 'cached' };
  const db = env.SUBSCRIPTIONS_DB;
  try {
    const marker = await db.prepare("SELECT value FROM schema_meta WHERE key='accounts_seed_v1'").first();
    if (marker) { accountsSeedReady = true; return { seeded: false, reason: 'already_seeded' }; }
    const subscriptions = Array.isArray(knownSubscriptions) ? knownSubscriptions : await subRepo.listAll(env);
    const rows = subscriptions.filter((sub) => normalizeSerial(sub?.accountSerial) && normalizeAccount(sub?.account)).slice().sort((a, b) => {
      const aTime = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const bTime = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return bTime - aTime;
    });
    let imported = 0; let skipped = 0;
    const seenSerials = new Set(); const seenAccounts = new Set();
    for (const sub of rows) {
      const serial = normalizeSerial(sub.accountSerial); const account = normalizeAccount(sub.account);
      if ((!isDuplicateSerialAllowed(serial) && seenSerials.has(serial)) || seenAccounts.has(account)) { skipped += 1; continue; }
      const result = await syncFromSubscription(env, sub, { action: 'initial_import', metadata: { seed: 'accounts_seed_v1' }, syncPassword: true });
      if (result.success && !result.skipped) {
        imported += 1;
        if (!isDuplicateSerialAllowed(serial)) seenSerials.add(serial);
        seenAccounts.add(account);
      } else skipped += 1;
    }
    await db.prepare(`INSERT INTO schema_meta (key,value,updated_at) VALUES ('accounts_seed_v1',?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .bind(JSON.stringify({ imported, skipped }), new Date().toISOString()).run();
    accountsSeedReady = true;
    return { seeded: true, imported, skipped };
  } catch (error) {
    console.error('[accounts] 初始化账号数据库失败:', error);
    return { seeded: false, reason: 'seed_failed' };
  }
}

/** 备份用：导出全部账号（含各工具密文，调用方决定是否解密）。 */
export async function listAllRaw(env) {
  if (!hasAccountsDb(env)) return [];
  try {
    await ensureD1Schema(env);
    const accountsResult = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT account_serial, account, real_name, account_type, ownership, status, password_encrypted,
             source_subscription_id, created_at, updated_at
      FROM accounts ORDER BY account_serial COLLATE NOCASE ASC, account COLLATE NOCASE ASC
    `).all();
    const credsResult = await env.SUBSCRIPTIONS_DB.prepare(`
      SELECT account, credential_type, password_encrypted FROM account_credentials
    `).all();
    const credMap = new Map();
    for (const row of credsResult.results || []) {
      const account = String(row.account || '');
      if (!credMap.has(account)) credMap.set(account, emptyCredentialMap());
      const type = String(row.credential_type || '');
      if (ALL_CREDENTIAL_TYPES.includes(type) || isToolCredentialType(type)) credMap.get(account)[type] = String(row.password_encrypted || '');
    }
    return (accountsResult.results || []).map((row) => {
      const base = mapBaseRow(row);
      if (!base) return null;
      const credentialsEncrypted = { ...emptyCredentialMap(), ...(credMap.get(base.account) || {}) };
      if (!credentialsEncrypted.legacy && base.legacyPasswordEncrypted) credentialsEncrypted.legacy = base.legacyPasswordEncrypted;
      const credentialStatus = credentialStatusFromMap(credentialsEncrypted);
      return { ...base, credentialsEncrypted, credentialStatus, hasPassword: anyCredential(credentialStatus), hasLegacyPassword: credentialStatus.legacy };
    }).filter(Boolean);
  } catch (error) {
    console.error('[accounts] 导出账号库失败:', error);
    return [];
  }
}

/** 恢复账号库。credentialsEncrypted 必须已经用目标环境密钥加密。 */
export async function restoreAccounts(env, accounts, options = {}) {
  if (!hasAccountsDb(env)) return { success: false, imported: 0, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const db = env.SUBSCRIPTIONS_DB;
  try {
    if (options.replace) {
      await db.batch([db.prepare('DELETE FROM account_credentials'), db.prepare('DELETE FROM accounts')]);
    }
    // v03.06.08：備份帶工具密碼分類時先還原註冊表（保留 id，密文列 tool:<id> 直接對應）；
    // 舊備份無此欄位則不動既有分類。
    if (Array.isArray(options.passwordCategories)) {
      await restoreCredentialCategories(env, options.passwordCategories, { replace: !!options.replace });
    }
    let imported = 0;
    for (const item of Array.isArray(accounts) ? accounts : []) {
      const serial = normalizeSerial(item?.accountSerial); const account = normalizeAccount(item?.account);
      if (!serial || !account) continue;
      const credentialsEncrypted = item?.credentialsEncrypted && typeof item.credentialsEncrypted === 'object'
        ? item.credentialsEncrypted : {};
      const result = await upsert(env, {
        accountSerial: serial,
        account,
        realName: item.realName || '',
        accountType: item.accountType || '',
        ...(item.ownership !== undefined ? { ownership: item.ownership } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        credentialsEncrypted,
        legacyPasswordEncrypted: item.legacyPasswordEncrypted ?? item.passwordEncrypted ?? '',
        sourceSubscriptionId: String(item.sourceSubscriptionId || '')
      }, { action: 'restore' });
      if (result.success) imported += 1;
    }
    return { success: true, imported };
  } catch (error) {
    return { success: false, imported: 0, message: error?.message || String(error) };
  }
}

/* ── v03.06.08 需求1：工具密碼分類管理 ─────────────────────────────
 * 分類只是註冊表（id/name/sort_order）；密碼值在 account_credentials
 * 以 credential_type='tool:<id>' 保存。改名/排序不動密文；刪除時若仍有
 * 非空密碼預設阻止（回 CATEGORY_IN_USE + passwordCount），呼叫端二次
 * 確認後帶 force 才連同密碼值一併刪除，絕不靜默丟密碼。
 * 所有讀取對舊 DB（未建表）降級為空清單，舊 Worker 完全不引用此表。
 */

function normalizeCategoryName(value) { return String(value || '').trim().replace(/\s+/g, ' '); }

export function validateCredentialCategoryName(value) {
  const name = normalizeCategoryName(value);
  if (!name) return { ok: false, message: '工具密碼分類名稱不能為空' };
  if (name.length > 40) return { ok: false, message: '工具密碼分類名稱最多 40 個字' };
  if (RESERVED_CREDENTIAL_CATEGORY_NAMES.includes(name.toLowerCase())) {
    return { ok: false, message: `「${name}」是既有固定密碼欄名稱，請換一個分類名稱` };
  }
  return { ok: true, name };
}

function mapCategoryRow(row) {
  return {
    id: String(row.id || ''),
    name: String(row.name || ''),
    sortOrder: Number(row.sort_order || 0),
    createdAt: row.created_at ? String(row.created_at) : '',
    updatedAt: row.updated_at ? String(row.updated_at) : ''
  };
}

/** 分類清單（依 sort_order、名稱）；舊 DB 未建表時回空陣列。 */
export async function listCredentialCategories(env) {
  if (!hasAccountsDb(env)) return [];
  try {
    await ensureD1Schema(env);
    const result = await env.SUBSCRIPTIONS_DB.prepare(
      `SELECT id, name, sort_order, created_at, updated_at
       FROM account_credential_categories
       ORDER BY sort_order ASC, name COLLATE NOCASE ASC`
    ).all();
    return (result.results || []).map(mapCategoryRow).filter((c) => c.id && c.name);
  } catch (error) {
    console.warn('[accounts] 讀取工具密碼分類跳過:', error?.message || error);
    return [];
  }
}

async function findCategoryByName(env, name) {
  const categories = await listCredentialCategories(env);
  const key = normalizeCategoryName(name).toLowerCase();
  return categories.find((c) => c.name.toLowerCase() === key) || null;
}

export async function createCredentialCategory(env, rawName) {
  const check = validateCredentialCategoryName(rawName);
  if (!check.ok) return { success: false, message: check.message };
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  if (await findCategoryByName(env, check.name)) {
    return { success: false, message: `工具密碼分類「${check.name}」已存在` };
  }
  const categories = await listCredentialCategories(env);
  const now = new Date().toISOString();
  const id = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `cat-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  const sortOrder = categories.reduce((max, c) => Math.max(max, c.sortOrder), -1) + 1;
  try {
    await env.SUBSCRIPTIONS_DB.prepare(
      `INSERT INTO account_credential_categories (id, name, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(id, check.name, sortOrder, now, now).run();
  } catch (error) {
    return { success: false, message: '新增工具密碼分類失敗: ' + (error?.message || String(error)) };
  }
  return { success: true, category: { id, name: check.name, sortOrder, createdAt: now, updatedAt: now } };
}

/** 導入/還原用：依名稱取既有分類，不存在則新增（保留字名稱直接回失敗）。 */
export async function ensureCredentialCategoryByName(env, rawName) {
  const existing = await findCategoryByName(env, rawName);
  if (existing) return { success: true, category: existing, created: false };
  const created = await createCredentialCategory(env, rawName);
  return created.success ? { ...created, created: true } : created;
}

export async function renameCredentialCategory(env, id, rawName) {
  const check = validateCredentialCategoryName(rawName);
  if (!check.ok) return { success: false, message: check.message };
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const categories = await listCredentialCategories(env);
  const current = categories.find((c) => c.id === String(id || ''));
  if (!current) return { success: false, message: '工具密碼分類不存在' };
  const clash = categories.find((c) => c.id !== current.id && c.name.toLowerCase() === check.name.toLowerCase());
  if (clash) return { success: false, message: `工具密碼分類「${check.name}」已存在` };
  const now = new Date().toISOString();
  await env.SUBSCRIPTIONS_DB.prepare(
    'UPDATE account_credential_categories SET name=?, updated_at=? WHERE id=?'
  ).bind(check.name, now, current.id).run();
  return { success: true, category: { ...current, name: check.name, updatedAt: now } };
}

export async function countCredentialCategoryPasswords(env, id) {
  if (!hasAccountsDb(env)) return 0;
  try {
    const row = await env.SUBSCRIPTIONS_DB.prepare(
      `SELECT COUNT(*) AS count FROM account_credentials
       WHERE credential_type = ? AND password_encrypted <> ''`
    ).bind(toolCredentialType(id)).first();
    return Number(row?.count || 0);
  } catch { return 0; }
}

export async function deleteCredentialCategory(env, id, options = {}) {
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const categories = await listCredentialCategories(env);
  const current = categories.find((c) => c.id === String(id || ''));
  if (!current) return { success: false, message: '工具密碼分類不存在' };
  const passwordCount = await countCredentialCategoryPasswords(env, current.id);
  if (passwordCount > 0 && options.force !== true) {
    return {
      success: false,
      code: 'CATEGORY_IN_USE',
      passwordCount,
      message: `分類「${current.name}」仍有 ${passwordCount} 個帳號保存了密碼，刪除會一併刪除這些密碼。請再次確認。`
    };
  }
  const db = env.SUBSCRIPTIONS_DB;
  await db.batch([
    db.prepare('DELETE FROM account_credentials WHERE credential_type=?').bind(toolCredentialType(current.id)),
    db.prepare('DELETE FROM account_credential_categories WHERE id=?').bind(current.id)
  ]);
  return { success: true, deletedPasswords: passwordCount, category: current };
}

/** 依 ids 順序重排（未列出的分類保留在後面、維持原相對順序）。 */
export async function reorderCredentialCategories(env, ids) {
  if (!hasAccountsDb(env)) return { success: false, message: 'D1 数据库未绑定' };
  await ensureD1Schema(env);
  const categories = await listCredentialCategories(env);
  const byId = new Map(categories.map((c) => [c.id, c]));
  const ordered = [];
  for (const rawId of Array.isArray(ids) ? ids : []) {
    const category = byId.get(String(rawId || ''));
    if (category && !ordered.includes(category)) ordered.push(category);
  }
  for (const category of categories) if (!ordered.includes(category)) ordered.push(category);
  const now = new Date().toISOString();
  const db = env.SUBSCRIPTIONS_DB;
  await db.batch(ordered.map((category, index) => db.prepare(
    'UPDATE account_credential_categories SET sort_order=?, updated_at=? WHERE id=?'
  ).bind(index, now, category.id)));
  return { success: true, categories: ordered.map((c, i) => ({ ...c, sortOrder: i })) };
}

/**
 * 備份還原用：把分類清單寫回註冊表，盡量保留原 id（密碼值以 tool:<id> 對應，
 * 保留 id 即無需改寫密文列）。replace=true 時先清空註冊表（快照還原語意）；
 * 名稱與既有不同 id 衝突時跳過該項並回報 skipped，不覆蓋既有分類。
 */
export async function restoreCredentialCategories(env, categories, options = {}) {
  if (!hasAccountsDb(env)) return { success: false, restored: 0, skipped: [] };
  await ensureD1Schema(env);
  const db = env.SUBSCRIPTIONS_DB;
  const list = (Array.isArray(categories) ? categories : [])
    .map((c) => ({
      id: String(c?.id || '').trim(),
      name: normalizeCategoryName(c?.name),
      sortOrder: Number(c?.sortOrder ?? c?.sort_order ?? 0) || 0,
      createdAt: String(c?.createdAt || c?.created_at || ''),
      updatedAt: String(c?.updatedAt || c?.updated_at || '')
    }))
    .filter((c) => c.id && c.name && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(c.id));
  try {
    if (options.replace) await db.prepare('DELETE FROM account_credential_categories').run();
    const existing = options.replace ? [] : await listCredentialCategories(env);
    const existingById = new Map(existing.map((c) => [c.id, c]));
    const existingNames = new Map(existing.map((c) => [c.name.toLowerCase(), c]));
    const now = new Date().toISOString();
    let restored = 0;
    const skipped = [];
    for (const category of list) {
      const nameClash = existingNames.get(category.name.toLowerCase());
      if (nameClash && nameClash.id !== category.id) { skipped.push(category.name); continue; }
      await db.prepare(
        `INSERT INTO account_credential_categories (id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, sort_order=excluded.sort_order, updated_at=excluded.updated_at`
      ).bind(
        category.id, category.name, category.sortOrder,
        category.createdAt || existingById.get(category.id)?.createdAt || now,
        category.updatedAt || now
      ).run();
      restored += 1;
    }
    return { success: true, restored, skipped };
  } catch (error) {
    console.warn('[accounts] 還原工具密碼分類跳過:', error?.message || error);
    return { success: false, restored: 0, skipped: [], message: error?.message || String(error) };
  }
}
