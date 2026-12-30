// @ts-check
/**
 * 訂閱帳本 API（唯讀）— Batch E 後端。
 *
 * GET /api/subscription-ledger?q=&type=&name=&account=&from=&to=&sort=&page=&pageSize=
 *   → { success, items, total, page, pageSize, totalPages, totals }
 * GET /api/subscription-ledger/export（或 ?format=csv）→ CSV 下載（同篩選）
 * v03.06.09 需求8：PUT /api/subscription-ledger/:id、DELETE 同路徑
 * 僅 SuperAdmin（未解鎖 403）可編輯/刪除錯誤記錄；Admin 只讀。
 * 其餘非 GET → 405。
 *
 * 本 handler 在 JWT 門禁之後分發（見 router.js），不另做鑑權。
 */
import {
  listLedger,
  exportLedger,
  isValidLedgerDate,
  LEDGER_SORTS,
  updateLedgerEntry,
  deleteLedgerEntry
} from '../../data/subscription-ledger.repo.js';
import { isSuperAdminUnlocked } from '../../core/superadmin.js';
import { getConfig } from '../../data/config.js';

/** @param {any} data @param {number} [status] */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

const CSV_HEADERS = [
  '日期', '訂閱名稱', '類型', '分類', '會員級別', '帳號', '帳號序號',
  '使用人', '金額', '貨幣', '週期', '開始日期', '到期日期', '事件', '來源'
];

const PERIOD_UNIT_LABELS = { day: '天', month: '月', year: '年', single: '單次' };

/** @param {any} entry */
function formatPeriod(entry) {
  const unit = PERIOD_UNIT_LABELS[entry.periodUnit] || entry.periodUnit || '';
  if (!unit) return '';
  if (entry.periodUnit === 'single') return unit;
  return entry.periodValue === null || entry.periodValue === undefined
    ? unit
    : `${entry.periodValue}${unit}`;
}

/** CSV 欄位跳脫：含逗號/引號/換行時以雙引號包覆，內部引號加倍。 @param {any} value */
function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** @param {any[]} items */
export function buildLedgerCsv(items) {
  const lines = [CSV_HEADERS.map(csvField).join(',')];
  for (const entry of items) {
    lines.push([
      entry.occurredAt,
      entry.name,
      entry.customType,
      entry.category,
      entry.memberLevel,
      entry.account,
      entry.accountSerial,
      entry.user,
      entry.amount === null || entry.amount === undefined ? '' : entry.amount,
      entry.currency,
      formatPeriod(entry),
      entry.startDate || '',
      entry.expiryDate || '',
      entry.eventType,
      entry.source
    ].map(csvField).join(','));
  }
  // UTF-8 BOM 讓 Excel 正確識別中文；CRLF 為 CSV 慣例換行。
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/**
 * 解析並驗證查詢參數；錯誤回 { error }（呼叫端回 400）。
 * @param {URL} url
 */
function parseLedgerParams(url) {
  const params = url.searchParams;
  const filters = {
    q: params.get('q') || '',
    type: params.get('type') || '',
    name: params.get('name') || '',
    account: params.get('account') || '',
    from: params.get('from') || '',
    to: params.get('to') || '',
    sort: params.get('sort') || ''
  };

  for (const key of ['from', 'to']) {
    const value = filters[key];
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !isValidLedgerDate(value))) {
      return { error: `${key} 日期格式錯誤，應為 YYYY-MM-DD` };
    }
  }
  if (filters.from && filters.to && filters.from > filters.to) {
    return { error: 'from 不可晚於 to' };
  }
  if (filters.sort && !LEDGER_SORTS.includes(filters.sort)) {
    return { error: `sort 不支援，應為 ${LEDGER_SORTS.join(' / ')}` };
  }

  const paging = {};
  for (const key of ['page', 'pageSize']) {
    const raw = params.get(key);
    if (raw === null || raw === '') continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) {
      return { error: `${key} 必須是正整數` };
    }
    paging[key] = value;
  }

  const format = params.get('format') || '';
  if (format && format !== 'csv' && format !== 'json') {
    return { error: 'format 只支援 csv / json' };
  }

  return { filters, paging, format };
}

/**
 * @param {Request} request
 * @param {any} env
 * @param {string} [path] router 傳入的路徑
 * @param {any} [config]
 */
export async function handleSubscriptionLedger(request, env, path, config) {
  const url = new URL(request.url);
  const routePath = path || url.pathname.replace(/^\/api/, '');

  // v03.06.09 需求8：SuperAdmin 編輯/刪除單條帳本記錄
  const itemMatch = routePath.match(/^\/subscription-ledger\/(?!export\/?$)([^/]+)\/?$/);
  if (itemMatch && (request.method === 'PUT' || request.method === 'DELETE')) {
    const cfg = config || await getConfig(env);
    if (!(await isSuperAdminUnlocked(request, cfg))) {
      return json({ success: false, message: '訂閱歷史只允許 SuperAdmin 編輯/刪除，Admin 為只讀模式，請先進入 SuperAdmin mode' }, 403);
    }
    const id = decodeURIComponent(itemMatch[1]);
    try {
      if (request.method === 'DELETE') {
        const deleted = await deleteLedgerEntry(env, id);
        if (!deleted) return json({ success: false, message: '訂閱歷史記錄不存在' }, 404);
        return json({ success: true, deleted: true, id });
      }
      let body;
      try { body = await request.json(); } catch { return json({ success: false, message: '请求体不是合法 JSON' }, 400); }
      const item = await updateLedgerEntry(env, id, body || {});
      return json({ success: true, item });
    } catch (error) {
      return json(
        { success: false, message: error && error.message ? error.message : '訂閱歷史更新失敗' },
        (error && error.status) || 500
      );
    }
  }

  if (request.method !== 'GET') {
    return new Response(
      JSON.stringify({ success: false, message: '訂閱帳本不支援此方法' }),
      {
        status: 405,
        headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, PUT, DELETE' }
      }
    );
  }

  const parsed = parseLedgerParams(url);
  if (parsed.error) {
    return json({ success: false, message: parsed.error }, 400);
  }
  const { filters, paging, format } = parsed;

  try {
    if (routePath === '/subscription-ledger/export' || format === 'csv') {
      const items = await exportLedger(env, filters);
      return new Response(buildLedgerCsv(items), {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="subscription-ledger.csv"',
          'Cache-Control': 'no-store'
        }
      });
    }

    const result = await listLedger(env, { ...filters, ...paging });
    return json({ success: true, ...result });
  } catch (error) {
    console.error('[subscription-ledger] 查詢失敗:', error);
    return json(
      { success: false, message: '查詢訂閱帳本失敗: ' + (error?.message || String(error)) },
      500
    );
  }
}
