// Batch B 前端測試（Database 雙 Tab / 基礎資料庫 / 帳號類型全庫選項）
// 用 fs 讀 HTML 原始碼做結構斷言，並抽取 Batch B JS 區塊做行為模擬，
// 避免只測字串存在。workers pool 下 fs 讀不到真實檔案時，
// fallback 到 vite text import 的同一份 HTML 內容。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import databasePageHtml from '../src/views/databasePage.html';
import adminPageHtml from '../src/views/adminPage.html';

function readView(fileName, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', fileName), 'utf8');
  } catch (_) {
    return imported;
  }
}

const database = readView('databasePage.html', databasePageHtml);
const admin = readView('adminPage.html', adminPageHtml);

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  expect(start, `找不到起始標記: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(endMarker, start);
  expect(end, `找不到結束標記: ${endMarker}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

const basicPanelHtml = sliceBetween(database, 'id="databaseBasicPanel"', 'id="databaseAccountsPanel"');
const accountsPanelHtml = sliceBetween(database, 'id="databaseAccountsPanel"', '</main>');

// ── 行為模擬環境 ────────────────────────────────────────────────────
function makeElement(value = '') {
  const classes = new Set();
  return {
    value,
    textContent: '',
    innerHTML: '',
    disabled: false,
    title: '',
    tabIndex: 0,
    dataset: {},
    attrs: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : !!force;
        if (next) classes.add(c); else classes.delete(c);
        return next;
      }
    },
    setAttribute(name, val) { this.attrs[name] = val; },
    getAttribute(name) { return this.attrs[name]; },
    focus() { this.focused = true; }
  };
}

function makeHarness({ search = '', pageItems = [] } = {}) {
  const tabBasic = makeElement();
  tabBasic.dataset.databaseTab = 'basic';
  const tabAccounts = makeElement();
  tabAccounts.dataset.databaseTab = 'accounts';
  const elements = {
    databaseBasicPanel: makeElement(),
    databaseAccountsPanel: makeElement(),
    basicMenuBody: makeElement(),
    basicMenuSummary: makeElement(),
    basicMenuGroupFilter: makeElement('all'),
    basicMenuSearchInput: makeElement(''),
    basicMenuResetBtn: makeElement(),
    basicMenuAddGroup: makeElement('subscriptionNames'),
    basicMenuAddName: makeElement(''),
    accountTypeOptions: makeElement()
  };
  const fakeDocument = {
    documentElement: { dataset: {} },
    getElementById: (id) => elements[id] || null,
    querySelectorAll: (selector) => (selector === '[data-database-tab]' ? [tabBasic, tabAccounts] : [])
  };
  const replacedUrls = [];
  const fakeWindow = {
    location: { search, href: 'https://example.test/admin/database' + search },
    history: {
      replaceState: (_state, _title, url) => {
        replacedUrls.push(url);
        fakeWindow.location.href = url;
      }
    }
  };
  const calls = [];
  const toasts = [];
  const counters = { superAdminStatus: 0, loadAccounts: 0, templateInit: 0 };
  let apiHandler = async () => ({ success: true, menus: {}, items: [] });
  let promptValue = null;
  let confirmValue = true;

  const escapeHtmlCode = sliceBetween(database, 'function escapeHtml', 'function showToast');
  const formatTimeCode = sliceBetween(database, 'function formatTime', 'async function api');
  const tabBlock = sliceBetween(database, '// ── Batch B：Database 雙 Tab', '// ── Batch B 雙 Tab 結束');
  const basicBlock = sliceBetween(database, '// ── Batch B：基礎資料庫', '// ── Batch B 基礎資料庫結束');
  const accountTypeBlock = sliceBetween(database, '// ── Batch B：帳號類型全庫選項', '// ── Batch B 帳號類型結束');

  const api = new Function(
    'document', 'window', 'api', 'showToast', 'prompt', 'confirm',
    'loadSuperAdminStatus', 'loadAccounts', 'databaseCurrentItems',
    `${escapeHtmlCode}
     ${formatTimeCode}
     ${tabBlock}
     ${basicBlock}
     ${accountTypeBlock}
     return {
       BASIC_MENU_GROUPS, getInitialDatabaseTab, switchDatabaseTab, initDatabaseTabs,
       initAccountsTab, loadBasicMenuOptions, renderBasicMenuItems, addBasicMenuOption,
       renameBasicMenuOption, deleteBasicMenuOption, moveBasicMenuOption,
       resetBasicMenuGroup, normalizeBasicMenuItems, basicMenuGroupLabel,
       formatBasicMenuUpdatedAt, loadAccountTypeOptions, renderAccountTypeOptions,
       escapeHtml,
       getActiveTab: () => activeDatabaseTab,
       isBasicLoaded: () => basicMenuLoaded,
       getBasicItems: () => basicMenuItems,
       getKnownAccountTypes: () => knownAccountTypes
     };`
  )(
    fakeDocument,
    fakeWindow,
    async (url, options) => { calls.push({ url, options }); return apiHandler(url, options); },
    (message, type) => toasts.push({ message, type }),
    () => promptValue,
    () => confirmValue,
    async () => { counters.superAdminStatus += 1; },
    async () => { counters.loadAccounts += 1; },
    pageItems
  );

  return {
    api, elements, tabBasic, tabAccounts, fakeDocument, fakeWindow,
    calls, toasts, counters, replacedUrls,
    setApiHandler: (fn) => { apiHandler = fn; },
    setPrompt: (value) => { promptValue = value; },
    setConfirm: (value) => { confirmValue = value; },
    installTemplateHook: () => {
      fakeWindow.__initDatabaseAccountsTable = () => { counters.templateInit += 1; };
    }
  };
}

