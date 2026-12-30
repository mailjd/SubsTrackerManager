// Batch M 前端測試（v03.06.08：工具密碼分類 UI、拖動勾選、序號升序預設、
// 模式篩選獨立、原始模式全數據表頭篩選、選取樣式統一、唯一帳號、
// 通知統計分類/下拉去重、渠道摺疊、頂欄置頂、分頁列吸附）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';

import adminPageHtml from '../src/views/adminPage.html';
import themeResourcesHtml from '../src/views/theme-resources.html';
import historyPageHtml from '../src/views/historyPage.html';
import configPageHtml from '../src/views/configPage.html';
import notifyLogsPageHtml from '../src/views/notifyLogsPage.html';
import databasePageHtml from '../src/views/databasePage.html';
import packageJson from '../package.json';
import deployYml from '../.github/workflows/deploy.yml?raw';
import readmeMd from '../README.md?raw';
import migration0010 from '../migrations/0010_account_credential_categories.sql?raw';
import setupKv from '../scripts/setup-kv.cjs?raw';

function readView(name, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', name), 'utf8');
  } catch (_) { return imported; }
}
const theme = readView('theme-resources.html', themeResourcesHtml);
const admin = readView('adminPage.html', adminPageHtml);
const database = readView('databasePage.html', databasePageHtml);
const config = readView('configPage.html', configPageHtml);
const notify = readView('notifyLogsPage.html', notifyLogsPageHtml);
const history = readView('historyPage.html', historyPageHtml);

describe('Batch M 版本與發布邊界', () => {
  it('VERSION 3.6.11 三處同步、TABLE_EDIT_PROTOCOL=2', () => {
    expect(VERSION).toBe('3.6.11');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.11"');
    expect(packageJson.version).toBe('3.6.11');
  });
  it('deploy.yml 只 workflow_dispatch、README 無版本記錄、migration 0010 additive', () => {
    const deploy = deployYml;
    expect(deploy).toContain('workflow_dispatch');
    expect(deploy).not.toMatch(/^\s+push:/m);
    expect(readmeMd).not.toContain('3.6.11');
    const migration = migration0010;
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS account_credential_categories');
    expect(migration).not.toMatch(/DROP TABLE|ALTER TABLE/i);
    expect(setupKv).toContain('account_credential_categories');
  });
});

describe('Batch M 需求1 工具密碼分類 UI', () => {
  it('管理按鈕/modal、表單動態欄、表格動態欄、刪除二次確認', () => {
    expect(database).toContain('id="managePasswordCategoriesBtn"');
    expect(database).toContain('id="passwordCategoryModal"');
    expect(database).toContain('id="toolPasswordFields"');
    expect(database).toContain('id="addToolCategoryBtn"');
    expect(database).toContain('data-tool-password-input');
    expect(database).toContain('__setAccountToolColumns');
    expect(database).toContain('CATEGORY_IN_USE');
    expect(database).toContain('force: true');
    expect(database).toContain('toolPasswords');
  });
});

describe('Batch M 需求2/3 拖動勾選與序號升序', () => {
  it('拖選以第一框狀態為準、Admin 只讀禁用、抑制拖後 click', () => {
    // v03.06.11 需求12：改用共用拖選邏輯（theme-resources）
    expect(database).toContain('window.createDragCheckboxSelect({');
    expect(database).toContain('enabled:()=>!isReadOnly()');
    expect(database).toContain('accountDragSelect.isSuppressingClick()');
    expect(theme).toContain('drag = { checked: !opts.isSelected(key) }');
  });
  it('預設序號升序、layout 版本化 V2 遷移舊預設、自訂保留', () => {
    expect(database).toContain('databaseTableLayoutV2');
    expect(database).toContain('databaseTableLayoutV1');
    expect(database).toContain("sort:{column:'accountSerial',direction:'asc'}");
    expect(database).toContain("legacy.sort?.column==='updatedAt'&&legacy.sort?.direction==='desc'");
  });
});

