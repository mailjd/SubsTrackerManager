// Batch S 前端測試（v03.06.15 保存鍵默認與取消同色，dirty 先橙紅）
import { describe, it, expect } from 'vitest';
import { VERSION, DISPLAY_VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import database from '../src/views/databasePage.html';
import history from '../src/views/historyPage.html';
import theme from '../src/views/theme-resources.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

function btnClass(html, id) {
  const m = html.match(new RegExp('id="' + id + '"[^>]*class="([^"]*)"')) ||
    html.match(new RegExp('class="([^"]*)"[^>]*id="' + id + '"'));
  return m ? m[1] : '';
}
// 配色相關 class（底色/文字/邊框/hover/disabled）
function colorClasses(cls) {
  return cls.split(/\s+/).filter((c) =>
    /^(bg-|text-(gray|white)|border|hover:bg-|disabled:bg-|disabled:text-)/.test(c)).sort();
}

describe('Batch S 版本', () => {
  it('3.6.15 三處同步，顯示 v03.06.15', () => {
    expect(VERSION).toBe('3.6.15');
    expect(DISPLAY_VERSION).toBe('v03.06.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
    expect(packageJson.version).toBe('3.6.15');
    expect(readmeMd).not.toContain('3.6.15');
  });
});

describe('保存鍵默認配色 = 取消鍵（四面）', () => {
  const pairs = [
    ['訂閱表格', admin, 'saveTableEditsBtn', 'cancelTableEditsBtn'],
    ['帳號庫', database, 'saveDatabaseTableEditsBtn', 'cancelDatabaseTableEditsBtn'],
    ['基礎批量', database, 'basicBatchSaveBtn', 'basicBatchCancelBtn'],
    ['訂閱歷史彈窗', history, 'ledgerEditSaveBtn', 'ledgerEditCancelBtn'],
  ];
  for (const [name, html, saveId, cancelId] of pairs) {
    it(name + '：保存與取消配色 class 一致，無綠/紫原版配色', () => {
      const save = btnClass(html, saveId);
      const cancel = btnClass(html, cancelId);
      expect(save).toBeTruthy();
      expect(cancel).toBeTruthy();
      // 保存可多 disabled:cursor-not-allowed（非配色），其餘配色須與取消相同
      expect(colorClasses(save)).toEqual(colorClasses(cancel));
      expect(save).not.toMatch(/emerald|green-600|btn-primary|text-white/);
    });
  }
  it('dirty 橙紅 class 保留，四面接線不變（與原值不一致先加）', () => {
    expect(theme).toContain('linear-gradient(135deg, #f97316 0%, #dc2626 100%)');
    expect(admin).toContain("save.classList.toggle('save-dirty-attention', has)");
    expect(database).toContain("save.classList.toggle('save-dirty-attention',!ro&&has)");
    expect(database).toContain("saveBtn.classList.toggle('save-dirty-attention', dirty)");
    expect(history).toContain("btn.classList.toggle('save-dirty-attention'");
    expect(history).toContain('ledgerEditSnapshot() !== ledgerEditInitial');
  });
});
