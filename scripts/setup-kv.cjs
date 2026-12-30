#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const ROOT = process.cwd();
const WRANGLER_TOML = path.join(ROOT, 'wrangler.toml');
const MIGRATIONS_DIR = path.join(ROOT, 'migrations');
const PROD_TITLE = 'SUBSCRIPTIONS_KV';
const PREVIEW_TITLE_CANDIDATES = ['SUBSCRIPTIONS_KV_PREVIEW', 'SUBSCRIPTIONS_KV_preview'];
const D1_BINDING = 'SUBSCRIPTIONS_DB';
const D1_DATABASE_NAME = 'subscription-manager-db';



function wrangler(args, options = {}) {
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return execFileSync(npx, ['wrangler', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe']
  });
}

function listNamespaces() {
  const output = wrangler(['kv', 'namespace', 'list']);
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [];
}

function listD1Databases() {
  const output = wrangler(['d1', 'list', '--json']);
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [];
}

function readWorkerName() {
  const content = fs.readFileSync(WRANGLER_TOML, 'utf8');
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;
    const match = line.match(/^\s*name\s*=\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:#.*)?$/);
    if (match) return match[1] || match[2] || match[3];
  }
  return null;
}

function namespaceTitlesFor(title) {
  const workerName = readWorkerName();
  return workerName ? [title, `${workerName}-${title}`] : [title];
}

function findNamespace(namespaces, title) {
  const expectedTitles = namespaceTitlesFor(title);
  return namespaces.find((ns) => expectedTitles.includes(ns.title));
}

function ensureNamespace(title) {
  let namespaces = listNamespaces();
  let found = findNamespace(namespaces, title);
  if (found && found.id) return found;

  console.log(`[setup] KV ${title} 不存在，开始创建...`);
  wrangler(['kv', 'namespace', 'create', title]);
  namespaces = listNamespaces();
  found = findNamespace(namespaces, title);
  if (!found || !found.id) throw new Error(`创建失败：未找到 KV namespace ${title}`);
  return found;
}

function findD1Database(databases) {
  return databases.find((db) => db && (db.name === D1_DATABASE_NAME || db.database_name === D1_DATABASE_NAME));
}

function ensureD1Database() {
  let databases = listD1Databases();
  let found = findD1Database(databases);
  if (found && (found.uuid || found.id)) return found;

  console.log(`[setup] D1 ${D1_DATABASE_NAME} 不存在，开始创建...`);
  wrangler(['d1', 'create', D1_DATABASE_NAME]);
  databases = listD1Databases();
  found = findD1Database(databases);
  if (!found || !(found.uuid || found.id)) throw new Error(`创建失败：未找到 D1 数据库 ${D1_DATABASE_NAME}`);
  return found;
}

