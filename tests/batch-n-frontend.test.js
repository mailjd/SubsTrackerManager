// Batch N 前端測試（v03.06.15 十二項 UI）
import { describe, it, expect } from 'vitest';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import database from '../src/views/databasePage.html';
import notify from '../src/views/notifyLogsPage.html';
import dashboard from '../src/views/dashboardPage.html';
import history from '../src/views/historyPage.html';
import theme from '../src/views/theme-resources.html';
import packageJson from '../package.json';
import deployYml from '../.github/workflows/deploy.yml?raw';
import readmeMd from '../README.md?raw';
import migration0011 from '../migrations/0011_menu_option_strikethrough.sql?raw';
import setupKv from '../scripts/setup-kv.cjs?raw';

describe('Batch N 版本與發布邊界', () => {
  it('VERSION 3.6.15 三處同步、顯示 v03.06.15、TABLE_EDIT_PROTOCOL=2', () => {
    expect(VERSION).toBe('3.6.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
    expect(packageJson.version).toBe('3.6.15');
    expect(admin).toContain("padStart(2,'0')"); // footer 顯示 v03.06.15
  });
  it('deploy.yml 停用 push、README 無版本記錄、migration 0011 additive', () => {
    expect(deployYml).toContain('workflow_dispatch');
    expect(deployYml).not.toMatch(/^\s+push:/m);
    expect(readmeMd).not.toContain('3.6.15');
    expect(migration0011).toContain('ADD COLUMN strikethrough');
    expect(migration0011).not.toMatch(/DROP TABLE|DROP COLUMN/i);
    expect(setupKv).toContain('0011_menu_option_strikethrough.sql');
  });
});

describe('Batch N 需求3/4 通知歷史摺疊與渠道', () => {
  it('按工具統計默認摺疊、可切換', () => {
    expect(notify).toContain('id="toolStatsToggle"');
    expect(notify).toContain('id="toolStatsBody" class="hidden"');
    expect(notify).toContain('aria-expanded="false"');
  });
  it('渠道篩選只列啟用渠道（renderChannelFilterOptions）', () => {
    expect(notify).toContain('renderChannelFilterOptions');
    expect(notify).toContain('enabledChannels');
    expect(notify).not.toContain('<option value="dingtalk">');
  });
  it('拆分行以 subName 顯示', () => {
    expect(notify).toContain('l.subName || subNameMap[l.subId]');
  });
});

describe('Batch N 需求5/6/7 基礎資料庫', () => {
  it('空格雙擊新增、空值取消、重名提示', () => {
    expect(database).toContain('basic-empty-cell');
    expect(database).toContain('beginBasicEmptyAdd');
    expect(database).toContain('不重複新增');
    expect(database).toContain('appendedEmpty');
  });
  it('使用人刪除線右擊選單標記/取消標記與顯示', () => {
    expect(database).toContain("addEventListener('contextmenu'");
    expect(database).toContain('openBasicUserContextMenu');
    expect(database).toContain('basicUserContextMenu');
    expect(database).toContain('data-basic-strikethrough');
    expect(database).toContain('標記刪除線');
    expect(database).toContain('取消標記刪除線');
    expect(database).not.toContain("'unstrike'");
    expect(database).toContain('line-through');
    expect(database).toContain("'/api/menu-options/strikethrough'");
  });
  it('全部類別無最後修改時間、個別顯示', () => {
    expect(database).toContain("['seq', ...BASIC_MENU_GROUPS.map((g) => g.key)]");
    expect(database).toContain("['seq', filterGroup, 'updatedAt', 'actions']");
  });
  it('導出/導入刪除線第二表', () => {
    expect(database).toContain('刪除線使用人');
    expect(database).toContain('basicMenuImportStrikethrough');
  });
  it('新增訂閱下拉不加載被標記人員、編輯 baseline 保留、批量/表格一致', () => {
    expect(admin).toContain('strikethroughUsers');
    expect(admin).toContain('baselineUsers');
    expect(admin).toContain('!strikethroughUsers.has(item) || baseline.has(item)');
    expect(admin).toContain('tableMenuValues(def, initial)');
  });
});

describe('Batch N 需求8/9/10 歷史與儀表板', () => {
  it('訂閱歷史 SuperAdmin 編輯彈窗/刪除確認/Admin 只讀', () => {
    expect(history).toContain('id="ledgerEditModal"');
    expect(history).toContain('ledger-row-edit');
    expect(history).toContain('確定刪除此條訂閱歷史記錄嗎');
    expect(history).toContain('Admin 只讀');
  });
  it('儀表板任務歷史兼容原始欄位並顯示明細', () => {
    expect(dashboard).toContain('item.lastRunAt || item.startedAt');
    expect(dashboard).toContain('item.sentCount');
    expect(dashboard).toContain('自动续订');
  });
  it('儀表板任務歷史狀態顏色區分（深淺色）', () => {
    expect(dashboard).toContain('sched-status-success');
    expect(dashboard).toContain('sched-status-skipped');
    expect(dashboard).toContain('sched-status-error');
    expect(dashboard).toContain('sched-status-idle');
    expect(dashboard).toContain('html.dark .sched-status-success');
    expect(dashboard).toContain("item.status === 'error' ? 'error'");
  });
  it('所有模塊摺疊按鈕+localStorage 持久化、默認展開', () => {
    const targets = [...dashboard.matchAll(/data-dash-target="([^"]+)"/g)].map((m) => m[1]);
    expect(targets.sort()).toEqual([
      'expenseByName', 'expenseByType', 'recentPayments', 'schedulerStatus',
      'schedulerStatusHistory', 'statsGrid', 'upcomingRenewals'
    ]);
    expect(dashboard).toContain('dashboardCollapseV1');
    expect(dashboard).toContain('localStorage.setItem(KEY');
  });
});

describe('Batch N 需求11/12 勾選欄與拖選', () => {
  it('原始模式勾選欄 44px 同表格模式', () => {
    expect(admin).toContain('original-select-col');
    expect(admin).toContain('width:44px !important');
    expect(admin).toContain('.excel-select-col { min-width:44px; width:44px;');
  });
  it('共用拖選邏輯三處使用（帳號庫/原始/表格）', () => {
    expect(theme).toContain('window.createDragCheckboxSelect');
    expect(database).toContain('window.createDragCheckboxSelect({');
    expect(admin).toContain('#subscriptionsBody .subscription-select, #subscriptionsExcelBody .subscription-select');
    expect(admin).toContain('isSuppressingClick');
  });
});

describe('Batch N 需求13 分頁列+橫滑條一起常駐', () => {
  it('共用 sticky 滑條引擎覆蓋全工具主表', () => {
    expect(theme).toContain('window.initStickyTableBars');
    for (const sel of [
      '#subscriptionsOriginalView .overflow-x-auto', '.subscription-excel-scroll',
      '#basicMenuTable', '#accountsTable', '#historyTable', '#notifyLogsTable'
    ]) expect(theme).toContain(sel);
  });
  it('滑條與分頁列同框吸附、雙向同步、無溢出隱藏、離窗隱藏', () => {
    expect(theme).toContain('.table-sticky-bar');
    expect(theme).toContain('position: sticky; bottom: 0; z-index: 39');
    expect(theme).toContain('bar.style.bottom = paginationHeight');
    expect(theme).toContain("proxy.addEventListener('scroll'");
    expect(theme).toContain("scrollEl.addEventListener('scroll'");
    expect(theme).toContain('scrollEl.scrollWidth > scrollEl.clientWidth + 1');
    expect(theme).toContain('IntersectionObserver');
    expect(theme).toContain('.sticky-pagination {');
  });
});
