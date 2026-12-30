// Batch E 前端測試（訂閱歷史頁 /admin/history，唯讀）
// 靜態斷言，讀檔方式同 batch-d-frontend.test.js。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import historyPageHtml from '../src/views/historyPage.html';
import pagesJsRaw from '../src/views/pages.js?raw';
import adminJsRaw from '../src/api/admin.js?raw';
import adminPageRaw from '../src/views/adminPage.html';
import configPageRaw from '../src/views/configPage.html';
import dashboardPageRaw from '../src/views/dashboardPage.html';
import databasePageRaw from '../src/views/databasePage.html';
import notifyLogsPageRaw from '../src/views/notifyLogsPage.html';

const viewsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'views');

function readView(fileName, imported) {
  try {
    return fs.readFileSync(path.join(viewsDir, fileName), 'utf8');
  } catch (_) {
    return imported;
  }
}

const html = readView('historyPage.html', historyPageHtml);
// workers 測試環境無 fs.readFileSync，.js 原文以 ?raw 匯入（同 batch-c 的 .sql?raw）
const pagesJs = pagesJsRaw;
const adminJs = adminJsRaw;

const EXISTING_PAGES = [
  ['adminPage.html', adminPageRaw],
  ['configPage.html', configPageRaw],
  ['dashboardPage.html', dashboardPageRaw],
  ['databasePage.html', databasePageRaw],
  ['notifyLogsPage.html', notifyLogsPageRaw],
];

function occurrences(src, needle) {
  const indexes = [];
  let from = 0;
  for (;;) {
    const idx = src.indexOf(needle, from);
    if (idx < 0) return indexes;
    indexes.push(idx);
    from = idx + needle.length;
  }
}

describe('Batch E 訂閱歷史頁結構', () => {
  it('頁面存在、注入 themeResources、max-w-7xl、標題與唯讀說明', () => {
    expect(html).toContain('${themeResources}');
    expect(html).toContain('max-w-7xl');
    expect(html).toContain('<title>訂閱歷史 - 订阅管理系统</title>');
    expect(html).toContain('累計歷史與訂閱記錄分開保存');
    expect(html).toContain('舊付款記錄已回填');
    expect(html).toContain('Admin 只讀，SuperAdmin 可編輯/刪除錯誤記錄');
    expect(html).toContain('id="systemTimeDisplay"');
    expect(html).toContain('id="mobile-menu-btn"');
    expect(html).toContain('id="mobile-menu"');
  });

  it('本頁導航高亮（桌面 + 行動），圖示 fa-receipt 與通知歷史區分', () => {
    expect(occurrences(html, 'href="/admin/history"')).toHaveLength(2);
    expect(html).toContain(
      '<a href="/admin/history" class="text-indigo-600 border-b-2 border-indigo-600'
    );
    expect(html).toContain(
      '<a href="/admin/history" class="block px-3 py-3 rounded-md text-base font-medium text-indigo-600 bg-indigo-50">'
    );
    expect(html).toContain('fa-receipt');
    // 通知歷史仍用 fa-history，兩者可區分
    expect(html).toContain('fa-history');
  });

  it('暗色模式 html.dark 覆寫齊全', () => {
    expect(html).toContain('html.dark .stat-card');
    expect(html).toContain('html.dark .currency-chip');
    expect(html).toContain('html.dark .history-badge');
    expect(html).toContain('html.dark .history-amount');
    expect(html).toContain('html.dark #historyTable tbody tr:hover td');
    expect(html).toContain('html.dark .pager-btn');
  });
});

