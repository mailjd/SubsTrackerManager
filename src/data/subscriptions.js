// 注：本文件暂不启用 // @ts-check，因 lunar 库返回类型分支较多，类型清理推迟到后续 Task。
/**
 * 订阅业务层
 *
 * 本文件负责"订阅生命周期"相关的业务规则（创建时自动推算到期日、续订生成支付记录、
 * 删除支付记录回退周期、农历周期推算、初始支付记录等）。
 *
 * 重构：
 * - 数据存储从单 Key 数组改为 sub:{id} 多 Key（见 subscriptions.repo.js）
 * - 单条读写通过 repo.getById / repo.save，不再加载整个数组，降低并发风险
 * - 业务逻辑保持兼容，外部 API 签名不变
 *
 * 注意：reminderUnit/reminderValue 字段保留兼容，Task 8 会在新 API 引入
 * 多提醒规则（reminder_rules:{id}），届时 Service 层会同步两边。
 */

import { getConfig } from './config.js';
import { mismatchedTableFields } from './table-edit-contract.js';
import {
  addCalendarPeriodInTimezone,
  getNowInTimezone,
  getTimezoneDateParts,
  getTimezoneMidnightTimestamp,
  parseDateInputInTimezone
} from '../core/time.js';
import { lunarCalendar, lunarBiz } from '../core/lunar.js';
import { resolveReminderSetting } from '../services/notify/reminder.js';
import * as subRepo from './subscriptions.repo.js';
import { addCategory } from './categories.js';
import { addMenuOption } from './menu-options.js';
import { validatePair, syncFromSubscription } from './accounts.repo.js';
import {
  mirrorCurrentSubscription,
  recordSubscriptionChange,
  recordSubscriptionDelete,
  getCurrentSubscriptionSnapshot,
  listCurrentSubscriptionSnapshots
} from './subscription-history.repo.js';
import {
  appendLedgerEntries,
  ensureLedgerBackfill,
  hasLedgerEntry,
  ledgerHashHex,
  markLedgerBackfillDirty
} from './subscription-ledger.repo.js';
import { hasD1Binding } from './d1-schema.js';

/**
 * 裁剪支付历史，保留 1 条 initial + 最近 N 条其他记录。
 *
 * @param {Array} records
 * @param {number} limit
 * @returns {Array}
 */
async function syncSubscriptionMenuOptions(env, subscription) {
  const tasks = [];
  const name = String((subscription && subscription.name) || '').trim();
  const type = String((subscription && subscription.customType) || '').trim();
  const category = String((subscription && subscription.category) || '').trim();
  const memberLevel = String((subscription && subscription.memberLevel) || '').trim();
  const users = String((subscription && subscription.users) || '').trim();
  if (name) tasks.push(addMenuOption(env, 'subscriptionNames', name, { returnMenus: false }));
  if (type) tasks.push(addMenuOption(env, 'subscriptionTypes', type, { returnMenus: false }));
  if (category) {
    const tokens = category.split(/[\/,，\s]+/).map((item) => item.trim()).filter(Boolean);
    for (const token of [...new Set(tokens)]) tasks.push(addMenuOption(env, 'categories', token, { returnMenus: false }));
  }
  if (memberLevel) tasks.push(addMenuOption(env, 'memberLevels', memberLevel, { returnMenus: false }));
  if (users) {
    const tokens = users.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
    for (const token of [...new Set(tokens)]) tasks.push(addMenuOption(env, 'users', token, { returnMenus: false }));
  }
  if (tasks.length > 0) await Promise.allSettled(tasks);
}

function trimPaymentHistory(records = [], limit = 100) {
  const safeLimit = Math.min(1000, Math.max(10, Number(limit) || 100));
  if (!Array.isArray(records)) return [];
  if (records.length <= safeLimit) return records;

  const initialRecords = records.filter((item) => item && item.type === 'initial');
  const otherRecords = records.filter((item) => item && item.type !== 'initial');
  const keptOther = otherRecords.slice(-(safeLimit - Math.min(initialRecords.length, 1)));
  const keptInitial = initialRecords.length > 0 ? [initialRecords[0]] : [];
  return [...keptInitial, ...keptOther];
}

/**
 * @param {string | Date | number | null | undefined} value
 * @param {string} timezone
 * @returns {Date | null}
 */
function parseOptionalDateInTimezone(value, timezone) {
  if (value == null || value === '') return null;
  const parsed = parseDateInputInTimezone(value, timezone);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}


function stableSubscriptionSnapshot(value) {
  if (Array.isArray(value)) return value.map(stableSubscriptionSnapshot);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableSubscriptionSnapshot(value[key]);
    }
    return out;
  }
  return value;
}

function subscriptionUpdateIsUnchanged(existing, merged, editOptions = {}) {
  const ignored = new Set([
    'updatedAt', 'password', 'passwordEncrypted',
    'reminderRules', 'reminderRulesSummary'
  ]);
  const pick = (source) => {
    const out = {};
    for (const [key, value] of Object.entries(source || {})) {
      if (!ignored.has(key) && value !== undefined) out[key] = value;
    }
    return stableSubscriptionSnapshot(out);
  };
  if (JSON.stringify(pick(existing)) !== JSON.stringify(pick(merged))) return false;
  if (Array.isArray(editOptions.reminderRules)) {
    const existingRules = Array.isArray(existing.reminderRules) ? existing.reminderRules : null;
    // Without a rule snapshot on the current record we cannot prove the
    // submitted rules are unchanged here; the API handler checks the repo
    // before deciding whether a reminder write is needed.
    if (existingRules && JSON.stringify(stableSubscriptionSnapshot(existingRules)) !==
        JSON.stringify(stableSubscriptionSnapshot(editOptions.reminderRules))) return false;
  }
  return true;
}

function normalizeSubscriptionUsers(value) {
  const source = Array.isArray(value) ? value.join(',') : String(value || '');
  const seen = new Set();
  const users = [];
  for (const raw of source.split(/[,，]/)) {
    const user = raw.trim();
    if (!user || seen.has(user)) continue;
    seen.add(user);
    users.push(user);
  }
  return users.join(',');
}

/**
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {string} timezone
 * @returns {Date}
 */