const sampleItems = [
  { group: 'users', value: '小明', sortOrder: 1, updatedAt: null },
  { group: 'subscriptionNames', value: 'Netflix', sortOrder: 1, updatedAt: '2026-12-26T02:00:00.000Z' },
  { group: 'subscriptionNames', value: '<script>alert(1)</script>', sortOrder: 0, updatedAt: null },
  { group: 'users', value: '阿華', sortOrder: 0, updatedAt: null },
  { group: 'categories', value: '影音', sortOrder: 0, updatedAt: null }
];

// ── 雙 Tab 結構與預設 basic ─────────────────────────────────────────
describe('Batch B 雙 Tab 結構', () => {
  it('Tab 順序基礎資料庫在前、帳號密碼在後，面板對應正確', () => {
    const basicTabIdx = database.indexOf('id="databaseBasicTab"');
    const accountsTabIdx = database.indexOf('id="databaseAccountsTab"');
    expect(basicTabIdx).toBeGreaterThanOrEqual(0);
    expect(accountsTabIdx).toBeGreaterThan(basicTabIdx);
    expect(database).toContain('data-database-tab="basic" aria-selected="true" aria-controls="databaseBasicPanel"');
    expect(database).toContain('data-database-tab="accounts" aria-selected="false" aria-controls="databaseAccountsPanel"');
    expect(database.indexOf('id="databaseBasicPanel"')).toBeLessThan(database.indexOf('id="databaseAccountsPanel"'));
    expect(basicPanelHtml).toContain('基礎資料庫');
    expect(accountsPanelHtml).toContain('账号数据库');
  });

  it('帳號面板包住現有全部內容與功能 id，基礎面板不含 SuperAdmin', () => {
    for (const id of [
      'superAdminStatusBadge', 'superAdminModeBtn', 'searchInput',
      'downloadAccountTemplateBtn', 'openAccountImportBtn', 'addAccountBtn',
      'totalCount', 'databaseTableTemplateSelect', 'saveDatabaseTableTemplateBtn',
      'bulkDeleteAccountsBtn', 'accountsTable', 'accountsBody', 'pageSize',
      'prevPage', 'nextPage'
    ]) {
      expect(accountsPanelHtml, `帳號面板缺少 #${id}`).toContain(`id="${id}"`);
      expect(basicPanelHtml, `基礎面板不應含 #${id}`).not.toContain(`id="${id}"`);
    }
    // 匯入/新增/SuperAdmin modal 保留在面板外（隱藏浮層，不受 Tab 影響）
    for (const id of ['accountImportModal', 'accountModal', 'superAdminModal', 'accountType', 'accountTypeOptions']) {
      expect(database).toContain(`id="${id}"`);
    }
    expect(database).toContain('<input id="accountType" type="text" list="accountTypeOptions"');
  });

  it('head 在繪製前依 ?tab= 設定面板，預設 basic，暗色樣式存在', () => {
    const headScript = sliceBetween(database, '在繪製前依 ?tab=', '</script>');
    expect(headScript).toContain("get('tab')");
    expect(headScript).toContain("tab === 'accounts' ? 'accounts' : 'basic'");
    expect(database).toContain('html[data-db-tab="accounts"] #databaseBasicPanel { display: none; }');
    expect(database).toContain('html:not([data-db-tab="accounts"]) #databaseAccountsPanel { display: none; }');
    expect(database).toContain('html.dark .database-tab-btn');
    expect(basicPanelHtml).toContain('bg-white border border-gray-200');
  });
});