function updateWranglerToml(prodId, previewId, d1Id) {
  let content = fs.readFileSync(WRANGLER_TOML, 'utf8');

  content = content.replace(/\n# KV 命名空间配置（自动生成）[\s\S]*?(?=\n# 环境变量|\n\[vars\]|\n# 定时任务配置|\n\[triggers\]|$)/m, '\n');
  content = content.replace(/\n# D1 数据库配置（自动生成）[\s\S]*?(?=\n# 环境变量|\n\[vars\]|\n# 定时任务配置|\n\[triggers\]|$)/m, '\n');
  content = content.replace(/\n\[\[kv_namespaces\]\][\s\S]*?(?=\n\[|\n#|$)/g, '\n');
  content = content.replace(/\n\[\[d1_databases\]\][\s\S]*?(?=\n\[|\n#|$)/g, '\n');

  const storageBlock = `\n# KV 命名空间配置（自动生成）\n[[kv_namespaces]]\nbinding = "SUBSCRIPTIONS_KV"\nid = "${prodId}"\npreview_id = "${previewId}"\n\n# D1 数据库配置（自动生成）\n[[d1_databases]]\nbinding = "${D1_BINDING}"\ndatabase_name = "${D1_DATABASE_NAME}"\ndatabase_id = "${d1Id}"\nmigrations_dir = "migrations"\n`;

  if (content.includes('\n[triggers]')) {
    content = content.replace('\n[triggers]', `${storageBlock}\n[triggers]`);
  } else {
    content = `${content.trimEnd()}\n${storageBlock}\n`;
  }

  fs.writeFileSync(WRANGLER_TOML, content, 'utf8');
}

function reconcileAppliedMigrations() {
  // 旧版运行时可能已直接建好 0004-0006 的结构但未写入 d1_migrations，
  // 直接 apply 会因 duplicate column 失败。先按实际结构补登已生效的 migration。
  const checks = [
    ['0004_account_profiles_credentials.sql',
      "EXISTS (SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'real_name')"],
    ['0005_account_database_backups.sql',
      "EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_database_backups')"],
    ['0006_voice_supplier_duplicate_serial.sql',
      "EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_accounts_serial_unique_except_voice_supplier')"],
    // Batch I：新 Worker runtime 可能已补 status 欄，補登避免 0009 duplicate column。
    ['0009_account_status_ownership_contains.sql',
      "EXISTS (SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'status')"],
    // v03.06.08：新 Worker runtime 可能已建工具密碼分類表，補登避免重複套用 0010。
    ['0010_account_credential_categories.sql',
      "EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'account_credential_categories')"],
    // v03.06.09：新 Worker runtime 可能已補刪除線欄，補登避免 0011 duplicate column。
    ['0011_menu_option_strikethrough.sql',
      "EXISTS (SELECT 1 FROM pragma_table_info('menu_options') WHERE name = 'strikethrough')"],
  ];
  const sql = checks.map(([name, cond]) =>
    `INSERT INTO d1_migrations (name, applied_at) SELECT '${name}', datetime('now') ` +
    `WHERE ${cond} AND NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = '${name}');`
  ).join(' ');
  try {
    wrangler(['d1', 'execute', D1_DATABASE_NAME, '--remote', '--command', sql]);
    console.log('[setup] 已核对 d1_migrations 记录');
  } catch (e) {
    console.log('[setup] d1_migrations 核对跳过（新库或无记录表）:', e.message);
  }
}

function applyD1Migrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return;
  reconcileAppliedMigrations();
  console.log('[setup] 应用 D1 migrations...');
  wrangler(['d1', 'migrations', 'apply', D1_DATABASE_NAME, '--remote'], { inherit: true });
}

function ensureInitialConfig(namespaceId) {
  let existingRaw = '';
  try {
    existingRaw = wrangler(['kv', 'key', 'get', 'config', '--namespace-id', namespaceId]).trim();
  } catch {
    existingRaw = '';
  }

  let config = {};
  let isNew = true;
  if (existingRaw) {
    try {
      config = JSON.parse(existingRaw);
      isNew = false;
    } catch {
      throw new Error('现有 KV config 不是合法 JSON，请先修复配置');
    }
  }

  if (isNew) {
    const username = String(process.env.SUBSTRACKER_ADMIN_USERNAME || 'admin').trim() || 'admin';
    const password = String(process.env.SUBSTRACKER_ADMIN_PASSWORD || '').trim();
    if (!password) {
      throw new Error('首次初始化需要设置 SUBSTRACKER_ADMIN_PASSWORD，已停止创建默认弱密码');
    }
    config.ADMIN_USERNAME = username;
    config.ADMIN_PASSWORD = password;
    config.JWT_SECRET = crypto.randomUUID();
    config.CREDENTIALS_ENCRYPTION_KEY = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  }

  // SuperAdmin 密码不写入 KV。运行时直接从 Cloudflare Worker Variable / Secret
  // SUBSTRACKER_SUPERADMIN_PASSWORD 读取。
  if (!isNew) {
    console.log('[setup] KV config 已存在，保留现有管理员配置与加密密钥');
    return;
  }

  const tempFile = path.join(ROOT, '.substracker-bootstrap-config.json');
  try {
    fs.writeFileSync(tempFile, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
    wrangler(['kv', 'key', 'put', 'config', '--namespace-id', namespaceId, '--path', tempFile], { inherit: true });
    if (isNew) console.log(`[setup] 已初始化管理员账号：${config.ADMIN_USERNAME || 'admin'}（密码未输出）`);
  } finally {
    try { fs.unlinkSync(tempFile); } catch {}
  }
}

function main() {
  if (!fs.existsSync(WRANGLER_TOML)) throw new Error('未找到 wrangler.toml，请在项目根目录执行');

  const prod = ensureNamespace(PROD_TITLE);
  let preview = null;
  const namespaces = listNamespaces();
  for (const name of PREVIEW_TITLE_CANDIDATES) {
    preview = findNamespace(namespaces, name);
    if (preview && preview.id) break;
  }
  if (!preview || !preview.id) preview = ensureNamespace('SUBSCRIPTIONS_KV_PREVIEW');

  const d1 = ensureD1Database();
  const d1Id = d1.uuid || d1.id;
  updateWranglerToml(prod.id, preview.id, d1Id);
  applyD1Migrations();
  ensureInitialConfig(prod.id);

  console.log('[setup] 完成 ✅');
  console.log(`[setup] SUBSCRIPTIONS_KV: ${prod.id}`);
  console.log(`[setup] SUBSCRIPTIONS_KV_PREVIEW: ${preview.id}`);
  console.log(`[setup] ${D1_BINDING}: ${d1Id}`);
  console.log('[setup] 已更新 wrangler.toml 并初始化 D1 数据表');
}

try {
  main();
} catch (error) {
  console.error('[setup] 失败:', error.message || error);
  process.exit(1);
}
