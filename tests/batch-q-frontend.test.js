// Batch Q 前端測試（v03.06.14 五項）
import { describe, it, expect } from 'vitest';
import { VERSION, DISPLAY_VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import database from '../src/views/databasePage.html';
import history from '../src/views/historyPage.html';
import theme from '../src/views/theme-resources.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

describe('Batch Q 版本', () => {
  it('3.6.14 三處同步，顯示 v03.06.14', () => {
    expect(VERSION).toBe('3.6.14');
    expect(DISPLAY_VERSION).toBe('v03.06.14');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.14"');
    expect(packageJson.version).toBe('3.6.14');
    expect(readmeMd).not.toContain('3.6.14');
  });
});

describe('需求1 批量新增逗號切分', () => {
  it('中英文逗號切分、去空白去重、提示數量', () => {
    expect(database).toContain('parseBasicBatchAddNames');
    expect(database).toContain('split(/[,，]/)');
    expect(database).toContain('names: toAdd');
    expect(database).toContain('跳過已存在');
    expect(database).toContain('批量新增以逗號分隔');
  });
});

describe('需求2 點空白取消單格選取', () => {
  it('訂閱表格 + 帳號庫都有空白點擊取消，互動元素不誤取消', () => {
    expect(admin).toContain('isBlankClickForCellSelection');
    expect(admin).toContain('clearCellSelection();');
    expect(database).toContain("cellRange=null;cellAnchor=null;applyCellSelection();");
    for (const html of [admin, database]) {
      expect(html).toContain("closest('button,input,select,textarea,a,label,summary");
    }
  });
});

describe('需求3/4 停用重新激活 / 新號勾選門禁', () => {
  it('提示文案、勾選切換、保存 disable', () => {
    expect(admin).toContain('重新激活生效（Database · 账号数据库）');
    expect(admin).toContain('確認新號並勾選「同時新增到帳號庫」');
    expect(admin).toContain('取消 = 返回添加頁面（未勾選前保存保持停用）');
    expect(admin).toContain('function updateSubscriptionSaveGate()');
    expect(admin).toContain("id=\"subscriptionSaveBtn\"");
    expect(admin).toContain('saveBtn.disabled = blocked');
    expect(admin).toContain('if (!confirmAccountDatabaseBeforeCreate())');
    expect(admin).toContain('停用账号已重新激活生效');
  });
});

describe('需求5 dirty 保存醒目提示', () => {
  it('共用樣式 + 四個保存面接線，還原取消', () => {
    expect(theme).toContain('.save-dirty-attention');
    // v03.06.14 需求1：dirty 只改配色，無脈動/放大/改形狀
    expect(theme).not.toContain('@keyframes save-dirty-pulse');
    expect(admin).toContain("save.classList.toggle('save-dirty-attention', has)");
    expect(database).toContain("save.classList.toggle('save-dirty-attention',!ro&&has)");
    expect(database).toContain("saveBtn.classList.toggle('save-dirty-attention', dirty)");
    expect(history).toContain("btn.classList.toggle('save-dirty-attention'");
    // 改回原值取消：dirty 以 base/原值比較
    expect(admin).toContain('refreshActiveEditorDirty');
    expect(database).toContain('editorDirtyVsBase');
    expect(history).toContain('ledgerEditSnapshot() !== ledgerEditInitial');
  });
});