// ── 深連結與 lazy 載入 ──────────────────────────────────────────────
describe('Batch B 深連結與 lazy 載入', () => {
  it('getInitialDatabaseTab：無參數/未知值預設 basic，accounts 深連結生效', () => {
    expect(makeHarness({ search: '' }).api.getInitialDatabaseTab()).toBe('basic');
    expect(makeHarness({ search: '?tab=basic' }).api.getInitialDatabaseTab()).toBe('basic');
    expect(makeHarness({ search: '?tab=accounts' }).api.getInitialDatabaseTab()).toBe('accounts');
    expect(makeHarness({ search: '?tab=unknown' }).api.getInitialDatabaseTab()).toBe('basic');
  });

  it('預設 basic：只載入基礎資料，不載入帳號/SuperAdmin/模板', async () => {
    const h = makeHarness();
    h.installTemplateHook();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    h.api.initDatabaseTabs();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.api.getActiveTab()).toBe('basic');
    expect(h.calls.map((c) => c.url)).toEqual(['/api/menu-options']);
    expect(h.counters).toEqual({ superAdminStatus: 0, loadAccounts: 0, templateInit: 0 });
    expect(h.elements.databaseBasicPanel.classList.contains('hidden')).toBe(false);
    expect(h.elements.databaseAccountsPanel.classList.contains('hidden')).toBe(true);
    expect(h.tabBasic.attrs['aria-selected']).toBe('true');
    expect(h.tabAccounts.attrs['aria-selected']).toBe('false');
    // 初始載入不改寫 URL
    expect(h.replacedUrls).toEqual([]);
  });

  it('?tab=accounts：首次才初始化模板+SuperAdmin+帳號，切換不重載不丟狀態', async () => {
    const h = makeHarness({ search: '?tab=accounts' });
    h.installTemplateHook();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    h.api.initDatabaseTabs();
    await h.api.initAccountsTab();
    expect(h.api.getActiveTab()).toBe('accounts');
    expect(h.counters).toEqual({ superAdminStatus: 1, loadAccounts: 1, templateInit: 1 });
    expect(h.calls).toEqual([]); // 尚未載入基礎資料

    h.api.switchDatabaseTab('basic');
    await Promise.resolve();
    await Promise.resolve();
    expect(h.calls.map((c) => c.url)).toEqual(['/api/menu-options']);
    expect(h.replacedUrls.at(-1)).toContain('tab=basic');
    expect(h.elements.databaseAccountsPanel.classList.contains('hidden')).toBe(true);

    h.api.switchDatabaseTab('accounts');
    await h.api.initAccountsTab();
    expect(h.counters).toEqual({ superAdminStatus: 1, loadAccounts: 1, templateInit: 1 });
    expect(h.replacedUrls.at(-1)).toContain('tab=accounts');
    expect(h.fakeDocument.documentElement.dataset.dbTab).toBe('accounts');
    expect(h.tabAccounts.attrs['aria-selected']).toBe('true');
    expect(h.tabAccounts.tabIndex).toBe(0);
    expect(h.tabBasic.tabIndex).toBe(-1);

    // 切回 basic 不重新抓取
    h.api.switchDatabaseTab('basic');
    await Promise.resolve();
    expect(h.calls).toHaveLength(1);
  });

  it('現有 init 已改 lazy：無立即載入 IIFE，模板初始化改 hook', () => {
    expect(database).not.toContain('await loadSuperAdminStatus();\n      await loadAccounts();\n    })();');
    expect(database).toContain("document.addEventListener('DOMContentLoaded', () => { initDatabaseTabs(); });");
    expect(database).toContain('window.__initDatabaseAccountsTable=function()');
    expect(database).not.toContain('refreshTemplates();syncTemplatesWithServer();updateActionState();setTimeout(enhance,100);\n})();');
    const tabBlock = sliceBetween(database, '// ── Batch B：Database 雙 Tab', '// ── Batch B 雙 Tab 結束');
    expect(tabBlock.indexOf('window.__initDatabaseAccountsTable()'))
      .toBeLessThan(tabBlock.indexOf('await loadSuperAdminStatus()'));
    expect(tabBlock.indexOf('await loadSuperAdminStatus()'))
      .toBeLessThan(tabBlock.indexOf('await loadAccounts()'));
    expect(tabBlock).toContain('window.history.replaceState');
  });
});

