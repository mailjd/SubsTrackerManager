// Batch K 前端測試（v03.06.06 需求12 繁簡切換 + 需求13 釘釘設定區）
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, TABLE_EDIT_PROTOCOL } from '../src/version.js';
import adminPageHtml from '../src/views/adminPage.html';
import themeResourcesHtml from '../src/views/theme-resources.html';
import configPageHtml from '../src/views/configPage.html';

function readView(name, imported) {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return fs.readFileSync(path.join(dir, '..', 'src', 'views', name), 'utf8');
  } catch (_) { return imported; }
}
const theme = readView('theme-resources.html', themeResourcesHtml);
const config = readView('configPage.html', configPageHtml);
const admin = readView('adminPage.html', adminPageHtml);

describe('Batch K 版本', () => {
  it('VERSION 3.6.15、TABLE_EDIT_PROTOCOL 不變、adminPage 標記同步', () => {
    expect(VERSION).toBe('3.6.15');
    expect(TABLE_EDIT_PROTOCOL).toBe(2);
    expect(admin).toContain('content="3.6.15"');
  });
});

describe('Batch K 需求12 語言切換（theme-resources 全站注入）', () => {
  it('預設簡體、localStorage appLanguage 保存、不寫服務器', () => {
    expect(theme).toContain("localStorage.getItem('appLanguage') === 'zh-Hant' ? 'zh-Hant' : 'zh-CN'");
    expect(theme).toContain("localStorage.setItem('appLanguage', lang)");
    expect(theme).toContain('window.setAppLanguage');
    expect(theme).toContain('window.getAppLanguage');
    expect(config).not.toContain('appLanguage:'); // 語言不進 config 保存 payload
  });
  it('詞組+字映射覆蓋主要 UI 文案', () => {
    expect(theme).toContain('訂閱管理系統');
    expect(theme).toContain('基礎資料庫');
    expect(theme).toContain('帳號資料庫');
    expect(theme).toContain('釘釘機器人');
    expect(theme).toContain('系統設定');
    expect(theme).toContain('SIMP_CHARS');
    expect(theme).toContain('TRAD_CHARS');
  });
  it('全部中文內容切換：數據格全轉、不排除 td/option，保留原文可還原', () => {
    expect(theme).not.toContain('TD_ENUMS');
    expect(theme).not.toContain("parent.closest('td')");
    expect(theme).not.toContain("parent.closest('option')");
    expect(theme).toContain('全部中文內容顯示轉換');
    expect(theme).toContain('[data-no-i18n]');
    expect(theme).toContain('MutationObserver');
    expect(theme).toContain('restoreAll');
    // input/textarea value 與 option value 永不觸碰（只轉文字節點與顯示屬性）
    expect(theme).toContain("el.closest('script,style,code,pre,textarea,[data-no-i18n],[contenteditable=\"true\"]')");
    expect(theme).not.toMatch(/\.value\s*=\s*convertText/);
    expect(theme).toContain("['placeholder', 'title', 'aria-label']");
    expect(theme).toContain("attributeFilter: ['placeholder', 'title', 'aria-label']");
  });
  it('設定頁語言選擇：簡體預設、繁體選項、本地保存說明、不觸發 dirty', () => {
    expect(config).toContain('id="languageSelect"');
    expect(config).toContain('<option value="zh-CN">简体中文（默认）</option>');
    expect(config).toContain('<option value="zh-Hant">繁體中文</option>');
    expect(config).toContain('每台电脑独立，互不影响（不保存到服务器）');
    expect(config).toContain("e.target.id === 'languageSelect'");
  });
});

