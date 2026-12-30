// Batch P 前端測試（v03.06.14 需求2/3/4 + 開關）
import { describe, it, expect } from 'vitest';
import { VERSION, DISPLAY_VERSION, formatDisplayVersion, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import admin from '../src/views/adminPage.html';
import config from '../src/views/configPage.html';
import dashboard from '../src/views/dashboardPage.html';
import database from '../src/views/databasePage.html';
import history from '../src/views/historyPage.html';
import notifyLogs from '../src/views/notifyLogsPage.html';
import login from '../src/views/loginPage.html';
import theme from '../src/views/theme-resources.html';
import packageJson from '../package.json';
import readmeMd from '../README.md?raw';

describe('Batch P 版本', () => {
  it('3.6.14 三處同步，顯示 v03.06.14', () => {
    expect(VERSION).toBe('3.6.14');
    expect(DISPLAY_VERSION).toBe('v03.06.14');
    expect(formatDisplayVersion('3.6.9')).toBe('v03.06.09');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.14"');
    expect(packageJson.version).toBe('3.6.14');
    expect(readmeMd).not.toContain('3.6.14');
  });
});

describe('需求2 標題與時間之間版本號', () => {
  const pages = { admin, config, dashboard, history, notifyLogs };
  for (const [name, html] of Object.entries(pages)) {
    it(`${name} 版本徽章在標題後、時間前`, () => {
      const titleIdx = html.indexOf('订阅管理系统</span>');
      const badgeIdx = html.indexOf('app-version-badge');
      const timeIdx = html.indexOf('id="systemTimeDisplay"');
      expect(titleIdx).toBeGreaterThan(-1);
      expect(badgeIdx).toBeGreaterThan(titleIdx);
      expect(timeIdx).toBeGreaterThan(badgeIdx);
      expect(html).toContain('${appVersion}');
    });
  }
  it('database（無時間顯示）標題右邊有版本徽章，登入頁亦有', () => {
    expect(database).toContain('订阅管理系统</span><span class="app-version-badge"');
    expect(login).toContain('app-version-badge');
  });
  it('徽章樣式深淺色齊備', () => {
    expect(theme).toContain('.app-version-badge');
    expect(theme).toContain('html.dark .app-version-badge');
  });
});

describe('需求1 升級通告開關', () => {
  it('系統配置有開關、默認勾選、載入/保存接線', () => {
    expect(config).toContain('id="upgradeNoticeEnabled"');
    expect(config).toContain('系统升级通告');
    expect(config).toContain("document.getElementById('upgradeNoticeEnabled').checked = config.UPGRADE_NOTICE_ENABLED !== false;");
    expect(config).toContain("UPGRADE_NOTICE_ENABLED: document.getElementById('upgradeNoticeEnabled').checked === true,");
  });
});

describe('需求3 顯示設定排版', () => {
  it('分組兩欄對齊：外觀與語言 / 頁面版面，欄位 id 不變', () => {
    expect(config).toContain('display-settings-group');
    expect(config).toContain('外观与语言');
    expect(config).toContain('页面版面');
    for (const id of ['themeModeSelect', 'languageSelect', 'contentLayoutMode', 'contentMaxWidth', 'showLunarGlobal']) {
      expect(config).toContain(`id="${id}"`);
    }
    const themeIdx = config.indexOf('id="themeModeSelect"');
    const langIdx = config.indexOf('id="languageSelect"');
    const layoutIdx = config.indexOf('id="contentLayoutMode"');
    const widthIdx = config.indexOf('id="contentMaxWidth"');
    expect(langIdx).toBeGreaterThan(themeIdx);
    expect(layoutIdx).toBeGreaterThan(langIdx);
    expect(widthIdx).toBeGreaterThan(layoutIdx);
  });
  it('提示框全寬 + 農曆開關行', () => {
    expect(config).toContain('config-hint-box');
    expect(config).toContain('当前设置会同步应用到订阅记录与 Database 页面，适合大屏显示更多列。');
    expect(config).toContain('display-settings-toggle');
  });
});

describe('需求4 暗色文字調亮', () => {
  it('提示框與允許發送亮綠', () => {
    expect(config).toContain('html.dark #configForm .config-hint-box');
    expect(config).toContain('html.dark #tzWindowPreview .tz-allow-status { color: #4ade80 !important;');
    expect(config).toContain('tz-allow-status">✓ 当前会允许发送');
  });
  it('說明/狀態文字全面調亮，淺色 class 不變', () => {
    expect(config).toContain('html.dark #configForm .text-gray-500');
    expect(config).toContain('html.dark #configForm .text-indigo-900');
    expect(config).toContain('html.dark #configForm .text-blue-900');
    expect(config).toContain('html.dark #configForm .text-green-700 { color: #4ade80 !important; }');
    expect(config).toContain('html.dark .bg-blue-50');
    expect(config).toContain('html.dark .bg-amber-50');
    expect(config).toContain('text-indigo-900'); // 淺色原配色保留
  });
});