// ── 基礎資料庫統一表 ────────────────────────────────────────────────
describe('Batch B 基礎資料庫表', () => {
  it('欄位順序與五類別（篩選含全部，新增含五組）', () => {
    const thead = sliceBetween(basicPanelHtml, '<thead', '</thead>');
    const labels = ['使用人', '訂閱名稱', '會員級別', '訂閱類型', '分類標籤', '最後修改時間', '操作'];
    const order = labels.map((label) => thead.indexOf(label));
    order.forEach((idx) => expect(idx).toBeGreaterThanOrEqual(0));
    expect(order).toEqual([...order].sort((a, b) => a - b));

    const filter = sliceBetween(basicPanelHtml, 'id="basicMenuGroupFilter"', '</select>');
    expect(filter).toContain('<option value="all" selected>全部類別</option>');
    const addGroup = sliceBetween(basicPanelHtml, 'id="basicMenuAddGroup"', '</select>');
    for (const [key, label] of [
      ['subscriptionNames', '訂閱名稱'], ['memberLevels', '會員級別'], ['users', '使用人'],
      ['subscriptionTypes', '訂閱類型'], ['categories', '分類標籤']
    ]) {
      expect(filter).toContain(`<option value="${key}">${label}</option>`);
      expect(addGroup).toContain(`value="${key}"`);
      expect(addGroup).toContain(`>${label}</option>`);
    }
    expect(basicPanelHtml).toContain('id="basicMenuSearchInput"');
    expect(basicPanelHtml).toContain('id="basicMenuAddName"');
    expect(basicPanelHtml).toContain('id="basicMenuResetBtn"');
  });

  it('渲染：組別順序、組內序號、null 時間顯示 —、escapeHtml、邊界禁用', async () => {
    const h = makeHarness();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    await h.api.loadBasicMenuOptions();
    const html = h.elements.basicMenuBody.innerHTML;
    // zip 顯示模型：五組按序並排逐行（行1 阿華|script(sortOrder0)|…|影音，行2 小明|Netflix）
    const order = ['阿華', '&lt;script&gt;', '影音', '小明', 'Netflix'].map((s) => html.indexOf(s));
    order.forEach((idx) => expect(idx).toBeGreaterThanOrEqual(0));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('訂閱名稱');
    expect(html).toContain('使用人');
    expect(html).toContain('分類標籤');
    // null updatedAt → —；有值 → 格式化年份
    expect(html).toContain('>—</td>');
    expect(html).toContain('2026');
    expect(h.api.formatBasicMenuUpdatedAt(null)).toBe('—');
    // zip 五組欄：每行五欄並排，短組尾部空白
    expect(html).toContain('data-basic-col="users"');
    expect(html).toContain('data-basic-col="subscriptionNames"');
    expect(html).not.toContain('data-basic-col="sortOrder"');
    // v03.06.07：全部類別不顯示操作欄（無編輯/刪除按鈕），序號 3 字元 001..002（zip 行數=最長組=2）
    expect(html).not.toContain('data-basic-action=');
    expect(html).not.toContain('上移');
    expect(html).not.toContain('下移');
    const seqs = [...html.matchAll(/data-basic-col="seq"[^>]*>(\d+)</g)].map((m) => Number(m[1]));
    expect(seqs).toEqual([1, 2]);
    expect(html).toContain('>001</td>');
    expect(html).toContain('>002</td>');
    expect(h.elements.basicMenuSummary.textContent).toContain('共 5 項');
    // 全部篩選時重置禁用
    expect(h.elements.basicMenuResetBtn.disabled).toBe(true);
  });

  it('類別篩選 + 關鍵字搜尋；選定類別後重置可用', async () => {
    const h = makeHarness();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    await h.api.loadBasicMenuOptions();

    h.elements.basicMenuGroupFilter.value = 'users';
    h.api.renderBasicMenuItems();
    let html = h.elements.basicMenuBody.innerHTML;
    expect(html).toContain('阿華');
    expect(html).toContain('小明');
    expect(html).not.toContain('Netflix');
    expect(h.elements.basicMenuResetBtn.disabled).toBe(false);
    expect(h.elements.basicMenuSummary.textContent).toContain('目前顯示 2 項');

    h.elements.basicMenuGroupFilter.value = 'all';
    h.elements.basicMenuSearchInput.value = 'netflix';
    h.api.renderBasicMenuItems();
    html = h.elements.basicMenuBody.innerHTML;
    expect(html).toContain('Netflix');
    expect(html).not.toContain('阿華');
    // 搜尋後序號仍是組內原始序號（Netflix 為組內第 2）
    expect(html).toContain('data-basic-col="users"');

    h.elements.basicMenuSearchInput.value = '不存在的關鍵字';
    h.api.renderBasicMenuItems();
    expect(h.elements.basicMenuBody.innerHTML).toContain('沒有符合篩選或搜尋條件的項目');
  });

  it('menus-only 回傳 fallback 正規化；未知 group 過濾', () => {
    const h = makeHarness();
    const items = h.api.normalizeBasicMenuItems({
      menus: { users: ['甲', '乙'], subscriptionNames: ['A'], bogus: ['X'] }
    });
    expect(items).toEqual([
      { group: 'users', value: '甲', sortOrder: 0, updatedAt: null, strikethrough: false, originalSerial: 1 },
      { group: 'users', value: '乙', sortOrder: 1, updatedAt: null, strikethrough: false, originalSerial: 2 },
      { group: 'subscriptionNames', value: 'A', sortOrder: 0, updatedAt: null, strikethrough: false, originalSerial: null }
    ]);
    expect(h.api.basicMenuGroupLabel('memberLevels')).toBe('會員級別');
    expect(h.api.BASIC_MENU_GROUPS.map((g) => g.key)).toEqual([
      'users', 'subscriptionNames', 'memberLevels', 'subscriptionTypes', 'categories'
    ]);
  });

  it('載入失敗顯示錯誤列並 toast', async () => {
    const h = makeHarness();
    h.setApiHandler(async () => { throw new Error('讀取失敗'); });
    await h.api.loadBasicMenuOptions();
    expect(h.elements.basicMenuBody.innerHTML).toContain('讀取失敗');
    expect(h.api.isBasicLoaded()).toBe(false);
    expect(h.toasts).toContainEqual({ message: '讀取失敗', type: 'error' });
  });
});

