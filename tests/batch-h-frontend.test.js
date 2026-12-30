// Batch H 前端測試（v03.06.03：批量彈窗 combobox、周期欄、提醒規則多選）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import adminPageHtml from '../src/views/adminPage.html';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';

function readView() {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', 'adminPage.html'), 'utf8');
  } catch (_) { return adminPageHtml; }
}
const html = readView();
const bulk = html.slice(html.indexOf('id="bulkUpdateModal"'), html.indexOf('id="bulkImportModal"') > 0 ? html.indexOf('Excel 批量录入模态框') : undefined);

describe('Batch H 版本', () => {
  it('VERSION 3.6.13、TABLE_EDIT_PROTOCOL 不變', () => {
    expect(VERSION).toBe('3.6.13');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(html).toContain('content="3.6.13"');
  });
});

describe('Batch H 需求3 批量三欄 combobox', () => {
  it('訂閱類型/分類標籤/使用人有下拉容器且綁定基礎資料庫選單', () => {
    for (const id of ['bulkCustomTypeDropdown', 'bulkCategoryDropdown', 'bulkUsersDropdown']) {
      expect(bulk).toContain(`id="${id}"`);
    }
    expect(html).toContain("initCustomDropdown('bulkCustomType', 'bulkCustomTypeDropdown', 'subscriptionTypes')");
    expect(html).toContain("initCustomDropdown('bulkCategory', 'bulkCategoryDropdown', 'categories')");
    expect(html).toContain("initCustomDropdown('bulkUsers', 'bulkUsersDropdown', 'users')");
  });
});

describe('Batch H 需求4 周期欄', () => {
  it('周期數值+單位+預設按鈕，啟用勾選才套用並展開 periodValue/periodUnit', () => {
    expect(bulk).toContain('data-field="period"');
    expect(bulk).toContain('id="bulkPeriodValue"');
    expect(bulk).toContain('id="bulkPeriodUnit"');
    for (const u of ['single', 'day', 'month', 'year']) expect(bulk).toContain(`value="${u}"`);
    expect(bulk).toContain('bulk-period-preset');
    expect(html).toContain("Object.assign(changes, getBulkFieldValue('period'))");
    expect(html).toContain('周期数值必须为大于 0 的整数');
  });
});

describe('Batch H 需求4 提醒規則多選', () => {
  it('點擊輸入框彈出選項，默認勾選與添加新訂閱一致（1天+當天勾選，7/3天不勾）', () => {
    expect(bulk).toContain('id="bulkReminderRulesDropdown"');
    expect(bulk).toContain('readonly');
    expect(html).toContain("label:'提前7天'");
    expect(html).toContain("label:'提前3天'");
    expect(html).toContain("label:'提前1天'");
    expect(html).toContain("label:'到期当天'");
    expect(html).toMatch(/before7d[\s\S]{0,120}defaultChecked:false/);
    expect(html).toMatch(/before3d[\s\S]{0,120}defaultChecked:false/);
    expect(html).toMatch(/before1d[\s\S]{0,120}defaultChecked:true/);
    expect(html).toMatch(/onExpiry[\s\S]{0,120}defaultChecked:true/);
    expect(html).toContain('bulk-reminder-option');
    expect(html).toContain('getBulkReminderRules()');
  });
});
