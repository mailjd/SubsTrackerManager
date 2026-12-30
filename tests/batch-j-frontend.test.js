// Batch J 前端測試（v03.06.05：基礎資料庫模板/導出/導入對比預覽/覆蓋警告、SuperAdmin 導出確認）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import databasePageHtml from '../src/views/databasePage.html';
import adminPageHtml from '../src/views/adminPage.html';

function readView(name, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', name), 'utf8');
  } catch (_) { return imported; }
}
const db = readView('databasePage.html', databasePageHtml);
const admin = readView('adminPage.html', adminPageHtml);

describe('Batch J 版本', () => {
  it('VERSION 3.6.10、TABLE_EDIT_PROTOCOL 不變、adminPage 標記同步', () => {
    expect(VERSION).toBe('3.6.10');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.10"');
  });
});

describe('Batch J 需求5 基礎資料庫模板/導出/導入', () => {
  it('工具列三按鈕與導入彈窗（檔案+粘貼+覆蓋勾選預設不勾）', () => {
    expect(db).toContain('id="basicMenuTemplateBtn"');
    expect(db).toContain('id="basicMenuExportBtn"');
    expect(db).toContain('id="basicMenuImportBtn"');
    expect(db).toContain('id="basicMenuImportModal"');
    expect(db).toContain('id="basicMenuImportFile"');
    expect(db).toContain('id="basicMenuImportPaste"');
    expect(db).toContain('<input id="basicMenuImportOverwrite" type="checkbox"');
    expect(db).not.toContain('id="basicMenuImportOverwrite" type="checkbox" checked');
    expect(db).toContain('導入檔未包含的既有選項會被刪除');
  });
  it('模板/導出五欄同格式、導出取完整 menus', () => {
    expect(db).toContain('function basicMenuColumns(menus)');
    expect(db).toContain("downloadBasicMenuWorkbook({}, 'SubsTracker_基礎資料庫導入模板.xlsx'");
    expect(db).toContain("api('/api/menu-options')");
    expect(db).toContain('已導出完整基礎資料庫');
  });
  it('對比預覽與套用分開、覆蓋勾選警告+套用再次確認', () => {
    expect(db).toContain("api('/api/menu-options/import-preview'");
    expect(db).toContain("api('/api/menu-options/import'");
    expect(db).toContain('confirmOverwrite: overwrite');
    expect(db).toContain('警告：覆蓋導入');
    expect(db).toContain('再次確認覆蓋導入');
    expect(db).toContain('新增 ');
    expect(db).toContain('跳過（已存在）');
    expect(db).toContain('刪除（覆蓋）');
  });
  it('導入解析：繁簡表頭別名、無表頭按五欄順序', () => {
    expect(db).toContain("users: ['使用人', 'users']");
    expect(db).toContain("subscriptionNames: ['訂閱名稱', '订阅名称'");
    expect(db).toContain('function parseBasicMenuTable(table)');
  });
});

describe('Batch J 需求6 SuperAdmin 導出全部數據', () => {
  it('導出按鈕預設隱藏、Admin 隱藏清單包含、二次確認寫明明文密碼', () => {
    expect(db).toContain('id="exportAccountsBtn"');
    expect(db).toContain("['addAccountBtn', 'openAccountImportBtn', 'downloadAccountTemplateBtn', 'exportAccountsBtn', 'managePasswordCategoriesBtn']");
    expect(db).toContain('導出 Excel 包含全部帳號的明文密碼');
    expect(db).toContain('再次確認：即將下載含明文密碼的完整帳號庫 Excel');
    expect(db).toContain("api('/api/accounts/export')");
  });
  it('導出欄位含全部帳號欄且表頭可再導入（別名對齊）', () => {
    expect(db).toContain("const headers = ['账号序号', '账号', '实名人', '账号类型', 'Tapnow密码', '即梦密码', '微信密码', 'QQ密码']");
    expect(db).toContain(".concat(exportCategories.map((c) => c.name + '密码'))");
    expect(db).toContain(".concat(['旧版密码', '公/私', '状态', '创建时间', '最後修改時間'])");
    expect(db).toContain("legacyPassword: ['密码', '旧版密码', 'password']");
  });
});