function buildTimezoneDate(year, month, day, timezone) {
  return parseDateInputInTimezone(
    `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    timezone
  );
}

/**
 * 获取所有订阅（从新 repo 读取）。
 * 会附带 reminderRules / reminderRulesSummary，供列表展示真实提醒策略。
 *
 * @param {any} env
 * @returns {Promise<Array<any>>}
 */
function subscriptionUpdatedAtMs(subscription) {
  const value = subscription && (subscription.updatedAt || subscription.createdAt);
  const ts = Date.parse(value || '');
  return Number.isFinite(ts) ? ts : 0;
}

function chooseNewerSubscriptionSnapshot(kvValue, d1Value) {
  if (!kvValue) return d1Value || null;
  if (!d1Value) return kvValue;
  const kvTs = subscriptionUpdatedAtMs(kvValue);
  const d1Ts = subscriptionUpdatedAtMs(d1Value);
  // 同时间戳优先 D1：表格编辑先写 KV 后镜像 D1，D1 是已完成整条保存流程的确认快照。
  return d1Ts >= kvTs && d1Ts > 0 ? { ...kvValue, ...d1Value } : kvValue;
}

async function getAllSubscriptions(env) {
  try {
    const { listForSubscription, formatRulesSummary, legacyFieldToRule } = await import('./reminders.repo.js');
    let subs = await subRepo.listAll(env);
    // Cloudflare KV 为最终一致性。部署在多个边缘节点时，刚保存后重新 GET 可能短暂读到旧值。
    // 若已绑定 D1，用较新的 current 快照覆盖同 ID 的 KV 旧快照，保证表格保存后刷新仍读取已持久化值。
    try {
      const d1Rows = await listCurrentSubscriptionSnapshots(env);
      if (d1Rows.length) {
        const d1ById = new Map(d1Rows.map((item) => [String(item.id || ''), item]));
        subs = subs.map((item) => chooseNewerSubscriptionSnapshot(item, d1ById.get(String(item.id || ''))));
      }
    } catch (error) {
      console.warn('[subscriptions] D1 当前快照协调失败，继续使用 KV:', error?.message || error);
    }
    return Promise.all(
      subs.map(async (sub) => {
        const hasSnapshotRules = Array.isArray(sub.reminderRules);
        let rules = hasSnapshotRules ? sub.reminderRules : await listForSubscription(env, sub.id);
        if (!hasSnapshotRules && rules.length === 0) {
          rules = [legacyFieldToRule(sub)];
        }
        return {
          ...sub,
          reminderRules: rules,
          reminderRulesSummary: formatRulesSummary(rules)
        };
      })
    );
  } catch (error) {
    console.error('[subscriptions] 读取列表失败:', error);
    return [];
  }
}

/**
 * 将多规则同步回订阅上的 legacy 提醒字段，避免列表/旧路径与规则脱节。
 *
 * @param {any} env
 * @param {string} subId
 * @param {Array<any>} rules
 */
async function syncLegacyReminderFields(env, subId, rules, baseSubscription = null) {
  try {
    const { deriveLegacyFromRules, formatRulesSummary } = await import('./reminders.repo.js');
    // 表格保存会在同一个请求里先写订阅本体、再写提醒规则。
    // Cloudflare KV 属于最终一致性存储；若这里立刻重新读取，可能拿到写入前旧值，
    // 再次 save 时会把刚刚的表格修改覆盖掉。允许调用方传入刚保存的对象，避免“成功但实际被旧值覆盖”。
    const existing = baseSubscription && String(baseSubscription.id || '') === String(subId)
      ? baseSubscription
      : await getSubscription(subId, env);
    if (!existing) return null;
    const legacy = deriveLegacyFromRules(rules);
    const synced = {
      ...existing,
      reminderRules: rules,
      reminderRulesSummary: formatRulesSummary(rules),
      reminderUnit: legacy.unit,
      reminderValue: legacy.value,
      reminderDays: legacy.unit === 'day' ? legacy.value : undefined,
      reminderHours: legacy.unit === 'hour' ? legacy.value : undefined,
      updatedAt: new Date().toISOString()
    };
    await subRepo.save(env, synced);
    await mirrorCurrentSubscription(env, synced);
    return synced;
  } catch (error) {
    console.error('[subscriptions] 同步 legacy 提醒字段失败:', error);
    return null;
  }
}

/**
 * 按 ID 获取单条订阅。
 *
 * @param {string} id
 * @param {any} env
 */
async function getSubscription(id, env) {
  const kvValue = await subRepo.getById(env, id);
  let d1Value = null;
  try { d1Value = await getCurrentSubscriptionSnapshot(env, id); } catch (_) {}
  return chooseNewerSubscriptionSnapshot(kvValue, d1Value);
}

/**
 * 创建订阅。
 *
 * @param {any} subscription 来自前端的字段集
 * @param {any} env
 * @returns {Promise<{success: boolean, message?: string, subscription?: any}>}
 */
async function createSubscription(subscription, env, options = {}) {
  try {
    if (!subscription.name || !subscription.expiryDate) {
      return { success: false, message: '缺少必填字段' };
    }

    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'Asia/Shanghai';
    const now = getNowInTimezone(timezone);
    const todayMidnight = getTimezoneMidnightTimestamp(now.utc, timezone);
    const startDate = parseOptionalDateInTimezone(subscription.startDate, timezone);
    let expiryDate = parseOptionalDateInTimezone(subscription.expiryDate, timezone);
    if (!expiryDate) {
      return { success: false, message: '到期日期格式无效' };
    }

    const effectivePeriodUnit = subscription.periodUnit || 'month';
    const isSinglePeriod = effectivePeriodUnit === 'single';
    let useLunar = !isSinglePeriod && !!subscription.useLunar;
    if (useLunar) {
      const expiryParts = getTimezoneDateParts(expiryDate, timezone);
      let lunar = lunarCalendar.solar2lunar(
        expiryParts.year,
        expiryParts.month,
        expiryParts.day
      );

      if (lunar && subscription.periodValue && subscription.periodUnit) {
        while (getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight) {
          lunar = lunarBiz.addLunarPeriod(lunar, subscription.periodValue, effectivePeriodUnit);
          const solar = lunarBiz.lunar2solar(lunar);
          expiryDate = buildTimezoneDate(solar.year, solar.month, solar.day, timezone);
        }
      }
    } else {
      if (!isSinglePeriod && getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight && subscription.periodValue && effectivePeriodUnit) {
        while (getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight) {
          const endOfMonth = !!subscription.endOfMonth && !useLunar;
          expiryDate = addCalendarPeriodInTimezone(
            expiryDate,
            subscription.periodValue,
            effectivePeriodUnit,
            timezone,
            { endOfMonth }
          );
        }
      }
    }

    const reminderSetting = resolveReminderSetting(subscription);
    const normalizedStartDate = startDate ? startDate.toISOString() : null;
    const normalizedExpiryDate = expiryDate.toISOString();
    const endOfMonthFlag = !!subscription.endOfMonth && !useLunar;
    const isExpiredAtCreation = getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight;
    const createdAtIso = now.utc.toISOString();

    const initialPaymentDate = normalizedStartDate || createdAtIso;
    const newSubscription = {
      id: crypto.randomUUID(),
      name: subscription.name,
      subscriptionMode: subscription.subscriptionMode || 'cycle',
      customType: subscription.customType || '',
      category: subscription.category ? subscription.category.trim() : '',
      memberLevel: isExpiredAtCreation ? 'Free' : (typeof subscription.memberLevel === 'string' ? subscription.memberLevel.trim() : ''),
      points:
        subscription.points !== undefined && subscription.points !== null && subscription.points !== '' && Number.isFinite(Number(subscription.points))
          ? Math.max(0, Number(subscription.points))
          : null,
      account: typeof subscription.account === 'string' ? subscription.account.trim() : '',
      accountSerial: typeof subscription.accountSerial === 'string' ? subscription.accountSerial.trim() : '',
      users: normalizeSubscriptionUsers(subscription.users),
      startDate: normalizedStartDate,
      expiryDate: normalizedExpiryDate,
      periodValue: isSinglePeriod ? 1 : (subscription.periodValue || 1),
      periodUnit: effectivePeriodUnit,
      endOfMonth: isSinglePeriod ? false : endOfMonthFlag,
      reminderUnit: reminderSetting.unit,
      reminderValue: reminderSetting.value,
      reminderDays: reminderSetting.unit === 'day' ? reminderSetting.value : undefined,
      reminderHours: reminderSetting.unit === 'hour' ? reminderSetting.value : undefined,
      notes: subscription.notes || '',
      amount:
        subscription.amount !== undefined && subscription.amount !== null
          ? subscription.amount
          : null,
      currency: subscription.currency || 'CNY',
      lastPaymentDate: initialPaymentDate,
      paymentHistory:
        subscription.amount !== undefined && subscription.amount !== null
          ? [
              {
                id: crypto.randomUUID(),
                date: initialPaymentDate,
                amount: subscription.amount,
                currency: subscription.currency || 'CNY',
                type: 'initial',
                note: '初始订阅',
                periodStart: normalizedStartDate || initialPaymentDate,
                periodEnd: normalizedExpiryDate
              }
            ]
          : [],
      isActive: subscription.isActive !== false,
      autoRenew: isSinglePeriod ? false : subscription.autoRenew !== false,
      useLunar: useLunar,
      createdAt: createdAtIso,
      updatedAt: createdAtIso
    };

    if (newSubscription.account || newSubscription.accountSerial) {
      if (newSubscription.account && newSubscription.accountSerial) {
        const accountCheck = await validatePair(env, newSubscription.accountSerial, newSubscription.account);
        if (!accountCheck.ok) {
          return { success: false, message: accountCheck.message || '账号与账号序号冲突' };
        }
      }
    }

    await subRepo.save(env, newSubscription);
    await syncFromSubscription(env, newSubscription, {
      action: options.historyAction === 'import' ? 'subscription_import' : 'subscription_create',
      syncPassword: false,
      onlyIfExists: true
    });
    await recordSubscriptionChange(
      env,
      options.historyAction || 'create',
      newSubscription,
      options.historyMetadata || {}
    );
    if (newSubscription.category) await addCategory(env, newSubscription.category);
    await syncSubscriptionMenuOptions(env, newSubscription);

    return { success: true, subscription: newSubscription };
  } catch (error) {
    console.error('创建订阅异常：', error && error.stack ? error.stack : error);
    return { success: false, message: error && error.message ? error.message : '创建订阅失败' };
  }
}

/**
 * 更新订阅。
 *
 * @param {string} id
 * @param {any} subscription
 * @param {any} env
 */
async function updateSubscription(id, subscription, env, editOptions = {}) {
  try {
    const existing = await getSubscription(id, env);
    if (!existing) {
      return { success: false, message: '订阅不存在' };
    }

    if (!subscription.name || !subscription.expiryDate) {
      return { success: false, message: '缺少必填字段' };
    }

    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'Asia/Shanghai';
    const now = getNowInTimezone(timezone);
    const todayMidnight = getTimezoneMidnightTimestamp(now.utc, timezone);
    const incomingStartDate = parseOptionalDateInTimezone(subscription.startDate, timezone);
    let expiryDate = parseOptionalDateInTimezone(subscription.expiryDate, timezone);
    if (!expiryDate) {
      return { success: false, message: '到期日期格式无效' };
    }

    const effectivePeriodUnit = subscription.periodUnit || existing.periodUnit || 'month';
    const isSinglePeriod = effectivePeriodUnit === 'single';
    let useLunar = !isSinglePeriod && !!subscription.useLunar;
    if (useLunar) {
      const expiryParts = getTimezoneDateParts(expiryDate, timezone);
      let lunar = lunarCalendar.solar2lunar(
        expiryParts.year,
        expiryParts.month,
        expiryParts.day
      );
      if (!lunar) {
        return { success: false, message: '农历日期超出支持范围（1900-2100年）' };
      }
      if (!editOptions.preserveEnteredDates && !isSinglePeriod && lunar && getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight && subscription.periodValue && effectivePeriodUnit) {
        do {
          lunar = lunarBiz.addLunarPeriod(lunar, subscription.periodValue, effectivePeriodUnit);
          const solar = lunarBiz.lunar2solar(lunar);
          expiryDate = buildTimezoneDate(solar.year, solar.month, solar.day, timezone);
        } while (getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight);
      }
    } else {
      const endOfMonth =
        subscription.endOfMonth !== undefined
          ? !!subscription.endOfMonth && !useLunar
          : !!existing.endOfMonth && !useLunar;
      if (!editOptions.preserveEnteredDates && !isSinglePeriod && getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight && subscription.periodValue && effectivePeriodUnit) {
        while (getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight) {
          expiryDate = addCalendarPeriodInTimezone(
            expiryDate,
            subscription.periodValue,
            effectivePeriodUnit,
            timezone,
            { endOfMonth }
          );
        }
      }
    }

    const isExpiredAfterUpdate = getTimezoneMidnightTimestamp(expiryDate, timezone) < todayMidnight;

    const reminderSource = {
      reminderUnit:
        subscription.reminderUnit !== undefined ? subscription.reminderUnit : existing.reminderUnit,
      reminderValue:
        subscription.reminderValue !== undefined ? subscription.reminderValue : existing.reminderValue,
      reminderHours:
        subscription.reminderHours !== undefined ? subscription.reminderHours : existing.reminderHours,
      reminderDays:
        subscription.reminderDays !== undefined ? subscription.reminderDays : existing.reminderDays
    };
    const reminderSetting = resolveReminderSetting(reminderSource);

    const newAmount = subscription.amount !== undefined ? subscription.amount : existing.amount;
    let paymentHistory = JSON.parse(JSON.stringify(existing.paymentHistory || []));

    if (editOptions.appendPayment) {
      paymentHistory.push(editOptions.appendPayment);
      const limit = config.PAYMENT_HISTORY_LIMIT || 100;
      paymentHistory = trimPaymentHistory(paymentHistory, limit);
    }
    const hasInitialPayment = paymentHistory.some((p) => p.type === 'initial');
    const amountChanged = !editOptions.appendPayment && (newAmount !== existing.amount ||
      (subscription.currency !== undefined && subscription.currency !== existing.currency));

    if (amountChanged && hasInitialPayment) {
      const idx = paymentHistory.findIndex((p) => p.type === 'initial');
      paymentHistory[idx] = {
        ...paymentHistory[idx],
        amount: newAmount,
        currency: subscription.currency || existing.currency || 'CNY'
      };
    } else if ((!editOptions.preserveEnteredDates || amountChanged) && !hasInitialPayment && newAmount !== null && newAmount !== undefined && newAmount > 0) {
      const initialDate = existing.startDate || existing.createdAt || new Date().toISOString();
      paymentHistory.unshift({
        id: Date.now().toString(),
        date: initialDate,
        amount: newAmount,
        currency: subscription.currency || existing.currency || 'CNY',
        type: 'initial',
        note: '初始订阅',
        periodStart: existing.startDate || initialDate,
        periodEnd: existing.expiryDate || initialDate
      });
    }

    const { passwordEncrypted: _legacyPasswordEncrypted, password: _legacyPassword, ...existingWithoutPassword } = existing;
    const merged = {
      ...existingWithoutPassword,
      name: subscription.name,
      subscriptionMode: subscription.subscriptionMode || existing.subscriptionMode || 'cycle',
      customType: subscription.customType !== undefined ? String(subscription.customType ?? '').trim() : existing.customType || '',
      category:
        subscription.category !== undefined
          ? subscription.category.trim()
          : existing.category || '',
      memberLevel: isExpiredAfterUpdate && !editOptions.preserveEnteredDates
        ? 'Free'
        : subscription.memberLevel !== undefined
          ? String(subscription.memberLevel || '').trim()
          : existing.memberLevel || '',
      points:
        subscription.points !== undefined
          ? (subscription.points === '' || subscription.points === null || !Number.isFinite(Number(subscription.points))
              ? null
              : Math.max(0, Number(subscription.points)))
          : (existing.points !== undefined ? existing.points : null),
      account:
        subscription.account !== undefined
          ? String(subscription.account || '').trim()
          : existing.account || '',
      accountSerial:
        subscription.accountSerial !== undefined
          ? String(subscription.accountSerial || '').trim()
          : existing.accountSerial || '',
      users:
        subscription.users !== undefined
          ? normalizeSubscriptionUsers(subscription.users)
          : existing.users || '',
      startDate:
        subscription.startDate !== undefined
          ? incomingStartDate
            ? incomingStartDate.toISOString()
            : editOptions.preserveEnteredDates ? null : existing.startDate
          : existing.startDate,
      expiryDate: expiryDate.toISOString(),
      periodValue: isSinglePeriod ? 1 : (subscription.periodValue || existing.periodValue || 1),
      periodUnit: effectivePeriodUnit,
      endOfMonth: isSinglePeriod
        ? false
        : subscription.endOfMonth !== undefined
          ? !!subscription.endOfMonth && !useLunar
          : !!existing.endOfMonth && !useLunar,
      reminderUnit: reminderSetting.unit,
      reminderValue: reminderSetting.value,
      reminderDays: reminderSetting.unit === 'day' ? reminderSetting.value : undefined,
      reminderHours: reminderSetting.unit === 'hour' ? reminderSetting.value : undefined,
      notes: subscription.notes !== undefined ? subscription.notes : (existing.notes || ''),
      amount: newAmount,
      currency: subscription.currency || existing.currency || 'CNY',
      lastPaymentDate:
        editOptions.appendPayment?.date ||
        existing.lastPaymentDate ||
        existing.startDate ||
        existing.createdAt ||
        now.utc.toISOString(),
      paymentHistory,
      isActive: subscription.isActive !== undefined ? subscription.isActive : existing.isActive,
      autoRenew: isSinglePeriod
        ? false
        : subscription.autoRenew !== undefined
          ? subscription.autoRenew
          : existing.autoRenew !== undefined
            ? existing.autoRenew
            : true,
      useLunar: useLunar,
      updatedAt: new Date().toISOString()
    };

    // Reminder edits share this single subscription write. The full rule snapshot
    // permits readback (and D1 fallback) to verify the actual submitted rule values.
    if (Array.isArray(editOptions.reminderRules)) {
      const { formatRulesSummary } = await import('./reminders.repo.js');
      merged.reminderRules = editOptions.reminderRules;
      merged.reminderRulesSummary = formatRulesSummary(editOptions.reminderRules);
    }
    if (editOptions.expectedChanges) {
      const mismatchedFields = mismatchedTableFields(merged, editOptions.expectedChanges, timezone);
      if (mismatchedFields.length) {
        return { success: false, code: 'table_value_conflict', mismatchedFields,
          message: '修改与业务规则冲突，未写入：' + mismatchedFields.join('、') };
      }
    }
    if (!editOptions.appendPayment && editOptions.preserveEnteredDates && subscriptionUpdateIsUnchanged(existing, merged, editOptions)) {
      return { success: true, subscription: existing, unchanged: true };
    }
    const accountChanged = merged.account !== existing.account || merged.accountSerial !== existing.accountSerial;
    if (merged.account && merged.accountSerial && (!editOptions.preserveEnteredDates || accountChanged)) {
      const accountCheck = await validatePair(env, merged.accountSerial, merged.account);
      if (!accountCheck.ok) {
        return { success: false, message: accountCheck.message || '账号与账号序号冲突' };
      }
    }

    await subRepo.save(env, merged);
    if (!editOptions.preserveEnteredDates || accountChanged) {
      await syncFromSubscription(env, merged, { action: 'subscription_update', syncPassword: false, onlyIfExists: true });
    }
    await recordSubscriptionChange(env, 'update', merged);
    if (merged.category) await addCategory(env, merged.category);
    await syncSubscriptionMenuOptions(env, merged);

    return { success: true, subscription: merged };
  } catch (error) {
    console.error('[subscriptions] 更新订阅失败:', error);
    return { success: false, message: '更新订阅失败' };
  }
}

/**
 * 删除订阅。
 *
 * @param {string} id
 * @param {any} env
 */
async function deleteSubscription(id, env) {
  try {
    const existing = await subRepo.getById(env, id);
    if (!existing) return { success: false, message: '订阅不存在' };
    const ok = await subRepo.deleteById(env, id);
    if (!ok) return { success: false, message: '订阅不存在' };
    await recordSubscriptionDelete(env, existing);
    // 联动清理提醒规则，避免孤儿 reminder_rules:{id}
    try {
      const remindersRepo = await import('./reminders.repo.js');
      await remindersRepo.clearForSubscription(env, id);
    } catch (err) {
      console.error('[subscriptions] 清理提醒规则失败（订阅已删除）:', err);
    }
    return { success: true };
  } catch (error) {
    console.error('[subscriptions] 删除订阅失败:', error);
    return { success: false, message: '删除订阅失败' };
  }
}

/**
 * 手动续订订阅。
 *
 * 业务规则：
 * - reset 模式：以支付日期为新开始
 * - cycle 模式：现到期日 > 支付日 时接续，否则以支付日为新开始
 * - 农历模式按农历周期推算
 *
 * @param {string} id
 * @param {any} env
 * @param {{ paymentDate?: string|Date, amount?: number, periodMultiplier?: number, note?: string }} options
 */
async function manualRenewSubscription(id, env, options = {}) {
  try {
    const subscription = await subRepo.getById(env, id);
    if (!subscription) return { success: false, message: '订阅不存在' };

    if (subscription.periodUnit === 'single') {
      return { success: false, message: '单次订阅不支持续订，请编辑到期日期或改为周期订阅' };
    }
    if (!subscription.periodValue || !subscription.periodUnit) {
      return { success: false, message: '订阅未设置续订周期' };
    }

    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'Asia/Shanghai';
    const now = getNowInTimezone(timezone);

    const paymentDate = options.paymentDate
      ? parseDateInputInTimezone(options.paymentDate, timezone)
      : now.utc;
    const amount = options.amount !== undefined ? options.amount : subscription.amount || 0;
    const periodMultiplier = options.periodMultiplier || 1;
    const note = options.note || '手动续订';
    const mode = subscription.subscriptionMode || 'cycle';

    let newStartDate;
    const currentExpiryDate = new Date(subscription.expiryDate);

    if (mode === 'reset') {
      newStartDate = new Date(paymentDate);
    } else {
      newStartDate =
        currentExpiryDate.getTime() > paymentDate.getTime()
          ? new Date(currentExpiryDate)
          : new Date(paymentDate);
    }

    let newExpiryDate;
    if (subscription.useLunar) {
      const solarStart = getTimezoneDateParts(newStartDate, timezone);
      let lunar = lunarCalendar.solar2lunar(solarStart.year, solarStart.month, solarStart.day);
      let nextLunar = lunar;
      for (let i = 0; i < periodMultiplier; i++) {
        nextLunar = lunarBiz.addLunarPeriod(nextLunar, subscription.periodValue, subscription.periodUnit);
      }
      const solar = lunarBiz.lunar2solar(nextLunar);
      newExpiryDate = buildTimezoneDate(solar.year, solar.month, solar.day, timezone);
    } else {
      const totalPeriodValue = subscription.periodValue * periodMultiplier;
      newExpiryDate = addCalendarPeriodInTimezone(
        newStartDate,
        totalPeriodValue,
        subscription.periodUnit,
        timezone,
        { endOfMonth: !!subscription.endOfMonth }
      );
    }

    const paymentRecord = {
      id: crypto.randomUUID(),
      date: paymentDate.toISOString(),
      amount,
      currency: subscription.currency || 'CNY',
      type: 'manual',
      note,
      periodStart: newStartDate.toISOString(),
      periodEnd: newExpiryDate.toISOString()
    };

    const paymentHistoryLimit = config.PAYMENT_HISTORY_LIMIT || 100;
    const paymentHistory = [...(subscription.paymentHistory || []), paymentRecord];
    const trimmedPaymentHistory = trimPaymentHistory(paymentHistory, paymentHistoryLimit);

    const updated = {
      ...subscription,
      startDate: newStartDate.toISOString(),
      expiryDate: newExpiryDate.toISOString(),
      lastPaymentDate: paymentDate.toISOString(),
      paymentHistory: trimmedPaymentHistory,
      updatedAt: now.utc.toISOString()
    };

    try { await ensureLedgerBackfill(env); } catch (error) { console.error('[ledger] 手動續訂前回填失敗:', error); }
    await subRepo.save(env, updated);
    await recordSubscriptionChange(env, 'renew', updated, {
      paymentDate: paymentDate.toISOString(),
      periodMultiplier
    });

    let ledgerFailed = false;
    const ledgerEntry = buildLedgerEntry({
      record: updated, eventType: 'manual_renew', source: 'manual_renew',
      idempotencyKey: `manual_renew:${updated.id}:${paymentRecord.id}`,
      occurredAt: paymentRecord.date, amount, currency: paymentRecord.currency,
      metadata: { paymentId: String(paymentRecord.id), periodMultiplier, note }
    });
    try {
      const appended = await appendLedgerEntries(env, [ledgerEntry]);
      if (appended.skipped) ledgerFailed = true;
    } catch (error) {
      console.error('[ledger] 手動續訂入帳失敗（續訂已完成）:', error);
      ledgerFailed = true;
      await markLedgerBackfillDirty(env);
    }
    return { success: true, subscription: updated, message: '续订成功', ledgerEntry, ...(ledgerFailed ? { ledgerFailed: true } : {}) };
  } catch (error) {
    console.error('手动续订失败:', error);
    return { success: false, message: '续订失败: ' + (error && error.message ? error.message : error) };
  }
}

/**
 * 删除一条支付记录（删除时回退到期日）。
 *
 * @param {string} subscriptionId
 * @param {string} paymentId
 * @param {any} env
 */
async function deletePaymentRecord(subscriptionId, paymentId, env) {
  try {
    const subscription = await subRepo.getById(env, subscriptionId);
    if (!subscription) return { success: false, message: '订阅不存在' };

    const paymentHistory = subscription.paymentHistory || [];
    const paymentIndex = paymentHistory.findIndex((p) => p.id === paymentId);
    if (paymentIndex === -1) return { success: false, message: '支付记录不存在' };

    const deletedPayment = paymentHistory[paymentIndex];
    paymentHistory.splice(paymentIndex, 1);

    let newExpiryDate = subscription.expiryDate;
    let newLastPaymentDate = subscription.lastPaymentDate;

    if (paymentHistory.length > 0) {
      const sortedByPeriodEnd = [...paymentHistory].sort((a, b) => {
        const dateA = a.periodEnd ? new Date(a.periodEnd) : new Date(0);
        const dateB = b.periodEnd ? new Date(b.periodEnd) : new Date(0);
        return Number(dateB) - Number(dateA);
      });

      if (sortedByPeriodEnd[0].periodEnd) {
        newExpiryDate = sortedByPeriodEnd[0].periodEnd;
      }

      const sortedByDate = [...paymentHistory].sort(
        (a, b) => Number(new Date(b.date)) - Number(new Date(a.date))
      );
      newLastPaymentDate = sortedByDate[0].date;
    } else {
      if (deletedPayment.periodStart) newExpiryDate = deletedPayment.periodStart;
      newLastPaymentDate =
        subscription.startDate || subscription.createdAt || subscription.expiryDate;
    }

    const updated = {
      ...subscription,
      expiryDate: newExpiryDate,
      paymentHistory,
      lastPaymentDate: newLastPaymentDate,
      updatedAt: new Date().toISOString()
    };

    await subRepo.save(env, updated);
    await recordSubscriptionChange(env, 'payment_delete', updated, { paymentId });

    return { success: true, subscription: updated, message: '支付记录已删除' };
  } catch (error) {
    console.error('删除支付记录失败:', error);
    return {
      success: false,
      message: '删除失败: ' + (error && error.message ? error.message : error)
    };
  }
}

/**
 * 更新支付记录。
 *
 * @param {string} subscriptionId
 * @param {string} paymentId
 * @param {{ date?: string, amount?: number, currency?: string, note?: string }} paymentData
 * @param {any} env
 */
async function updatePaymentRecord(subscriptionId, paymentId, paymentData, env) {
  try {
    const subscription = await subRepo.getById(env, subscriptionId);
    if (!subscription) return { success: false, message: '订阅不存在' };
    const config = await getConfig(env);
    const timezone = config.TIMEZONE || 'Asia/Shanghai';

    const paymentHistory = subscription.paymentHistory || [];
    const paymentIndex = paymentHistory.findIndex((p) => p.id === paymentId);
    if (paymentIndex === -1) return { success: false, message: '支付记录不存在' };

    const normalizedPaymentDate = parseOptionalDateInTimezone(paymentData.date, timezone);

    paymentHistory[paymentIndex] = {
      ...paymentHistory[paymentIndex],
      date: normalizedPaymentDate ? normalizedPaymentDate.toISOString() : paymentHistory[paymentIndex].date,
      amount:
        paymentData.amount !== undefined ? paymentData.amount : paymentHistory[paymentIndex].amount,
      currency:
        paymentData.currency ||
        paymentHistory[paymentIndex].currency ||
        subscription.currency ||
        'CNY',
      note: paymentData.note !== undefined ? paymentData.note : paymentHistory[paymentIndex].note
    };

    const sortedPayments = [...paymentHistory].sort(
      (a, b) => Number(new Date(b.date)) - Number(new Date(a.date))
    );
    const newLastPaymentDate = sortedPayments[0].date;

    const updated = {
      ...subscription,
      paymentHistory,
      lastPaymentDate: newLastPaymentDate,
      updatedAt: new Date().toISOString()
    };

    await subRepo.save(env, updated);
    await recordSubscriptionChange(env, 'payment_update', updated, { paymentId });

    return { success: true, subscription: updated, message: '支付记录已更新' };
  } catch (error) {
    console.error('更新支付记录失败:', error);
    return {
      success: false,
      message: '更新失败: ' + (error && error.message ? error.message : error)
    };
  }
}

/**
 * 仅修改指定业务字段，不触发周期/到期日期自动推算。
 * 用于订阅记录批量修改，保证未勾选字段保持原值。
 *
 * @param {string} id
 * @param {Record<string, any>} changes
 * @param {any} env
 */
async function patchSubscriptionFields(id, changes, env) {
  try {
    const existing = await subRepo.getById(env, id);
    if (!existing) return { success: false, message: '订阅不存在' };

    const allowed = new Set([
      'customType', 'category', 'memberLevel', 'users', 'points', 'amount', 'currency',
      'subscriptionMode', 'isActive', 'autoRenew', 'notes', 'periodValue', 'periodUnit'
    ]);
    const patch = {};
    Object.entries(changes || {}).forEach(([key, value]) => {
      if (!allowed.has(key)) return;
      if (['customType', 'category', 'memberLevel'].includes(key)) patch[key] = String(value == null ? '' : value).trim();
      else if (key === 'users') patch[key] = normalizeSubscriptionUsers(value);
      else if (key === 'points') patch[key] = value === '' || value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Number(value));
      else if (key === 'amount') patch[key] = value === '' || value == null || !Number.isFinite(Number(value)) ? null : Math.max(0, Number(value));
      else if (key === 'currency') patch[key] = String(value || existing.currency || 'CNY').trim().toUpperCase();
      else if (key === 'subscriptionMode') patch[key] = value === 'reset' ? 'reset' : 'cycle';
      else if (key === 'isActive') patch[key] = !!value;
      else if (key === 'periodUnit') patch[key] = ['single', 'day', 'month', 'year'].includes(value) ? value : existing.periodUnit;
      else if (key === 'periodValue') patch[key] = Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : existing.periodValue;
      else if (key === 'autoRenew') patch[key] = (patch.periodUnit || existing.periodUnit) === 'single' ? false : !!value;
      else if (key === 'notes') patch[key] = String(value == null ? '' : value);
    });

    if (patch.periodUnit === 'single') { patch.periodValue = 1; patch.autoRenew = false; }
    if (Object.keys(patch).length === 0) return { success: false, message: '没有可修改字段' };

    const updated = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString()
    };

    // 金额或币种批量调整时同步初始支付记录，但不改动续订历史。
    if (Object.prototype.hasOwnProperty.call(patch, 'amount') || Object.prototype.hasOwnProperty.call(patch, 'currency')) {
      const history = Array.isArray(existing.paymentHistory) ? existing.paymentHistory.map((item) => ({ ...item })) : [];
      const initialIndex = history.findIndex((item) => item.type === 'initial');
      if (initialIndex >= 0) {
        history[initialIndex].amount = updated.amount;
        history[initialIndex].currency = updated.currency || 'CNY';
        updated.paymentHistory = history;
      }
    }

    await subRepo.save(env, updated);
    await recordSubscriptionChange(env, 'bulk_update', updated, { fields: Object.keys(patch) });
    if (Object.prototype.hasOwnProperty.call(patch, 'category') && updated.category) await addCategory(env, updated.category);
    await syncSubscriptionMenuOptions(env, updated);
    return { success: true, subscription: updated };
  } catch (error) {
    console.error('[subscriptions] 批量字段修改失败:', error);
    return { success: false, message: error && error.message ? error.message : '批量修改失败' };
  }
}

/**
 * 启用/停用订阅。
 *
 * @param {string} id
 * @param {boolean} isActive
 * @param {any} env
 */
async function toggleSubscriptionStatus(id, isActive, env) {
  try {
    const existing = await subRepo.getById(env, id);
    if (!existing) return { success: false, message: '订阅不存在' };

    const updated = {
      ...existing,
      isActive: !!isActive,
      updatedAt: new Date().toISOString()
    };
    await subRepo.save(env, updated);
    await recordSubscriptionChange(env, 'status_change', updated, { isActive: !!isActive });

    return { success: true, subscription: updated };
  } catch (error) {
    console.error('[subscriptions] 切换状态失败:', error);
    return { success: false, message: '更新订阅状态失败' };
  }
}

/** Batch F：訂閱類型是否為「开会员」（接受繁體「開會員」）。 */
function isMembershipType(customType) {
  return ['开会员', '開會員'].includes(String(customType || '').trim());
}

function ledgerText(value) { return String(value == null ? '' : value).trim(); }
function ledgerNorm(value) { return ledgerText(value).toLowerCase(); }
function isNonEmptyValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function buildLedgerEntry({ record, input, eventType, source, idempotencyKey, occurredAt, amount, currency, metadata }) {
  const base = record || input || {};
  const users = Array.isArray(base.users) ? base.users.join(',') : ledgerText(base.users ?? base.user);
  return {
    idempotencyKey,
    eventType,
    source,
    subscriptionId: record?.id ? String(record.id) : null,
    name: ledgerText(base.name),
    customType: ledgerText(base.customType),
    category: ledgerText(base.category),
    memberLevel: ledgerText(base.memberLevel),
    points: base.points === '' || base.points == null ? null : Number(base.points),
    account: ledgerText(base.account),
    accountSerial: ledgerText(base.accountSerial),
    user: users,
    amount: amount === '' || amount == null ? null : Number(amount),
    currency: ledgerText(currency || base.currency) || 'CNY',
    periodValue: base.periodValue === '' || base.periodValue == null ? null : Number(base.periodValue),
    periodUnit: ledgerText(base.periodUnit),
    startDate: ledgerText(base.startDate) || null,
    expiryDate: ledgerText(base.expiryDate) || null,
    occurredAt: ledgerText(occurredAt) || new Date().toISOString(),
    recordedAt: new Date().toISOString(),
    snapshot: {
      subscription: {
        id: record?.id ? String(record.id) : null,
        name: ledgerText(base.name), customType: ledgerText(base.customType),
        category: ledgerText(base.category), memberLevel: ledgerText(base.memberLevel),
        points: base.points === '' || base.points == null ? null : Number(base.points),
        account: ledgerText(base.account), accountSerial: ledgerText(base.accountSerial),
        users: base.users ?? null,
        amount: amount === '' || amount == null ? null : Number(amount),
        currency: ledgerText(currency || base.currency) || 'CNY',
        periodValue: base.periodValue === '' || base.periodValue == null ? null : Number(base.periodValue),
        periodUnit: ledgerText(base.periodUnit),
        startDate: ledgerText(base.startDate) || null,
        expiryDate: ledgerText(base.expiryDate) || null,
        subscriptionMode: ledgerText(base.subscriptionMode),
        notes: ledgerText(base.notes)
      }
    },
    metadata: metadata || {}
  };
}

function importRowIdempotencyKey(input) {
  const fields = ['name','account','accountSerial','memberLevel','points','users','customType','category','amount','currency','subscriptionMode','startDate','periodValue','periodUnit','expiryDate','useLunar','endOfMonth','isActive','autoRenew','notes'];
  const stable = {};
  for (const field of fields) {
    let value = input?.[field];
    if (Array.isArray(value)) value = value.join(',');
    stable[field] = typeof value === 'string' ? value.trim() : (value ?? null);
  }
  return `import:${ledgerHashHex(JSON.stringify(stable))}`;
}

function findMembershipMatches(existingList, input) {
  const name = ledgerNorm(input.name);
  const account = ledgerNorm(input.account);
  const serial = ledgerNorm(input.accountSerial);
  const sameName = (existingList || []).filter((item) => ledgerNorm(item?.name) === name);
  if (account) {
    const byAccount = sameName.filter((item) => ledgerNorm(item?.account) === account);
    if (byAccount.length) return byAccount;
  }
  if (serial && serial !== '配音供应商') {
    return sameName.filter((item) => ledgerNorm(item?.accountSerial) === serial);
  }
  return [];
}

/**
 * Batch F 寫入路由：新增/匯入統一入口。
 * - 开会员/開會員：配對既有記錄則更新（非空覆寫、空欄保留、提醒保留、
 *   paymentHistory 追加），未命中新建；兩者都追加帳本。
 * - 其他類型（含空類型）：只寫帳本，不建目前記錄/提醒；無 D1 時失敗，
 *   避免資料遺失。
 * outcome: created|updated|history_only|duplicate|conflict|failed
 */
async function addSubscriptionRecord(input, env, options = {}) {
  const source = options.source || 'manual_create';
  const subscription = { ...(input || {}) };
  delete subscription.clientRequestId;
  delete subscription.importAccountToDatabase;
  if (!ledgerText(subscription.name) || !ledgerText(subscription.expiryDate)) {
    return { success: false, outcome: 'failed', message: '缺少必填字段' };
  }
  const membership = isMembershipType(subscription.customType);
  const idempotencyKey = options.idempotencyKey ||
    (source === 'excel_import' ? importRowIdempotencyKey(subscription)
      : options.clientRequestId ? `manual_create:${options.clientRequestId}`
      : `manual_create:${crypto.randomUUID()}`);

  // 先增量回填舊 paymentHistory，避免新付款與 legacy 回填重複/漏帳。
  try { await ensureLedgerBackfill(env); } catch (error) {
    console.error('[ledger] 回填失敗:', error);
    if (!membership) return { success: false, outcome: 'failed', code: 'ledger_unavailable', message: '訂閱歷史寫入失敗：' + (error?.message || error) };
  }

  const existingList = options.existingSubscriptions || await subRepo.listAll(env);
  const matches = membership ? findMembershipMatches(existingList, subscription) : [];

  if (hasD1Binding(env)) {
    try {
      if (await hasLedgerEntry(env, idempotencyKey)) {
        return {
          success: true, outcome: 'duplicate', duplicate: true,
          subscription: matches.length === 1 ? matches[0] : null,
          message: '重複記錄，已跳過（帳本已有此筆）'
        };
      }
    } catch (error) {
      console.error('[ledger] 判重查詢失敗:', error);
      if (!membership) return { success: false, outcome: 'failed', code: 'ledger_unavailable', message: '訂閱歷史寫入失敗：' + (error?.message || error) };
    }
  }

  if (!membership) {
    if (!hasD1Binding(env)) {
      return { success: false, outcome: 'failed', code: 'ledger_unavailable', message: '非「开会员」只寫入訂閱歷史，但 D1 未綁定，無法保存歷史' };
    }
    const entry = buildLedgerEntry({
      input: subscription, eventType: 'history_only', source, idempotencyKey,
      occurredAt: ledgerText(subscription.startDate) || new Date().toISOString(),
      amount: subscription.amount, currency: subscription.currency,
      metadata: { sourceRow: options.sourceRow ?? null, outcome: 'history_only' }
    });
    try {
      const appended = await appendLedgerEntries(env, [entry]);
      if (appended.duplicates > 0) return { success: true, outcome: 'duplicate', duplicate: true, ledgerEntry: entry, message: '重複記錄，已跳過（帳本已有此筆）' };
      if (appended.inserted === 0) return { success: false, outcome: 'failed', code: 'ledger_unavailable', message: '訂閱歷史寫入失敗' };
    } catch (error) {
      return { success: false, outcome: 'failed', code: 'ledger_unavailable', message: '訂閱歷史寫入失敗：' + (error?.message || error) };
    }
    if (subscription.category) { try { await addCategory(env, ledgerText(subscription.category)); } catch {} }
    await syncSubscriptionMenuOptions(env, subscription);
    return { success: true, outcome: 'history_only', subscription: null, ledgerEntry: entry, message: '已寫入訂閱歷史（未建立訂閱記錄）' };
  }

  if (matches.length > 1) {
    return {
      success: false, outcome: 'conflict', code: 'multiple_matches',
      matches: matches.map((item) => String(item.id)),
      message: `找到 ${matches.length} 筆同名同帳號/序號的既有記錄，需人工處理，未更新任何記錄`
    };
  }

  let result;
  let outcome;
  let payment = null;
  if (matches.length === 1) {
    const existing = matches[0];
    const mergedInput = { ...existing };
    const strip = new Set(['id','createdAt','paymentHistory','reminderRules','reminderRulesSummary','reminderUnit','reminderValue','reminderDays','reminderHours','password','passwordEncrypted']);
    for (const [key, value] of Object.entries(subscription)) {
      if (strip.has(key)) continue;
      if (isNonEmptyValue(value)) mergedInput[key] = value;
    }
    mergedInput.customType = ledgerText(subscription.customType);
    const amount = isNonEmptyValue(subscription.amount) ? subscription.amount : existing.amount;
    const currency = isNonEmptyValue(subscription.currency) ? subscription.currency : (existing.currency || 'CNY');
    const paymentDate = isNonEmptyValue(subscription.startDate) ? ledgerText(subscription.startDate) : new Date().toISOString();
    if (amount !== null && amount !== undefined && amount !== '') {
      payment = {
        id: crypto.randomUUID(), date: paymentDate, amount, currency,
        type: 'membership', note: source === 'excel_import' ? '匯入开会员' : '开会员',
        periodStart: isNonEmptyValue(subscription.startDate) ? ledgerText(subscription.startDate) : paymentDate,
        periodEnd: ledgerText(mergedInput.expiryDate)
      };
    }
    result = await updateSubscription(existing.id, mergedInput, env, {
      preserveEnteredDates: true,
      ...(payment ? { appendPayment: payment } : {})
    });
    outcome = 'updated';
    if (result.success && result.subscription && options.existingSubscriptions) {
      const idx = existingList.findIndex((item) => String(item.id) === String(existing.id));
      if (idx >= 0) existingList[idx] = result.subscription;
    }
  } else {
    result = await createSubscription(subscription, env, {
      historyAction: source === 'excel_import' ? 'import' : 'create',
      historyMetadata: { source, sourceRow: options.sourceRow ?? null }
    });
    outcome = 'created';
    if (result.success && result.subscription) {
      payment = (result.subscription.paymentHistory || []).find((item) => item.type === 'initial') || null;
      if (options.existingSubscriptions) existingList.push(result.subscription);
    }
  }
  if (!result.success || !result.subscription) {
    return { success: false, outcome: 'failed', message: result.message || '保存失敗' };
  }

  const entry = buildLedgerEntry({
    record: result.subscription, input: subscription,
    eventType: outcome === 'created' ? 'membership_create' : 'membership_update',
    source, idempotencyKey,
    occurredAt: payment?.date || ledgerText(subscription.startDate) || result.subscription.createdAt || new Date().toISOString(),
    amount: isNonEmptyValue(subscription.amount) ? subscription.amount : result.subscription.amount,
    currency: isNonEmptyValue(subscription.currency) ? subscription.currency : result.subscription.currency,
    metadata: {
      sourceRow: options.sourceRow ?? null, outcome,
      paymentId: payment?.id ? String(payment.id) : null,
      matchedSubscriptionId: outcome === 'updated' ? String(result.subscription.id) : null
    }
  });
  let ledgerFailed = false;
  try {
    const appended = await appendLedgerEntries(env, [entry]);
    if (appended.skipped) ledgerFailed = true;
    else if (appended.duplicates > 0) {
      return { success: true, outcome: 'duplicate', duplicate: true, subscription: result.subscription, ledgerEntry: entry, message: '重複記錄，已跳過（帳本已有此筆）' };
    }
  } catch (error) {
    console.error('[ledger] 开会员入帳失敗（記錄已保存）:', error);
    ledgerFailed = true;
    await markLedgerBackfillDirty(env);
  }
  return {
    success: true, outcome, subscription: result.subscription, ledgerEntry: entry,
    ...(ledgerFailed ? { ledgerFailed: true } : {})
  };
}


export {
  getAllSubscriptions,
  getSubscription,
  createSubscription,
  updateSubscription,
  deleteSubscription,
  manualRenewSubscription,
  deletePaymentRecord,
  updatePaymentRecord,
  toggleSubscriptionStatus,
  patchSubscriptionFields,
  syncLegacyReminderFields,
  isMembershipType,
  addSubscriptionRecord,
  buildLedgerEntry
};
