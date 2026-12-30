// Batch R 前端測試（v03.06.15 兩項）
import { describe, it, expect } from 'vitest';
import { VERSION, DISPLAY_VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import database from '../src/views/databasePage.html';
import history from '../src/views/historyPage.html';
import notify from '../src/views/notifyLogsPage.html';
import dashboard from '../src/views/dashboardPage.html';
import theme from '../src/views/theme-resources.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

describe('Batch R 版本', () => {
  it('3.6.15 三處同步，顯示 v03.06.15', () => {
    expect(VERSION).toBe('3.6.15');
    expect(DISPLAY_VERSION).toBe('v03.06.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
    expect(packageJson.version).toBe('3.6.15');
    expect(readmeMd).not.toContain('3.6.15');
  });
});

describe('需求1 dirty 保存只改配色', () => {
  const rule = theme.match(/\.save-dirty-attention[^{]*\{([^}]*)\}/)?.[1] || '';
  it('橙紅配色保留', () => {
    expect(rule).toContain('linear-gradient(135deg, #f97316 0%, #dc2626 100%)');
    expect(rule).toContain('color: #ffffff');
  });
  it('大小/形狀/字體不變：無 font-size/padding/border-radius/border 寬度/transform/animation', () => {
    for (const prop of ['font-size', 'font-weight', 'padding', 'border-radius', 'transform', 'animation', 'width', 'height']) {
      expect(rule).not.toContain(prop);
    }
    expect(rule).not.toMatch(/(^|;)\s*border\s*:/);
    expect(theme).not.toContain('save-dirty-pulse');
  });
  it('四個保存面接線不變，還原/保存移除 class 恢復原版', () => {
    expect(admin).toContain("save.classList.toggle('save-dirty-attention', has)");
    expect(database).toContain("save.classList.toggle('save-dirty-attention',!ro&&has)");
    expect(database).toContain("saveBtn.classList.toggle('save-dirty-attention', dirty)");
    expect(history).toContain("btn.classList.toggle('save-dirty-attention'");
  });
});

describe('需求2 全表格框選多選', () => {
  it('共用引擎在 theme-resources，文件級委派覆蓋所有 table', () => {
    expect(theme).toContain('box-select-marquee');
    expect(theme).toContain('td.box-cell-selected');
    expect(theme).toContain("e.target.closest('table')");
    expect(theme).toContain('selectRect(drag.table');
    expect(theme).toContain('window.clearBoxCellSelection');
    expect(theme).toContain('window.getBoxSelectedCellCount');
  });
  it('表頭/互動元素不啟動框選（保留重排調寬/拖動勾選/雙擊編輯）', () => {
    expect(theme).toContain("e.target.closest('thead')");
    expect(theme).toContain("var INTERACTIVE = 'button,input,select,textarea,a,label,summary,details");
    expect(theme).toContain('e.altKey'); // Alt+拖動保留文字選取
  });
  it('點空白取消全部選擇、Esc 取消、Shift 擴展、Ctrl 加減選', () => {
    expect(theme).toContain('點空白取消全部選擇');
    expect(theme).toContain("if (e.key === 'Escape') clearSelection()");
    expect(theme).toContain('e.shiftKey && anchorCell');
    expect(theme).toContain('e.ctrlKey || e.metaKey');
  });
  it('複製 TSV；訂閱表格/帳號庫沿用原有範圍複製不重複', () => {
    expect(theme).toContain("join('\\t')");
    expect(theme).toContain("first.closest('.subscription-excel-table,#accountsTable')");
  });
  it('各頁主表存在（引擎自動覆蓋）；儀表板無表格', () => {
    expect(admin).toContain('id="subscriptionsOriginalTable"');
    expect(admin).toContain('subscription-excel-table');
    expect(database).toContain('id="basicMenuTable"');
    expect(database).toContain('id="accountsTable"');
    expect(history).toContain('id="historyTable"');
    expect(notify).toContain('id="notifyLogsTable"');
    expect(dashboard).not.toContain('<table');
  });
  it('框選放開抑制 click，避免誤觸單格選單/空白取消', () => {
    expect(theme).toContain('suppressClickUntil = Date.now() + 350');
  });
});
