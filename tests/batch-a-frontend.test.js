// Batch A 前端測試（需求 1/2/5/15/16/17）
// 用 fs 讀 HTML 原始碼做斷言，並抽取關鍵函數做行為模擬，
// 避免只測字串存在。workers pool 下 fs 讀不到真實檔案時，
// fallback 到 vite text import 的同一份 HTML 內容。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import loginPageHtml from '../src/views/loginPage.html';
import { VERSION } from '../src/version.js';
import databasePageHtml from '../src/views/databasePage.html';
import dashboardPageHtml from '../src/views/dashboardPage.html';
import adminPageHtml from '../src/views/adminPage.html';

function readView(fileName, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', fileName), 'utf8');
  } catch (_) {
    return imported;
  }
}

const login = readView('loginPage.html', loginPageHtml);
const database = readView('databasePage.html', databasePageHtml);
const dashboard = readView('dashboardPage.html', dashboardPageHtml);
const admin = readView('adminPage.html', adminPageHtml);

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  expect(start, `找不到起始標記: ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf(endMarker, start);
  expect(end, `找不到結束標記: ${endMarker}`).toBeGreaterThan(start);
  return src.slice(start, end);
}

function countOccurrences(src, needle) {
  return src.split(needle).length - 1;
}

// ── 需求 1：Admin / SuperAdmin 登入都導向 /admin ─────────────────────
describe('需求1 登入導向', () => {
  async function simulateLogin(superAdmin) {
    const script = sliceBetween(login, '<script>', '</script>').replace('<script>', '');
    let submitHandler = null;
    const button = { innerHTML: '登录', disabled: false };
    const fields = {
      loginForm: { addEventListener: (ev, fn) => { if (ev === 'submit') submitHandler = fn; } },
      username: { value: 'admin' },
      password: { value: 'secret' },
      errorMsg: { textContent: '' }
    };
    const fakeDocument = { getElementById: (id) => fields[id] };
    const fakeWindow = { location: { href: '' } };
    const calls = [];
    const fakeFetch = async (url, options) => {
      calls.push({ url, options });
      return { json: async () => ({ success: true, superAdmin }) };
    };
    new Function('document', 'window', 'fetch', script)(fakeDocument, fakeWindow, fakeFetch);
    await submitHandler({
      preventDefault() {},
      target: { querySelector: () => button }
    });
    return { href: fakeWindow.location.href, calls };
  }

  it('SuperAdmin 登入成功導向 /admin（不是 Database）', async () => {
    const { href, calls } = await simulateLogin(true);
    expect(href).toBe('/admin');
    // token/cookie 行為不變：仍 POST /api/login 帶帳密
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/login');
    expect(calls[0].options.method).toBe('POST');
    expect(JSON.parse(calls[0].options.body)).toEqual({ username: 'admin', password: 'secret' });
  });

  it('普通 Admin 登入成功也導向 /admin', async () => {
    const { href } = await simulateLogin(false);
    expect(href).toBe('/admin');
    expect(login).not.toContain('/admin/database');
  });
});

// ── 需求 2：Database「最後修改時間」 ────────────────────────────────
describe('需求2 Database 欄頭', () => {
  it('所有顯示文字改為繁體「最後修改時間」，updatedAt key 不變', () => {
    expect(database).not.toContain('更新时间');
    expect(database).not.toContain('更新時間');
    expect(countOccurrences(database, '最後修改時間')).toBeGreaterThanOrEqual(4);
    // 說明、靜態表頭、data-label、表格欄位 label 四處
    expect(database).toContain('避免最後修改時間右侧');
    expect(database).toContain('data-col="updatedAt" draggable="true"');
    expect(database).toMatch(/data-col="updatedAt"[^>]*>最後修改時間<\/th>/);
    expect(database).toContain('data-label="最後修改時間"');
    expect(database).toContain("{id:'updatedAt',label:'最後修改時間'");
    expect(database).toContain('item.updatedAt');
  });
});

// ── 需求 15/16：Dashboard 順序 + expenseByName + escapeHtml ────────
describe('需求15/16 Dashboard', () => {
  it('區塊順序：數據概覽 → 排行 → 最近支付 → 即將續費 → 排程歷史', () => {
    const order = ['数据概览', '按类型支出排行', '按订阅名称支出统计', '最近支付', '即将续费', '自动提醒任务历史']
      .map((label) => dashboard.indexOf(label));
    order.forEach((idx) => expect(idx).toBeGreaterThanOrEqual(0));
    const sorted = [...order].sort((a, b) => a - b);
    expect(order).toEqual(sorted);
    // 排行 grid 在 statsGrid 之後、最近支付之前，且帶 mb-6 間距
    const gridIdx = dashboard.indexOf('grid grid-cols-1 md:grid-cols-2 gap-6 mb-6');
    expect(gridIdx).toBeGreaterThan(dashboard.indexOf('id="statsGrid"'));
    expect(gridIdx).toBeLessThan(dashboard.indexOf('最近支付'));
  });

  it('改用 expenseByName，標題與容器 id 同步更新', () => {
    expect(dashboard).toContain('按订阅名称支出统计');
    expect(dashboard).toContain('id="expenseByName"');
    expect(dashboard).toContain('data.expenseByName');
    expect(dashboard).toContain('escapeHtml(item.name)');
    expect(dashboard).not.toContain('按分类支出统计');
    expect(dashboard).not.toContain('expenseByCategory');
    expect(dashboard).not.toContain('item.category');
  });

  it('escapeHtml 行為：跳脫標籤、引號與 &，null/undefined 為空字串', () => {
    const fnCode = sliceBetween(dashboard, 'function escapeHtml', 'function safeNumber');
    const escapeHtml = new Function(`${fnCode}; return escapeHtml;`)();
    expect(escapeHtml('<img src=x onerror="alert(1)">'))
      .toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(escapeHtml("a & b 'c'")).toBe('a &amp; b &#39;c&#39;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(0)).toBe('0');
  });

  it('loadDashboardData 全部 innerHTML 插值都經跳脫或安全數值格式化', () => {
    const body = sliceBetween(dashboard, 'async function loadDashboardData', '// 手动刷新');
    const interpolations = [...body.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1].trim());
    expect(interpolations.length).toBeGreaterThan(20);
    const allowed = [
      /^escapeHtml\(/,
      /^safeNumber\(/,
      /^safeMoney\(/,
      /^safePercent\(/,
      /^formatPercent\(/,
      /^formatTrend\(/,
      /^trendDirection$/,
      /^statusKind$/,
      /^trendIcon$/,
      /^sentBadge$/,
      /^\(i%5\)\+1$/,
      // 條件式巢狀模板：內層插值本身已跳脫/格式化
      /^s\.customType\?`[^`]*\$\{escapeHtml\(s\.customType\)$/
    ];
    const unsafe = interpolations.filter((expr) => !allowed.some((re) => re.test(expr)));
    expect(unsafe).toEqual([]);
    // 關鍵使用者字串逐一確認有跳脫
    for (const snippet of [
      'escapeHtml(status.reason', 'escapeHtml(item.reason',
      'escapeHtml(s.name)', 'escapeHtml(s.customType)',
      'escapeHtml(item.type)', 'escapeHtml(item.name)',
      'escapeHtml(e && e.message'
    ]) {
      expect(body).toContain(snippet);
    }
    // trendDirection 進 class 前走白名單
    expect(body).toContain("['up', 'down', 'flat'].includes(monthlyExpense.trendDirection)");
    // statusKind 只由字面量三元產生（error/skipped/success/idle），進 class 安全
    expect(body).toContain("item.status === 'error' ? 'error'");
    expect(body).not.toContain('${data.monthlyExpense.trendDirection}');
  });
});

// ── admin 共用行為模擬環境 ──────────────────────────────────────────
function makeField(value = '', checked = false) {
  const classes = new Set();
  return {
    value,
    checked,
    disabled: false,
    dataset: {},
    textContent: '',
    innerHTML: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c)
    },
    addEventListener() {}
  };
}

function normalizeDateStringStub(value) {
  const m = String(value || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return '';
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

function makeAdminHarness() {
  const fields = {
    subscriptionMode: makeField('reset'),
    autoRenew: makeField('', true),
    periodUnit: makeField('month'),
    periodValue: makeField('1'),
    name: makeField('Netflix'),
    account: makeField('acc@example.com'),
    accountSerial: makeField('公司01號'),
    memberLevel: makeField('高级'),
    points: makeField('10'),
    users: makeField('a, b, a'),
    customType: makeField('开会员'),
    category: makeField('影音'),
    amount: makeField('15.00'),
    currency: makeField('CNY'),
    notes: makeField('old note'),
    isActive: makeField('', true),
    startDate: makeField('2026-1-5'),
    expiryDate: makeField('2026-02-05'),
    reminderUnit: makeField('day'),
    reminderValue: makeField('1'),
    useLunar: makeField('', false),
    endOfMonth: makeField('', false),
    syncAccountDatabaseOnCreate: makeField('', false),
    subscriptionId: makeField('sub-1'),
    subscriptionModal: makeField(),
    subscriptionForm: makeField()
  };
  let formResetCount = 0;
  fields.subscriptionForm.reset = () => { formResetCount += 1; };
  const bodyClasses = new Set(['overflow-hidden']);
  const fakeDocument = {
    getElementById: (id) => fields[id] || null,
    body: {
      classList: {
        add: (c) => bodyClasses.add(c),
        remove: (c) => bodyClasses.delete(c),
        contains: (c) => bodyClasses.has(c)
      }
    }
  };
  let currentRules = [
    { id: 'r1', type: 'before_expiry', value: 1, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true },
    { id: 'r2', type: 'on_expiry', value: 0, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true }
  ];
  const fakeWindow = {
    ReminderRulesEditor: { collect: () => JSON.parse(JSON.stringify(currentRules)) },
    __pendingReminderRules: [{ id: 'pending' }],
    __reminderRulesLoadedForId: 'sub-1'
  };
  let syncCalls = 0;
  const helperBlock = sliceBetween(
    admin,
    'function applySubscriptionModeAutoRenewDefault',
    'function setupModalEventListeners'
  );
  const api = new Function(
    'document', 'window', 'syncPeriodUnitState', 'normalizeDateString', 'clearFieldErrors',
    `let isEditingLoading = false;
     let originalSubscriptionSnapshot = null;
     ${helperBlock}
     return {
       applySubscriptionModeAutoRenewDefault,
       buildSubscriptionFormPayload,
       captureOriginalSubscriptionSnapshot,
       isSubscriptionFormUnchanged,
       closeSubscriptionModal,
       getSnapshot: () => originalSubscriptionSnapshot,
       getLoading: () => isEditingLoading
     };`
  )(fakeDocument, fakeWindow, () => { syncCalls += 1; }, normalizeDateStringStub, () => {});

  return {
    fields, fakeWindow, api,
    getSyncCalls: () => syncCalls,
    getFormResetCount: () => formResetCount,
    setRules: (rules) => { currentRules = rules; },
    getRules: () => currentRules
  };
}

// ── 需求 5：模式切換聯動 autoRenew ─────────────────────────────────
describe('需求5 訂閱模式聯動', () => {
  it('reset→取消勾選、cycle→勾選，之後可手動改', () => {
    const h = makeAdminHarness();
    // reset + 原本勾選 → 取消
    h.api.applySubscriptionModeAutoRenewDefault();
    expect(h.fields.autoRenew.checked).toBe(false);
    expect(h.fields.autoRenew.disabled).toBe(false);
    // 之後手動勾回，不會被自動改掉（無其他 handler 干預）
    h.fields.autoRenew.checked = true;
    expect(h.fields.autoRenew.checked).toBe(true);
    // cycle + 未勾選 → 勾選
    h.fields.subscriptionMode.value = 'cycle';
    h.fields.autoRenew.checked = false;
    h.api.applySubscriptionModeAutoRenewDefault();
    expect(h.fields.autoRenew.checked).toBe(true);
    expect(h.getSyncCalls()).toBeGreaterThan(0);
  });

  it('periodUnit=single 優先：切任何模式都禁用且不勾選', () => {
    const h = makeAdminHarness();
    h.fields.periodUnit.value = 'single';
    h.fields.subscriptionMode.value = 'cycle';
    h.fields.autoRenew.checked = true;
    h.api.applySubscriptionModeAutoRenewDefault();
    expect(h.fields.autoRenew.checked).toBe(false);
    expect(h.fields.autoRenew.disabled).toBe(true);
    h.fields.subscriptionMode.value = 'reset';
    h.api.applySubscriptionModeAutoRenewDefault();
    expect(h.fields.autoRenew.checked).toBe(false);
    expect(h.fields.autoRenew.disabled).toBe(true);
  });

  it('只綁定一次 change；程式填值不 dispatch，不觸發聯動', () => {
    const setup = sliceBetween(admin, 'function setupModalEventListeners', 'const debugLog');
    expect(setup).toContain('dataset.modeAutoRenewBound');
    expect(countOccurrences(admin, "addEventListener('change', applySubscriptionModeAutoRenewDefault)")).toBe(1);
    // 新增/克隆/編輯填值路徑都沒有對 subscriptionMode dispatch change
    expect(admin).not.toContain("getElementById('subscriptionMode').dispatchEvent");
    expect(admin).not.toContain('subscriptionMode.dispatchEvent');
    const clone = sliceBetween(admin, 'async function cloneSubscription', 'class CustomDatePicker');
    const edit = sliceBetween(admin, 'async function editSubscription', 'async function deleteSubscription');
    for (const slice of [clone, edit]) {
      expect(slice).toContain("getElementById('subscriptionMode').value = subscription.subscriptionMode");
      expect(slice).toContain("getElementById('autoRenew').checked = subscription.autoRenew !== false");
      expect(slice).not.toContain('dispatchEvent');
    }
  });
});

// ── 需求 17a：CustomDatePicker silent 初始化 ───────────────────────
describe('需求17 日期選擇器 silent', () => {
  function makeSyncFn(toasts) {
    const start = admin.indexOf('syncFromInputValue(options = {}) {');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = admin.indexOf('\n      render() {', start);
    const method = admin.slice(start, end);
    // 簽名含預設參數 (options = {})，body 從簽名後的 "{\n" 開始
    const body = method.slice(method.indexOf('{\n') + 1).replace(/\n\s*}\s*$/, '');
    class FakeEvent {
      constructor(type, opts) { this.type = type; this.bubbles = !!(opts && opts.bubbles); }
    }
    return new Function(
      'normalizeDateString', 'showToast', 'Event',
      `return function (options = {}) { ${body} };`
    )(normalizeDateStringStub, (msg, type) => toasts.push({ msg, type }), FakeEvent);
  }

  it('silent 初始化同步值但不 dispatch change；手動輸入仍 dispatch', () => {
    const toasts = [];
    const sync = makeSyncFn(toasts);
    const events = [];
    const picker = {
      input: { value: '2026-1-5', dispatchEvent: (e) => events.push(e) },
      selectedDate: null, currentDate: null, rendered: false,
      render() { this.rendered = true; }
    };
    sync.call(picker, { silent: true });
    expect(picker.input.value).toBe('2026-01-05');
    expect(picker.rendered).toBe(true);
    expect(events).toHaveLength(0);

    sync.call(picker); // 手動輸入 blur/Enter 路徑
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('change');
    expect(events[0].bubbles).toBe(false);
  });

  it('silent 時格式錯誤不提示；非 silent 才提示', () => {
    const toasts = [];
    const sync = makeSyncFn(toasts);
    const picker = {
      input: { value: 'not-a-date', dispatchEvent: () => {} },
      render() {}
    };
    sync.call(picker, { silent: true });
    expect(toasts).toHaveLength(0);
    sync.call(picker);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].type).toBe('warning');
    // 初始化呼叫點是 silent；手動 handler 與選日期仍 dispatch
    expect(admin).toContain('this.syncFromInputValue({ silent: true })');
    expect(admin).toContain('this._manualInputHandler = () => this.syncFromInputValue()');
    const selectDate = sliceBetween(admin, 'selectDate(date) {', 'syncFromInputValue(options');
    expect(selectDate).toContain('dispatchEvent');
  });
});

// ── 需求 17b：載入鎖涵蓋新增/編輯/克隆，選擇器建構後 finally 釋放 ──
describe('需求17 載入鎖', () => {
  it('三條開啟路徑都在填值前上鎖並清/建快照', () => {
    const add = sliceBetween(admin, "addSubscriptionBtn').addEventListener", 'async function cloneSubscription');
    expect(add.indexOf('isEditingLoading = true')).toBeGreaterThanOrEqual(0);
    expect(add.indexOf('isEditingLoading = true')).toBeLessThan(add.indexOf("getElementById('startDate').value = today"));
    expect(add).toContain('originalSubscriptionSnapshot = null');
    // 載入鎖期間用純函數算預設到期日，不呼叫會被鎖擋下的 calculateExpiryDate
    expect(add).toContain('calculateSubscriptionExpiryValue(');
    expect(add).not.toContain('calculateExpiryDate();');

    const clone = sliceBetween(admin, 'async function cloneSubscription', 'class CustomDatePicker');
    expect(clone.indexOf('isEditingLoading = true')).toBeLessThan(clone.indexOf("getElementById('name').value"));
    expect(clone).toContain('originalSubscriptionSnapshot = null');
    expect(clone).toContain('isEditingLoading = false'); // 失敗解鎖

    const edit = sliceBetween(admin, 'async function editSubscription', 'async function deleteSubscription');
    expect(edit.indexOf('isEditingLoading = true')).toBeLessThan(edit.indexOf("getElementById('name').value"));
    // 提醒規則並行拉取後才建快照，且在 setup 之後
    expect(edit).toContain("/reminders')");
    expect(edit.indexOf('setupModalEventListeners()')).toBeLessThan(edit.indexOf('captureOriginalSubscriptionSnapshot(subscription.id)'));
    expect(edit).not.toContain('isEditingLoading = false;\n            }, 200)');
  });

  it('setup 在日期選擇器建構完成後 finally 釋放載入鎖', () => {
    const setup = sliceBetween(admin, 'function setupModalEventListeners', 'const debugLog');
    const pickerIdx = setup.indexOf("new CustomDatePicker(\n              'expiryDate'");
    const finallyIdx = setup.indexOf('} finally {', pickerIdx);
    expect(pickerIdx).toBeGreaterThanOrEqual(0);
    expect(finallyIdx).toBeGreaterThan(pickerIdx);
    expect(setup.slice(finallyIdx)).toContain('isEditingLoading = false');
    // calculateExpiryDate 載入期直接 return
    const calc = sliceBetween(admin, 'function calculateExpiryDate()', "document.getElementById('closeModal')");
    expect(calc).toContain('if (isEditingLoading) return;');
  });
});

// ── 需求 17c：統一關閉 + 原始快照 no-op ────────────────────────────
describe('需求17 關閉與快照 no-op', () => {
  it('closeSubscriptionModal：隱藏 + form.reset + 清 id 與快照', () => {
    const h = makeAdminHarness();
    h.api.captureOriginalSubscriptionSnapshot('sub-1');
    expect(h.api.getSnapshot()).not.toBeNull();
    h.api.closeSubscriptionModal();
    expect(h.fields.subscriptionModal.classList.contains('hidden')).toBe(true);
    expect(h.getFormResetCount()).toBe(1);
    expect(h.fields.subscriptionId.value).toBe('');
    expect(h.api.getSnapshot()).toBeNull();
    expect(h.fakeWindow.__pendingReminderRules).toBeNull();
    expect(h.fakeWindow.__reminderRulesLoadedForId).toBeNull();
    expect(h.api.getLoading()).toBe(false);
  });

  it('取消 / X / ESC 都統一走 closeSubscriptionModal', () => {
    const setup = sliceBetween(admin, 'function setupModalEventListeners', 'const debugLog');
    expect(setup).toContain("cancelBtn.addEventListener('click', closeSubscriptionModal)");
    expect(admin).toContain("document.getElementById('closeModal').addEventListener('click', closeSubscriptionModal)");
    const esc = sliceBetween(admin, 'ESC 键关闭模态框', "subscriptionForm').addEventListener('submit'");
    expect(esc).toContain('closeSubscriptionModal()');
  });

  it('未修改判定：日期格式/金額格式/規則 id 差異不誤判', () => {
    const h = makeAdminHarness();
    h.api.captureOriginalSubscriptionSnapshot('sub-1');
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);
    expect(h.api.isSubscriptionFormUnchanged('other-id')).toBe(false);
    expect(h.api.isSubscriptionFormUnchanged('')).toBe(false);

    // 日期正規化：2026-1-5 → 2026-01-05 視為未修改
    h.fields.startDate.value = '2026-01-05';
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);
    // 金額 15.00 → 15、使用人去重後相同
    h.fields.amount.value = '15';
    h.fields.users.value = 'a,b';
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);
    // reminderRules 只換 id 視為未修改
    h.setRules(h.getRules().map((r, i) => ({ ...r, id: `new-${i}` })));
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);
  });

  it('只改備註或提醒規則就判定已修改（正常 PUT）', () => {
    const h = makeAdminHarness();
    h.api.captureOriginalSubscriptionSnapshot('sub-1');

    h.fields.notes.value = 'changed note';
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(false);
    h.fields.notes.value = 'old note';
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);

    const rules = h.getRules();
    rules[0].value = 3;
    h.setRules(rules);
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(false);
    rules[0].value = 1;
    rules[1].isEnabled = false;
    h.setRules(rules);
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(false);
    rules[1].isEnabled = true;
    h.setRules(rules);
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(true);

    // 模式 / 自動續訂變更也算修改
    h.fields.subscriptionMode.value = 'cycle';
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(false);
  });

  it('快照涵蓋全部提交欄位；新增/克隆無快照不受 no-op 影響', () => {
    const h = makeAdminHarness();
    const editPayload = h.api.buildSubscriptionFormPayload('sub-1');
    for (const key of [
      'name', 'account', 'accountSerial', 'memberLevel', 'points', 'users',
      'customType', 'category', 'amount', 'currency', 'subscriptionMode',
      'notes', 'isActive', 'autoRenew', 'startDate', 'expiryDate',
      'periodValue', 'periodUnit', 'reminderUnit', 'reminderValue',
      'reminderDays', 'useLunar', 'endOfMonth', 'reminderRules'
    ]) {
      expect(editPayload).toHaveProperty(key);
    }
    expect(editPayload).toHaveProperty('importAccountToDatabase'); // v03.06.12 編輯一致帶勾選狀態
    const createPayload = h.api.buildSubscriptionFormPayload('');
    expect(createPayload).toHaveProperty('importAccountToDatabase');

    h.api.captureOriginalSubscriptionSnapshot(null);
    expect(h.api.getSnapshot()).toBeNull();
    expect(h.api.isSubscriptionFormUnchanged('sub-1')).toBe(false);
    expect(h.api.isSubscriptionFormUnchanged('')).toBe(false);
  });

  it('submit：no-op 檢查在 PUT 之前，未修改直接關閉提示', () => {
    const submit = sliceBetween(
      admin,
      "subscriptionForm').addEventListener('submit'",
      'async function editSubscription'
    );
    const noopIdx = submit.indexOf('isSubscriptionFormUnchanged(id)');
    expect(noopIdx).toBeGreaterThanOrEqual(0);
    expect(noopIdx).toBeLessThan(submit.indexOf('validateForm()'));
    expect(noopIdx).toBeLessThan(submit.indexOf('apiFetch(url'));
    expect(submit).toContain("showToast('未作任何修改', 'info')");
    expect(submit).toContain('closeSubscriptionModal()');
    // 有修改仍走原 PUT/POST
    expect(submit).toContain("const method = id ? 'PUT' : 'POST'");
    expect(submit).toContain('buildSubscriptionFormPayload(id)');
  });
});

// ── 版本號 ──────────────────────────────────────────────────────────
describe('版本號', () => {
  it('adminPage build version 兩處與 src/version.js 一致', () => {
    const version = VERSION;
    expect(countOccurrences(admin, version)).toBe(2);
    expect(admin).toContain(`<meta name="substracker-build" content="${version}">`);
    expect(admin).toContain(`页面版本 ${version}`);
  });
});
