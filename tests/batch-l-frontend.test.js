// Batch L 前端測試（v03.06.07：頁寬一致、統一表頭、基礎資料庫序號/操作欄/
// 雙擊編輯/批量編輯、通知歷史刪除 UI）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import adminPageHtml from '../src/views/adminPage.html';
import themeResourcesHtml from '../src/views/theme-resources.html';
import dashboardPageHtml from '../src/views/dashboardPage.html';
import historyPageHtml from '../src/views/historyPage.html';
import configPageHtml from '../src/views/configPage.html';
import notifyLogsPageHtml from '../src/views/notifyLogsPage.html';
import databasePageHtml from '../src/views/databasePage.html';

function readView(name, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', name), 'utf8');
  } catch (_) { return imported; }
}
const theme = readView('theme-resources.html', themeResourcesHtml);
const admin = readView('adminPage.html', adminPageHtml);
const dashboard = readView('dashboardPage.html', dashboardPageHtml);
const history = readView('historyPage.html', historyPageHtml);
const config = readView('configPage.html', configPageHtml);
const notify = readView('notifyLogsPage.html', notifyLogsPageHtml);
const database = readView('databasePage.html', databasePageHtml);

describe('Batch L 版本', () => {
  it('VERSION 3.6.15、TABLE_EDIT_PROTOCOL 不變、adminPage 標記同步', () => {
    expect(VERSION).toBe('3.6.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
  });
});

describe('Batch L 需求1 頁面寬度一致', () => {
  it('儀表板/訂閱歷史/系統設定/通知歷史與訂閱記錄、Database 同用 app-content-shell', () => {
    const shell = '<div data-app-content class="app-content-shell px-4 sm:px-6 lg:px-8 py-8">';
    expect(admin).toContain(shell);
    expect(dashboard).toContain(shell);
    expect(history).toContain(shell);
    expect(config).toContain(shell);
    expect(notify).toContain(shell);
    expect(database).toContain('data-app-content class="app-content-shell px-4 sm:px-6 lg:px-8');
    // 舊窄寬容器已移除（nav 的 max-w-7xl 由 theme nav 規則覆蓋，不在此列）
    expect(dashboard).not.toContain('max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8');
    expect(history).not.toContain('max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8');
    expect(config).not.toContain('max-w-4xl mx-auto');
    expect(notify).not.toContain('max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8');
    expect(theme).toContain('.app-content-shell');
    expect(theme).toContain('max-width: 1760px');
  });
});

describe('Batch L 需求2 統一表頭核對清單', () => {
  it('通用引擎：拖動重排/雙擊排序/多值篩選/欄寬/持久化', () => {
    expect(theme).toContain('window.initUnifiedTableHeaders');
    expect(theme).toContain("addEventListener('dragstart'");
    expect(theme).toContain("addEventListener('dblclick'");
    expect(theme).toContain('uth-filter-value');
    expect(theme).toContain('uth-resize-grip');
    expect(theme).toContain("'unifiedTable:' + key");
    expect(theme).toContain('window.resetUnifiedTableFilters');
  });
  it('逐表接入：訂閱歷史、通知歷史、訂閱記錄原始模式；固定欄與例外', () => {
    expect(history).toContain("initUnifiedTableHeaders('historyTable'");
    expect(history).toContain('historyClearHeaderFiltersBtn');
    expect(notify).toContain("initUnifiedTableHeaders('notifyLogsTable'");
    expect(notify).toContain("fixedLeft: ['select']");
    expect(notify).toContain("fixedRight: ['actions']");
    expect(notify).toContain("noFilter: ['detail']"); // 詳情自由文字不做多值篩選
    expect(admin).toContain("initUnifiedTableHeaders('subscriptionsOriginalTable'");
    expect(admin).toContain("fixedLeft: ['select']");
    expect(admin).toContain("fixedRight: ['actions']");
  });
  it('既有全功能表保留：訂閱記錄 Excel 表、基礎資料庫、帳號庫', () => {
    expect(admin).toContain('subscription-header-filter');
    expect(admin).toContain('headerDragStart');
    expect(database).toContain('function openBasicSortMenu(btn)');
    expect(database).toContain('dbTableSortMenu');
    // 帳號庫欄寬只套 th/td，唔可誤設表頭按鈕/調寬把手（把手會遮住下拉按鈕）
    expect(database).toContain('th[data-col="${id}"],td[data-col="${id}"]');
  });
  it('不適用表：儀表板/系統設定無表格（排行榜/清單為 div 展示）', () => {
    expect(dashboard).not.toContain('<table');
    expect(config).not.toContain('<table');
  });
});

describe('Batch L 需求3/4/5 基礎資料庫', () => {
  it('序號欄固定最左、不參與拖動/排序/篩選，跟隨顯示行序編號', () => {
    const thead = database.slice(database.indexOf('id="basicMenuTable"'));
    expect(thead.indexOf('data-basic-col="seq"')).toBeLessThan(thead.indexOf('data-basic-col="users"'));
    expect(database).toContain("{ id: 'seq', label: '序號', width: 64 }");
    expect(database).toContain("c.id !== 'actions' && c.id !== 'seq'");
    expect(database).toContain("order: ['seq', ...BASIC_DATA_COLS, 'actions']");
    expect(database).toContain("data-basic-col=\"seq\" data-label=\"序號\"");
    expect(database).toContain('formatBasicSeq(++basicSeqCounter)'); // v03.06.15 已標記行留空、未標記連續
    expect(database).toContain("String(n).padStart(3, '0')"); // 序號 3 字元 001/002……999
  });
  it('操作欄：全部類別不顯示、個別類別顯示編輯/刪除；無上移/下移/改名', () => {
    expect(database).toContain("if (filterGroup !== 'all' && row.cells[filterGroup]) {"); // 全部類別不顯示操作欄
    expect(database).toContain("actionBtn('edit', '編輯'");
    expect(database).toContain("actionBtn('delete', '刪除'");
    expect(database).not.toContain("actionBtn('move-up'");
    expect(database).not.toContain("actionBtn('move-down'");
    expect(database).not.toContain("actionBtn('rename'");
    // 個別類別單欄聚焦：只顯示該類別欄+序號/最後修改/操作
    expect(database).toContain("['seq', filterGroup, 'updatedAt', 'actions']");
    expect(database).toContain("['seq', ...BASIC_MENU_GROUPS.map((g) => g.key)]"); // v03.06.15 需求7 全部類別無最後修改時間
  });
  it('雙擊編輯兩視圖適用：值格可編輯、空格雙擊新增、空值刪除、異動確認', () => {
    expect(database).toContain('basic-value-cell');
    expect(database).toContain("event.target.closest('td.basic-value-cell')");
    expect(database).toContain('beginBasicInlineEdit(td)');
    expect(database).toContain('空值刪除');
    expect(database).toContain('basic-empty-cell'); // v03.06.15 需求5 空格雙擊新增
    expect(database).toContain("'/api/menu-options/batch-edit'");
  });
  it('批量編輯模式兩視圖適用：按鈕/統一保存/取消、彙總確認', () => {
    expect(database).toContain('id="basicBatchEditBtn"');
    expect(database).toContain('批量編輯');
    expect(database).toContain('id="basicBatchSaveBtn"');
    expect(database).toContain('統一保存');
    expect(database).toContain('id="basicBatchCancelBtn"');
    expect(database).toContain('basic-batch-input');
    expect(database).toContain('collectBasicBatchChanges');
    expect(database).toContain('確定統一保存以下');
  });
  it('純邏輯：basicInlineChange / collectBasicBatchChanges', () => {
    const start = database.indexOf('// ── v03.06.07 需求5');
    const code = database.slice(start, database.indexOf('function updateBasicBatchUi', start));
    const labels = { users: '使用人', subscriptionNames: '訂閱名稱' };
    const { basicInlineChange, collectBasicBatchChanges } = new Function(
      'basicMenuGroupLabel', code + '\nreturn { basicInlineChange, collectBasicBatchChanges };'
    )((g) => labels[g] || g);
    expect(basicInlineChange('users', '阿華', '阿華')).toBeNull();
    expect(basicInlineChange('users', '阿華', '  ')).toEqual(
      { group: 'users', oldName: '阿華', newName: '', action: 'delete' });
    expect(basicInlineChange('users', '阿華', ' 阿明 ')).toEqual(
      { group: 'users', oldName: '阿華', newName: '阿明', action: 'rename' });
    const collected = collectBasicBatchChanges([
      { group: 'users', oldName: '阿華', newName: '阿明' },
      { group: 'subscriptionNames', oldName: 'Netflix', newName: '' },
      { group: 'users', oldName: '小明', newName: '小明' }
    ]);
    expect(collected.total).toBe(2);
    expect(collected.byGroup.users).toEqual([{ oldName: '阿華', newName: '阿明' }]);
    expect(collected.byGroup.subscriptionNames).toEqual([{ oldName: 'Netflix', newName: '' }]);
    expect(collected.summary.join('\n')).toContain('刪除');
  });
});

describe('Batch L 需求6 通知歷史刪除 UI', () => {
  it('勾選/全選/批量移除/重置記錄/單獨移除 + 確認彈窗', () => {
    expect(notify).toContain('id="notifySelectAll"');
    expect(notify).toContain('notify-row-select');
    expect(notify).toContain('id="notifyBulkDeleteBtn"');
    expect(notify).toContain('批量移除');
    expect(notify).toContain('id="notifyResetBtn"');
    expect(notify).toContain('重置記錄');
    expect(notify).toContain('notify-row-delete');
    expect(notify).toContain("ApiClient.delete('/api/notification-logs', { keys })");
    expect(notify).toContain("ApiClient.post('/api/notification-logs/reset', { confirm: true })");
    // 重置二次確認
    expect(notify).toContain('再次確認');
  });
});