describe('Batch M 需求4/5/7 訂閱模式篩選、原始全數據、唯一帳號', () => {
  it('模式篩選獨立持久化，切換保存/還原', () => {
    expect(admin).toContain('subscriptionModeFiltersV1');
    expect(admin).toContain('captureModeFilterState(subscriptionViewMode)');
    expect(admin).toContain('applyModeFilterState(nextMode)');
  });
  it('原始表頭 dataMode 全數據 facet + 狀態回呼分頁前套用', () => {
    expect(admin).toContain('dataMode: true');
    expect(admin).toContain('__originalFacetValues');
    expect(theme).toContain('dataMode');
    expect(theme).toContain('getUnifiedTableState');
  });
  it('唯一帳號勾選在「选择当前筛选」左邊', () => {
    const uniqueAt = admin.indexOf('id="uniqueAccountToggle"');
    const selectAllAt = admin.indexOf('id="selectAllFiltered"');
    expect(uniqueAt).toBeGreaterThan(-1);
    expect(uniqueAt).toBeLessThan(selectAllAt);
    expect(admin).toContain('唯一帳號');
  });
  it('dedupeUniqueAccount：同名同帳號留開始日期最新，其次最後修改', () => {
    const start = admin.indexOf('function dedupeUniqueAccount');
    const end = admin.indexOf('window.__dedupeUniqueAccount');
    expect(start).toBeGreaterThan(-1);
    // eslint-disable-next-line no-new-func
    const dedupe = new Function(`${admin.slice(start, end)}; return dedupeUniqueAccount;`)();
    const list = [
      { id: 'old', name: 'ChatGPT', account: 'a@x', startDate: '2026-01-01', updatedAt: '2026-06-01' },
      { id: 'new', name: 'ChatGPT', account: 'a@x', startDate: '2026-03-01', updatedAt: '2026-03-02' },
      { id: 'other', name: 'ChatGPT', account: 'b@x', startDate: '2026-01-01' },
      { id: 'tie-old', name: 'LibTV', account: 'c@x', startDate: '2026-02-01', updatedAt: '2026-02-02' },
      { id: 'tie-new', name: 'LibTV', account: 'c@x', startDate: '2026-02-01', updatedAt: '2026-02-03' }
    ];
    expect(dedupe(list).map((s) => s.id)).toEqual(['new', 'other', 'tie-new']);
  });
});

describe('Batch M 需求6 選取樣式統一不爆白', () => {
  it('row-selected 深淺色與表格模式同色，原始模式不再用 bg-indigo-50 選取', () => {
    expect(theme).toContain('tbody tr.row-selected');
    expect(theme).toContain('#273449');
    expect(admin).toContain("' row-selected'");
    expect(admin).not.toContain("? ' bg-indigo-50'");
    expect(database).toContain('row-selected');
    expect(notify).toContain('row-selected');
  });
});

describe('Batch M 需求8/9 通知統計分類與下拉去重', () => {
  it('按工具統計卡 + 渠道 chips，下拉以名稱去重並傳 subName', () => {
    expect(notify).toContain('id="toolStats"');
    expect(notify).toContain('id="channelStats"');
    expect(notify).toContain('data-tool-stat');
    expect(notify).toContain('params.subName = subName');
    expect(notify).toContain('nameCounts');
    expect(notify).not.toContain('params.subId = subId');
  });
});

describe('Batch M 需求10 渠道摺疊', () => {
  it('11 渠道摺疊初始化、勾選自動展開、手動切換、已啟用徽章', () => {
    expect(config).toContain('initChannelCollapsibles');
    expect(config).toContain('config-section-collapsed'.replace('-collapsed', '.collapsed'));
    expect(config).toContain('setChannelCollapsed(channelSection(checkbox.value), !checkbox.checked)');
    expect(config).toContain('syncChannelBadges');
    const sections = config.match(/class="config-section"/g) || [];
    expect(sections).toHaveLength(11);
  });
});

describe('Batch M 需求11/12 頂欄置頂與分頁列吸附', () => {
  it('nav sticky top、全站分頁列 sticky bottom', () => {
    expect(theme).toContain('body > nav');
    expect(theme).toContain('position: sticky');
    expect(theme).toContain('.sticky-pagination');
    expect(admin).toContain('id="subscriptionPagination" class="subscription-pagination sticky-pagination');
    expect(database).toContain('sticky-pagination');
    expect(history).toContain('sticky-pagination');
  });
});
