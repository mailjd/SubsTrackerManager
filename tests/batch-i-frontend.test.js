// Batch I 前端測試（v03.06.04：公/私選單、狀態欄、Admin 只讀、訂閱停用提示/勾選新增）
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

describe('Batch I 版本', () => {
  it('VERSION 3.6.11、TABLE_EDIT_PROTOCOL 不變、adminPage 標記同步', () => {
    expect(VERSION).toBe('3.6.11');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.11"');
  });
});

describe('Batch I 需求7/8 公/私與狀態選單', () => {
  it('狀態欄表頭與 COLS 定義（可排序/篩選/編輯）', () => {
    expect(db).toContain('<th data-col="status"');
    expect(db).toContain("{id:'status',label:'状态',editable:true,sortable:true,width:100}");
    expect(db).toContain("'accountSerial', 'ownership', 'status', 'account'");
  });
  it('點擊選單兩項、雙擊狀態切換、選單值驗證', () => {
    expect(db).toContain("const CHOICE_COLS={ownership:['公司','个人'],status:['生效','停用']}");
    expect(db).toContain('function openChoiceMenu(td)');
    expect(db).toContain("stageValue(key,'status',effectiveValue(key,'status')==='停用'?'生效':'停用')");
    expect(db).toContain("if(CHOICE_COLS[col]&&!CHOICE_COLS[col].includes(String(value??'').trim()))return;");
  });
  it('狀態 badge、保存 payload、導入/模板狀態欄', () => {
    expect(db).toContain('data-col="status"');
    expect(db).toContain("status:Object.prototype.hasOwnProperty.call(row,'status')?row.status:(item.status||'生效')");
    expect(db).toContain("status: ['状态', '狀態', 'status']");
    expect(db).toContain("status:'状态'");
    expect(db).toContain('id="accountStatus"');
  });
});

describe('Batch I 需求9 Admin 只讀前端', () => {
  it('寫入口隱藏、儲存格不可編輯、操作欄只讀、表格段停用保存/批量刪除', () => {
    expect(db).toContain('window.__accountDbReadOnly = !superAdminState.unlocked;');
    expect(db).toContain("['addAccountBtn', 'openAccountImportBtn', 'downloadAccountTemplateBtn', 'exportAccountsBtn', 'managePasswordCategoriesBtn']");
    expect(db).toContain("const editableAttr = writable ? ' data-editable=\"1\"' : '';");
    expect(db).toContain('只读</span>');
    expect(db).toContain('function isReadOnly(){return window.__accountDbReadOnly!==false;}');
    expect(db).toContain('if(save)save.disabled=ro||!has;');
    expect(db).toContain('if(del)del.disabled=ro||selectedAccounts.size===0;');
  });
});

describe('Batch I 需求10 訂閱停用提示與勾選新增', () => {
  it('停用警告 confirm 可繼續、不存在提示勾選、保存前確認', () => {
    expect(admin).toContain('function checkAccountDatabaseStatus(isCommit)');
    expect(admin).toContain('function confirmAccountDatabaseBeforeCreate()');
    expect(admin).toContain('該帳號在帳號庫已停用');
    expect(admin).toContain('帳號庫不存在此帳號');
    expect(admin).toContain('同時新增到帳號庫');
    expect(admin).toContain('id="accountDbHint"');
    expect(admin).toContain('if (!id && !confirmAccountDatabaseBeforeCreate())');
    expect(admin).toContain("found.status === '停用'");
  });
});