describe('Batch K 需求13 釘釘設定區', () => {
  it('勾選啟用 + webhook/加簽密鑰/類型/@/測試按鈕', () => {
    expect(config).toContain('name="enabledNotifiers" value="dingtalk"');
    expect(config).toContain('id="dingtalkConfig"');
    expect(config).toContain('id="dingtalkWebhook"');
    expect(config).toContain('id="dingtalkSecret"');
    expect(config).toContain('加签密钥（可选，SEC 开头）');
    expect(config).toContain('id="dingtalkMsgType"');
    expect(config).toContain('id="dingtalkAtMobiles"');
    expect(config).toContain('id="dingtalkAtAll"');
    expect(config).toContain('id="testDingtalkBtn"');
    expect(config).toContain("testNotification('dingtalk')");
  });
  it('密鑰欄位走既有 secret 機制（狀態/清空/保存提交）', () => {
    expect(config).toContain("wireSecretInput('dingtalkWebhook', 'DINGTALK_WEBHOOK')");
    expect(config).toContain("wireSecretInput('dingtalkSecret', 'DINGTALK_SECRET')");
    expect(config).toContain("wireClearSecretButton('clearDingtalkSecret', 'dingtalkSecret', 'DINGTALK_SECRET')");
    expect(config).toContain('DINGTALK_WEBHOOK_CONFIGURED');
    expect(config).toContain('DINGTALK_SECRET_CONFIGURED');
    expect(config).toContain('DINGTALK_MSG_TYPE: document.getElementById(\'dingtalkMsgType\').value');
  });
});

describe('Batch K 需求12 轉換函數（實跑 theme 語言層）', () => {
  function loadConvert() {
    const start = theme.indexOf('/* === Batch K 需求12');
    const scriptStart = theme.lastIndexOf('<script>', start);
    const scriptEnd = theme.indexOf('</script>', start);
    const code = theme.slice(scriptStart + '<script>'.length, scriptEnd);
    const sandbox = {
      console,
      localStorage: { getItem: () => null, setItem: () => {} },
      document: {
        documentElement: {}, body: null, title: '订阅管理系统', readyState: 'complete',
        getElementById: () => null, addEventListener: () => {},
        createTreeWalker: () => ({ nextNode: () => null }),
      },
      MutationObserver: class { observe() {} },
      NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    };
    sandbox.confirm = () => true;
    sandbox.alert = () => {};
    sandbox.window = sandbox;
    const run = new Function('window', 'document', 'localStorage', 'MutationObserver', 'NodeFilter', code);
    run(sandbox, sandbox.document, sandbox.localStorage, sandbox.MutationObserver, sandbox.NodeFilter);
    return sandbox.__i18nConvert;
  }
  const convert = loadConvert();

  it('用戶數據顯示文字全轉（名稱/使用人/備註/選項）', () => {
    expect(convert('订阅名称：即梦会员，使用人张三，备注干活认真')).toBe('訂閱名稱：即夢會員，使用人張三，備註幹活認真');
    expect(convert('开会员')).toBe('開會員');
    expect(convert('个人01号')).toBe('個人01號');
  });
  it('「乾」保留不切換，永不變「干」；干按詞組分乾/幹/干', () => {
    expect(convert('乾')).toBe('乾');
    expect(convert('乾隆皇帝')).toBe('乾隆皇帝');
    expect(convert('乾坤')).toBe('乾坤');
    expect(convert('干杯')).toBe('乾杯');
    expect(convert('干净')).toBe('乾淨');
    expect(convert('干部')).toBe('幹部');
    expect(convert('干预')).toBe('干預');
    const simp = theme.match(/SIMP_CHARS = "([^"]*)"/)[1];
    expect([...simp]).not.toContain('乾');
  });
  it('一簡多繁取常用：发→發（頭髮詞組）、后→後（皇后保留）、面/松/只詞組', () => {
    expect(convert('出发')).toBe('出發');
    expect(convert('头发')).toBe('頭髮');
    expect(convert('以后')).toBe('以後');
    expect(convert('皇后')).toBe('皇后');
    expect(convert('面条')).toBe('麵條');
    expect(convert('表面')).toBe('表面');
    expect(convert('放松')).toBe('放鬆');
    expect(convert('松树')).toBe('松樹');
    expect(convert('一只猫')).toBe('一隻貓');
    expect(convert('只有')).toBe('只有');
    expect(convert('平台')).toBe('平台');
    expect(convert('台风')).toBe('颱風');
  });
  it('字表平行對齊且覆蓋常用字（2733 字）', () => {
    const simp = [...theme.match(/SIMP_CHARS = "([^"]*)"/)[1]];
    const trad = [...theme.match(/TRAD_CHARS = "([^"]*)"/)[1]];
    expect(simp.length).toBe(trad.length);
    expect(simp.length).toBeGreaterThanOrEqual(2700);
    expect(new Set(simp).size).toBe(simp.length);
  });
});