// ── 基礎資料庫寫入操作 ──────────────────────────────────────────────
describe('Batch B 基礎資料庫操作', () => {
  async function loadedHarness() {
    const h = makeHarness();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    await h.api.loadBasicMenuOptions();
    h.calls.length = 0;
    return h;
  }

  it('新增 POST {group,names}（v03.06.12 批量） 並以回傳重繪、清空輸入', async () => {
    const h = await loadedHarness();
    h.elements.basicMenuAddGroup.value = 'users';
    h.elements.basicMenuAddName.value = '  小強  ';
    h.setApiHandler(async () => ({
      success: true, menus: {},
      items: [...sampleItems, { group: 'users', value: '小強', sortOrder: 2, updatedAt: null }]
    }));
    await h.api.addBasicMenuOption();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe('/api/menu-options');
    expect(h.calls[0].options.method).toBe('POST');
    expect(JSON.parse(h.calls[0].options.body)).toEqual({ group: 'users', names: ['小強'] });
    expect(h.elements.basicMenuBody.innerHTML).toContain('小強');
    expect(h.elements.basicMenuAddName.value).toBe('');

    // 空名稱不送出
    h.calls.length = 0;
    h.elements.basicMenuAddName.value = '   ';
    await h.api.addBasicMenuOption();
    expect(h.calls).toEqual([]);
  });

  it('改名 POST rename；衝突顯示後端訊息且資料不變；取消不送出', async () => {
    const h = await loadedHarness();
    h.setPrompt('Netflix Premium');
    h.setApiHandler(async () => ({
      success: true, menus: {},
      items: sampleItems.map((i) => (i.value === 'Netflix' ? { ...i, value: 'Netflix Premium' } : i))
    }));
    await h.api.renameBasicMenuOption('subscriptionNames', 'Netflix');
    expect(h.calls[0].url).toBe('/api/menu-options/rename');
    expect(JSON.parse(h.calls[0].options.body)).toEqual({
      group: 'subscriptionNames', oldName: 'Netflix', newName: 'Netflix Premium'
    });
    expect(h.elements.basicMenuBody.innerHTML).toContain('Netflix Premium');

    h.calls.length = 0;
    h.setPrompt('阿華');
    h.setApiHandler(async () => { throw new Error('名稱已存在'); });
    await h.api.renameBasicMenuOption('users', '小明');
    expect(h.toasts.at(-1)).toEqual({ message: '名稱已存在', type: 'error' });
    expect(h.api.getBasicItems().some((i) => i.value === '小明')).toBe(true);

    h.calls.length = 0;
    h.setPrompt(null);
    await h.api.renameBasicMenuOption('users', '小明');
    expect(h.calls).toEqual([]);
  });

  it('刪除 confirm 後 DELETE {group,name}；取消不送出', async () => {
    const h = await loadedHarness();
    h.setConfirm(false);
    await h.api.deleteBasicMenuOption('users', '小明');
    expect(h.calls).toEqual([]);

    h.setConfirm(true);
    h.setApiHandler(async () => ({
      success: true, menus: {},
      items: sampleItems.filter((i) => i.value !== '小明')
    }));
    await h.api.deleteBasicMenuOption('users', '小明');
    expect(h.calls[0].url).toBe('/api/menu-options');
    expect(h.calls[0].options.method).toBe('DELETE');
    expect(JSON.parse(h.calls[0].options.body)).toEqual({ group: 'users', name: '小明' });
    expect(h.elements.basicMenuBody.innerHTML).not.toContain('小明');
  });

  it('上移/下移同組交換後 reorder；邊界不送出', async () => {
    const h = await loadedHarness();
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    await h.api.moveBasicMenuOption('users', '小明', -1);
    expect(h.calls[0].url).toBe('/api/menu-options/reorder');
    expect(JSON.parse(h.calls[0].options.body)).toEqual({ group: 'users', values: ['小明', '阿華'] });

    h.calls.length = 0;
    await h.api.moveBasicMenuOption('users', '阿華', -1); // 已在組首
    await h.api.moveBasicMenuOption('users', '小明', 1); // 已在組尾
    expect(h.calls).toEqual([]);
  });

  it('重置：全部篩選時拒絕，選定類別 confirm 後 POST reset', async () => {
    const h = await loadedHarness();
    h.elements.basicMenuGroupFilter.value = 'all';
    await h.api.resetBasicMenuGroup();
    expect(h.calls).toEqual([]);
    expect(h.toasts.at(-1).type).toBe('error');

    h.elements.basicMenuGroupFilter.value = 'categories';
    h.setConfirm(true);
    h.setApiHandler(async () => ({ success: true, menus: {}, items: sampleItems }));
    await h.api.resetBasicMenuGroup();
    expect(h.calls[0].url).toBe('/api/menu-options/reset');
    expect(JSON.parse(h.calls[0].options.body)).toEqual({ group: 'categories' });
  });
});

