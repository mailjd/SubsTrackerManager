// Batch D 前端測試（Database 表頭篩選 / 雙 Tab 版面分離 / 暗色修正）
// 結構斷言 + 抽取 JS 區塊做行為模擬（同 batch-b-frontend 方式）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import databasePageHtml from '../src/views/databasePage.html';
import themeResourcesHtml from '../src/views/theme-resources.html';

function readView(fileName, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', fileName), 'utf8');
  } catch (_) {
    return imported;
  }
}

const html = readView('databasePage.html', databasePageHtml);
const theme = readView('theme-resources.html', themeResourcesHtml);

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  expect(start, `找不到起始標記: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(endMarker, start);
  expect(end, `找不到結束標記: ${endMarker}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

// 抽取帳號篩選狀態邏輯（const/let 在 Function 內，另回傳 setter 供模擬）。
function loadAccountFilterLogic(storage) {
  const code = sliceBetween(html, "const ACCOUNT_FILTER_KEY", 'function updateAccountFilterUi');
  const factory = new Function('localStorage', 'updateAccountFilterUi',
    code + '\nreturn { ACCOUNT_FILTER_KEY, ACCOUNT_FILTER_FIELDS, buildAccountFiltersParam, hasAccountHeaderFilter, loadAccountHeaderFilters, setFilters: (v) => { accountHeaderFilters = v; }, getFilters: () => accountHeaderFilters, saveAccountHeaderFilters };');
  return factory(storage, () => {});
}

function loadBasicStateLogic(storage) {
  const code = sliceBetween(html, 'const BASIC_TABLE_STATE_KEY', 'let basicTableState');
  const factory = new Function('localStorage',
    code + '\nreturn { BASIC_TABLE_STATE_KEY, BASIC_DATA_COLS, normalizeBasicTableState, defaultBasicTableState, loadBasicTableState };');
  return factory(storage);
}

describe('Batch D 帳號密碼表頭篩選', () => {
  it('選單含升序/降序/清除排序 + 搜尋/多選計數/全選/清除/套用/取消', () => {
    expect(html).toContain('data-dir="asc"');
    expect(html).toContain('data-dir="desc"');
    expect(html).toContain('data-dir="none"');
    expect(html).toContain('db-header-filter-search');
    expect(html).toContain("search.placeholder='搜尋篩選值…'");
    expect(html).toContain('db-header-filter-values');
    expect(html).toContain("check.dataset.headerFilterValue='1'");
    expect(html).toContain('db-header-filter-count');
    for (const action of ['all', 'none', 'clear', 'cancel', 'apply']) {
      expect(html).toContain(`data-filter-action="${action}"`);
    }
    expect(html).toContain('function handleAccountFilterAction(action)');
  });

  it('開啟選單 fetch facets（field + 當前 q + 其他欄 filters），套用回第一頁重載', () => {
    expect(html).toContain("const facetParams=new URLSearchParams({field:col})");
    expect(html).toContain('if(state.q)facetParams.set(\'q\',state.q)');
    expect(html).toContain('const otherFilters=buildAccountFiltersParam(col)');
    expect(html).toContain("api('/api/accounts/facets?'+facetParams.toString())");
    const applyBlock = sliceBetween(html, "if(action==='apply'){", 'function closeSortMenu');
    expect(applyBlock).toContain('state.page=1;loadAccounts()');
    expect(applyBlock).toContain('saveAccountHeaderFilters()');
  });

  it('列表以 filters 參數載入 /api/accounts；選擇/操作欄不可篩選', () => {
    expect(html).toContain('const filtersParam = buildAccountFiltersParam();');
    expect(html).toContain("if (filtersParam) params.set('filters', filtersParam);");
    expect(html).toContain("api('/api/accounts?' + params.toString())");
    const logic = loadAccountFilterLogic(fakeStorage());
    expect(logic.ACCOUNT_FILTER_FIELDS).toEqual([
      'accountSerial', 'ownership', 'status', 'account', 'realName', 'accountType',
      'tapnow', 'jimeng', 'wechat', 'qq', 'updatedAt',
    ]);
    expect(logic.ACCOUNT_FILTER_FIELDS).not.toContain('select');
    expect(logic.ACCOUNT_FILTER_FIELDS).not.toContain('actions');
    expect(html).toContain("if(!ACCOUNT_FILTER_FIELDS.includes(col)&&!col.startsWith('tool:'))return;");
  });

  it('filters 組裝：exclude 本欄、空陣列（全不選）保留、無篩選回空字串', () => {
    const logic = loadAccountFilterLogic(fakeStorage());
    logic.setFilters({ ownership: ['公司'], tapnow: ['已設置'], qq: [] });
    expect(JSON.parse(logic.buildAccountFiltersParam())).toEqual({
      ownership: ['公司'], tapnow: ['已設置'], qq: [],
    });
    expect(JSON.parse(logic.buildAccountFiltersParam('ownership'))).toEqual({
      tapnow: ['已設置'], qq: [],
    });
    logic.setFilters({});
    expect(logic.buildAccountFiltersParam()).toBe('');
    expect(logic.hasAccountHeaderFilter('ownership')).toBe(false);
  });

  it('篩選持久化於帳號 Tab 專屬 key，重開恢復並標記表頭；有清除全部入口', () => {
    const storage = fakeStorage({
      databaseAccountsHeaderFiltersV1: JSON.stringify({ ownership: ['公司'], select: ['x'], bogus: [1] }),
    });
    const logic = loadAccountFilterLogic(storage);
    expect(logic.ACCOUNT_FILTER_KEY).toBe('databaseAccountsHeaderFiltersV1');
    // 非法欄位被過濾，只恢復合法篩選
    expect(logic.getFilters()).toEqual({ ownership: ['公司'] });
    logic.setFilters({});
    logic.saveAccountHeaderFilters();
    expect(storage.map.has('databaseAccountsHeaderFiltersV1')).toBe(false);
    // 表頭標記：filtered class + 漏斗點 + th 標記
    expect(html).toContain("btn.classList.toggle('filtered',filtered)");
    expect(html).toContain("th.classList.toggle('db-header-filtered',filtered)");
    expect(html).toContain('.db-sort-btn.filtered::after');
    expect(html).toContain('id="clearAccountHeaderFiltersBtn"');
    expect(html).toContain('function clearAllAccountHeaderFilters()');
  });
});

describe('Batch D 雙 Tab 版面狀態分離', () => {
  it('帳號 Tab layout key 版本化 V2（遷移 V1）、template key 不變（舊模板即帳號 Tab）', () => {
    expect(html).toContain("const LAYOUT_KEY='databaseTableLayoutV2', LEGACY_LAYOUT_KEY='databaseTableLayoutV1', TEMPLATE_KEY='databaseTableTemplatesV1'");
    expect(html).toContain("TEMPLATE_API='/api/ui-preferences/table-templates/database'");
  });

  it('基礎表獨立 key，與帳號 key 互不干擾', () => {
    const basic = loadBasicStateLogic(fakeStorage());
    const account = loadAccountFilterLogic(fakeStorage());
    expect(basic.BASIC_TABLE_STATE_KEY).toBe('databaseBasicTableStateV2');
    expect(basic.BASIC_TABLE_STATE_KEY).not.toBe(account.ACCOUNT_FILTER_KEY);
    expect(basic.BASIC_TABLE_STATE_KEY).not.toBe('databaseTableLayoutV1');
    expect(basic.BASIC_TABLE_STATE_KEY).not.toBe('databaseTableTemplatesV1');
    expect(html).toContain('localStorage.setItem(BASIC_TABLE_STATE_KEY, JSON.stringify(basicTableState))');
  });

  it('基礎表 state 正規化：操作欄固定最後、非法欄/篩選被丟棄、欄寬夾限', () => {
    const { normalizeBasicTableState, defaultBasicTableState } = loadBasicStateLogic(fakeStorage());
    expect(defaultBasicTableState().order).toEqual(['seq', 'users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories', 'updatedAt', 'actions']);
    const normalized = normalizeBasicTableState({
      order: ['actions', 'subscriptionNames', 'users', 'bogus', 'subscriptionNames'],
      widths: { subscriptionNames: 9999, users: 10 },
      sort: { column: 'subscriptionNames', direction: 'desc' },
      filters: { users: ['阿華'], actions: ['x'], bogus: ['y'] },
    });
    expect(normalized.order).toEqual(['seq', 'subscriptionNames', 'users', 'memberLevels', 'subscriptionTypes', 'categories', 'updatedAt', 'actions']);
    expect(normalized.order[0]).toBe('seq'); // v03.06.07 序號欄固定最左
    expect(normalized.order[normalized.order.length - 1]).toBe('actions');
    expect(normalized.widths.subscriptionNames).toBe(700);
    expect(normalized.widths.users).toBe(48); // v03.06.07 欄寬下限 48（序號欄 64）
    expect(normalized.sort).toEqual({ column: 'subscriptionNames', direction: 'desc' });
    expect(normalized.filters).toEqual({ users: ['阿華'] });
    expect(normalizeBasicTableState(null).sort).toEqual({ column: null, direction: 'none' });
  });

  it('基礎表有欄拖拽、雙擊排序、表頭下拉篩選（前端 facets）、欄寬調整', () => {
    for (const col of ['users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories', 'updatedAt', 'actions']) {
      expect(html).toContain(`data-basic-col="${col}"`);
    }
    expect(html).toContain("document.addEventListener('dragstart'");
    expect(html).toContain("event.target.closest('#basicMenuTable thead th[data-basic-col]')");
    expect(html).toContain("basicTableState.order = ['seq', ...dataOrder, 'actions']");
    expect(html).toContain("document.addEventListener('dblclick'");
    expect(html).toContain('function openBasicSortMenu(btn)');
    expect(html).toContain('function basicFacetValues(col)');
    expect(html).toContain('data-basic-filter-action="apply"');
    expect(html).toContain("event.target.closest('#basicMenuTable .db-resize-grip')");
    expect(html).toContain('id="basicClearHeaderFiltersBtn"');
    // 基礎篩選在 render 內前端完成
    expect(html).toContain('basicRowFilterValue(row, col)');
    expect(html).toContain('compareBasicRows(a, b, sortCol, direction)');
  });
});

describe('Batch D 暗色爆白修正', () => {
  it('databasePage 補齊 html.dark 覆寫（對齊訂閱表格色值）', () => {
    const dark = sliceBetween(html, 'Batch D：暗色爆白修正', '@media (max-width: 768px)');
    expect(dark).toContain('html.dark .db-cell-editable:hover { background:#273449;');
    expect(dark).toContain('html.dark .db-cell-selected { background:#273449 !important;');
    expect(dark).toContain('html.dark .db-cell-anchor { background:#2b3952 !important;');
    expect(dark).toContain('html.dark .db-cell-pending { background:#493919 !important;');
    expect(dark).toContain('html.dark .db-cell-editor { background:#111827 !important;');
    expect(dark).toContain('html.dark .db-sort-btn:hover, html.dark .db-sort-btn.active');
    expect(dark).toContain('html.dark .db-sort-btn.filtered');
    expect(dark).toContain('html.dark .db-table-sort-menu { background:#1f2937; border-color:#475569;');
    expect(dark).toContain('html.dark .db-header-filter-search { background:#111827 !important;');
    expect(dark).toContain('html.dark .db-header-filter-value:hover { background:#273449; }');
    expect(dark).toContain('html.dark #basicMenuTable tbody tr:hover td { background:#273449; }');
    expect(dark).toContain('html.dark #accountsTable thead th, html.dark #basicMenuTable thead th');
  });

  it('theme-resources 的 html.dark 在 Database 頁生效（注入 + themeMode 來源）', () => {
    expect(html).toContain('${themeResources}');
    expect(theme).toContain("html.classList.add('dark')");
    expect(theme).toContain("localStorage.getItem('themeMode')");
    expect(theme).toContain("window.location.pathname.startsWith('/admin')");
  });
});