describe('Batch E 篩選 / 匯出 / 合計 / 分頁', () => {
  it('篩選控件：搜尋 q、類型 type、日期 from/to、排序四選項、查詢/重置', () => {
    expect(html).toContain('id="filterQ"');
    expect(html).toContain('id="filterType"');
    expect(html).toContain('id="filterFrom"');
    expect(html).toContain('id="filterTo"');
    expect(html).toContain('type="date"');
    expect(html).toContain('id="filterSort"');
    for (const sort of ['occurred_desc', 'occurred_asc', 'amount_desc', 'amount_asc']) {
      expect(html).toContain(`value="${sort}"`);
    }
    expect(html).toContain('id="searchBtn"');
    expect(html).toContain('查詢');
    expect(html).toContain('id="resetBtn"');
    expect(html).toContain('重置');
  });

  it('查詢依契約呼叫 /api/subscription-ledger 並帶 page/pageSize', () => {
    expect(html).toContain("ApiClient.get('/api/subscription-ledger', params)");
    expect(html).toContain('params.q = filters.q');
    expect(html).toContain('params.type = filters.type');
    expect(html).toContain('params.from = filters.from');
    expect(html).toContain('params.to = filters.to');
    expect(html).toContain('page: state.page, pageSize: state.pageSize');
  });

  it('匯出 CSV 按鈕帶當前篩選（q/type/from/to）', () => {
    expect(html).toContain('id="exportCsvBtn"');
    expect(html).toContain('匯出 CSV');
    expect(html).toContain("'/api/subscription-ledger/export'");
    expect(html).toContain("params.set('q', filters.q)");
    expect(html).toContain("params.set('type', filters.type)");
    expect(html).toContain("params.set('from', filters.from)");
    expect(html).toContain("params.set('to', filters.to)");
  });

  it('合計顯示筆數與各貨幣金額（totals.count / amountByCurrency）', () => {
    expect(html).toContain('id="totalCount"');
    expect(html).toContain('id="totalAmounts"');
    expect(html).toContain('totals.count');
    expect(html).toContain('amountByCurrency');
    expect(html).toContain('function formatAmount(amount, currency)');
  });

  it('表格欄位齊全', () => {
    for (const col of ['日期', '訂閱名稱', '類型', '帳號 / 序號', '使用人', '金額', '週期', '到期日', '事件 / 來源']) {
      expect(html).toContain(col);
    }
    expect(html).toContain('id="historyBody"');
    for (const field of [
      'item.occurredAt', 'item.name', 'item.customType', 'item.account',
      'item.accountSerial', 'item.user', 'item.amount', 'item.currency',
      'item.periodUnit', 'item.expiryDate', 'item.eventType', 'item.source',
    ]) {
      expect(html).toContain(field);
    }
  });

  it('分頁：上一頁/下一頁/頁碼資訊/每頁筆數', () => {
    expect(html).toContain('id="prevPageBtn"');
    expect(html).toContain('上一頁');
    expect(html).toContain('id="nextPageBtn"');
    expect(html).toContain('下一頁');
    expect(html).toContain('id="pageInfo"');
    expect(html).toContain('id="pageSizeSelect"');
    for (const size of ['20', '50', '100']) {
      expect(html).toContain(`<option value="${size}"`);
    }
    expect(html).toContain('state.totalPages');
  });

  it('載入中 / 空狀態 / 錯誤狀態', () => {
    expect(html).toContain('historyLoadingState');
    expect(html).toContain('載入中…');
    expect(html).toContain('historyEmptyState');
    expect(html).toContain('沒有符合條件的歷史記錄');
    expect(html).toContain('historyErrorState');
    expect(html).toContain('載入失敗：');
  });
});

describe('Batch E 唯讀與跳脫', () => {
  it('渲染全部經 escapeHtml（名稱/帳號/使用人/金額/事件等）', () => {
    expect(html).toContain('function escapeHtml(s)');
    expect(html).toContain('escapeHtml(item.name');
    expect(html).toContain('escapeHtml(item.customType)');
    expect(html).toContain('escapeHtml(item.account');
    expect(html).toContain('escapeHtml(item.user');
    expect(html).toContain('escapeHtml(formatAmount(item.amount, item.currency))');
    expect(html).toContain('escapeHtml(eventText)');
    expect(html).toContain('escapeHtml(formatAmount(byCurrency[code], code))');
    // 錯誤訊息亦跳脫
    expect(html).toContain("escapeHtml(message || '未知錯誤')");
  });

  it('Admin 只讀、SuperAdmin 可編輯/刪除（v03.06.12 需求8）', () => {
    expect(html).toContain('ledger-row-edit');
    expect(html).toContain('ledger-row-delete');
    expect(html).toContain("ApiClient.put('/api/subscription-ledger/'");
    expect(html).toContain("ApiClient.delete('/api/subscription-ledger/'");
    expect(html).toContain('/api/accounts/superadmin/status');
    expect(html).toContain('state.superAdmin');
  });
});

describe('Batch E 路由與既有頁導航', () => {
  it('pages.js 匯入並匯出 historyPage（經 injectTheme）', () => {
    expect(pagesJs).toContain("import historyPageHtml from './historyPage.html';");
    expect(pagesJs).toContain('const historyPage = injectTheme(historyPageHtml);');
    expect(pagesJs).toMatch(/export \{[^}]*historyPage[^}]*\};/);
  });

  it('admin.js 有 /admin/history 路由，headers 與其他頁一致', () => {
    expect(adminJs).toContain("pathname === '/admin/history'");
    const routeBlock = adminJs.slice(
      adminJs.indexOf("pathname === '/admin/history'"),
      adminJs.indexOf("pathname === '/admin/database'")
    );
    expect(routeBlock).toContain('new Response(historyPage');
    expect(routeBlock).toContain("'Content-Type': 'text/html; charset=utf-8'");
    expect(routeBlock).toContain("'Cache-Control': 'no-store'");
  });

  it.each(EXISTING_PAGES)('%s 導航含訂閱歷史（桌面+行動各一，位於订阅记录後、Database 前）', (file, raw) => {
    const page = readView(file, raw);
    const historyAt = occurrences(page, 'href="/admin/history"');
    expect(historyAt).toHaveLength(2);
    const recordsAt = occurrences(page, 'href="/admin"');
    const databaseAt = occurrences(page, 'href="/admin/database"');
    expect(recordsAt).toHaveLength(2);
    expect(databaseAt).toHaveLength(2);
    // 桌面（第一組）與行動版（第二組）順序皆為 订阅记录 < 訂閱歷史 < Database
    for (let i = 0; i < 2; i += 1) {
      expect(recordsAt[i]).toBeLessThan(historyAt[i]);
      expect(historyAt[i]).toBeLessThan(databaseAt[i]);
    }
    expect(page).toContain('fa-receipt');
    expect(page).toContain('訂閱歷史');
  });
});