// ── escapeHtml ──────────────────────────────────────────────────────
describe('Batch B escapeHtml', () => {
  it('跳脫標籤/引號/&，null 為空字串', () => {
    const { escapeHtml } = makeHarness().api;
    expect(escapeHtml('<img src=x onerror="alert(1)">'))
      .toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(escapeHtml("a & b 'c'")).toBe('a &amp; b &#039;c&#039;');
    expect(escapeHtml(null)).toBe('');
  });
});

// ── 帳號類型 combobox ───────────────────────────────────────────────
describe('Batch B 帳號類型全庫選項', () => {
  it('fetch /api/accounts/types 填充 datalist（去重排序、併入當前頁、跳脫）', async () => {
    const h = makeHarness({ pageItems: [{ accountType: '頁內類型' }, { accountType: '邮箱' }] });
    h.setApiHandler(async (url) => {
      expect(url).toBe('/api/accounts/types');
      return { success: true, accountTypes: ['邮箱', '手机号', '邮箱', ' ', '<b>微信</b>'] };
    });
    const result = await h.api.loadAccountTypeOptions();
    expect(result).toEqual(['<b>微信</b>', '手机号', '邮箱', '頁內類型'].sort());
    const html = h.elements.accountTypeOptions.innerHTML;
    expect(html).toContain('<option value="手机号"></option>');
    expect(html).toContain('<option value="頁內類型"></option>');
    expect(html).toContain('&lt;b&gt;微信&lt;/b&gt;');
    expect(html).not.toContain('<b>微信</b>');
    expect(h.fakeWindow.__refreshAccountTypeOptions).toBe(h.api.loadAccountTypeOptions);
  });

  it('fetch 失敗保留頁內 fallback：已有選項不清空，空的以當前頁填充', async () => {
    const h = makeHarness({ pageItems: [{ accountType: '邮箱' }] });
    h.elements.accountTypeOptions.innerHTML = '<option value="既有"></option>';
    h.setApiHandler(async () => { throw new Error('network'); });
    await h.api.loadAccountTypeOptions();
    expect(h.elements.accountTypeOptions.innerHTML).toBe('<option value="既有"></option>');

    const h2 = makeHarness({ pageItems: [{ accountType: '邮箱' }, { accountType: 'QQ' }] });
    h2.setApiHandler(async () => { throw new Error('network'); });
    await h2.api.loadAccountTypeOptions();
    expect(h2.elements.accountTypeOptions.innerHTML).toContain('<option value="邮箱"></option>');
    expect(h2.elements.accountTypeOptions.innerHTML).toContain('<option value="QQ"></option>');
  });

  it('開啟新增/編輯時 fetch，保存成功後刷新；renderRows 不再清空全庫選項', () => {
    const create = sliceBetween(database, 'function openCreateModal()', 'async function openEditModal');
    expect(create).toContain('loadAccountTypeOptions();');
    const edit = sliceBetween(database, 'async function openEditModal', 'function closeModal()');
    expect(edit).toContain('loadAccountTypeOptions();');
    const save = sliceBetween(database, 'async function saveAccount(event)', 'async function toggleRowPassword');
    expect(save.indexOf('await loadAccounts();')).toBeGreaterThanOrEqual(0);
    expect(save.indexOf('await loadAccountTypeOptions();'))
      .toBeGreaterThan(save.indexOf('await loadAccounts();'));
    const render = sliceBetween(database, 'function renderRows(items)', 'function setCredentialCell');
    expect(render).toContain('if (!accountTypesFromServer) renderAccountTypeOptions([]);');
    expect(render).not.toContain("getElementById('accountTypeOptions').innerHTML = ''");
    // 表格內編輯保存後也刷新
    expect(database).toContain('if(window.__refreshAccountTypeOptions)await window.__refreshAccountTypeOptions();');
    // 帳號列表無類型篩選下拉（只有 datalist combobox），無需同步改
    expect(database).not.toContain('id="accountTypeFilter"');
  });
});

// ── adminPage 管理菜單跳轉連結 ──────────────────────────────────────
describe('Batch B 管理菜單跳轉', () => {
  it('menuManagerModal 內有「在基礎資料庫開啟」連結，原功能保留', () => {
    const modal = sliceBetween(admin, 'id="menuManagerModal"', '<!-- 批量导出模态框 -->');
    expect(modal).toContain('href="/admin/database?tab=basic"');
    expect(modal).toContain('在基礎資料庫開啟');
    for (const id of [
      'menuManagerTitle', 'menuManagerDescription', 'newMenuOptionInput',
      'addMenuOptionBtn', 'menuManagerList', 'menuOptionCount',
      'resetMenuOptionsBtn', 'doneMenuManagerBtn', 'closeMenuManagerModal'
    ]) {
      expect(modal, `管理菜單缺少 #${id}`).toContain(`id="${id}"`);
    }
    expect(admin.split('class="menu-manage-btn').length - 1).toBe(5);
    // 連結只出現一次，不影響其他行為
    expect(admin.split('/admin/database?tab=basic').length - 1).toBe(1);
  });
});
