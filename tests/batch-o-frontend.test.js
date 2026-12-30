// Batch O 前端測試（v03.06.15 三項）
import { describe, it, expect } from 'vitest';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import history from '../src/views/historyPage.html';
import database from '../src/views/databasePage.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

describe('Batch O 版本', () => {
  it('3.6.15 三處同步', () => {
    expect(VERSION).toBe('3.6.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
    expect(packageJson.version).toBe('3.6.15');
    expect(readmeMd).not.toContain('3.6.15');
  });
});
describe('需求1 顯示農曆勾選', () => {
  it('listShowLunar 已綁定 change（舊版處理函數從未綁定）', () => {
    expect(admin).toContain("listShowLunarEl.addEventListener('change', handleListLunarToggle)");
    expect(admin).toContain('function handleListLunarToggle()');
  });
  it('默認不勾選、新 key 持久化（舊 key 被舊默認自動寫 true）', () => {
    expect(admin).toContain("localStorage.getItem('showLunarV2') === 'true'");
    expect(admin).toContain("localStorage.setItem('showLunarV2', listShowLunar.checked)");
    expect(admin).not.toContain("localStorage.getItem('showLunar')");
    expect(admin).not.toContain('showLunar.checked = true; // 默认显示');
    expect(admin).not.toContain('listShowLunar.checked = true;');
  });
});
describe('需求2 新增訂閱默認', () => {
  it('HTML 默認到期重置、自動續訂不勾', () => {
    expect(admin).toContain('<option value="reset" selected>');
    expect(admin).not.toContain('<option value="cycle" selected>');
    expect(admin).not.toContain('id="autoRenew" checked');
  });
  it('新增表單初始值明確設置、顯示農曆不勾', () => {
    expect(admin).toContain("document.getElementById('subscriptionMode').value = 'reset';");
    expect(admin).toContain("document.getElementById('autoRenew').checked = false;");
    expect(admin).toContain("document.getElementById('showLunar').checked = false;");
  });
  it('模式切換聯動保留（cycle 勾、reset 不勾）', () => {
    expect(admin).toContain("autoRenewEl.checked = modeEl.value === 'cycle';");
  });
});
describe('需求3 歷史二級密碼遮蔽', () => {
  it('不再用原生 prompt 明文', () => {
    expect(history).not.toContain('prompt(');
  });
  it('同帳號庫彈窗：type=password、遮蔽、解鎖/取消', () => {
    expect(history).toContain('id="historySuperAdminModal"');
    expect(history).toContain('id="historySuperAdminPassword" type="password"');
    expect(database).toContain('id="superAdminPassword" type="password"');
    expect(history).toContain('placeholder="请输入 SuperAdmin 二级密码"');
    expect(history).toContain("ApiClient.post('/api/accounts/superadmin/unlock'");
    expect(history).toContain('closeHistorySuperAdminModal');
  });
});
