import { formatTimeInTimezone, getTimezoneDateParts } from '../../core/time.js';
import { lunarCalendar } from '../../core/lunar.js';

function resolveReminderSetting(subscription) {
  const defaultDays = subscription && subscription.reminderDays !== undefined ? Number(subscription.reminderDays) : 1;
  let unit = subscription && subscription.reminderUnit === 'hour' ? 'hour' : 'day';

  let value;
  if (unit === 'hour') {
    if (subscription && subscription.reminderValue !== undefined && subscription.reminderValue !== null && !isNaN(Number(subscription.reminderValue))) {
      value = Number(subscription.reminderValue);
    } else if (subscription && subscription.reminderHours !== undefined && subscription.reminderHours !== null && !isNaN(Number(subscription.reminderHours))) {
      value = Number(subscription.reminderHours);
    } else {
      value = 0;
    }
  } else {
    if (subscription && subscription.reminderValue !== undefined && subscription.reminderValue !== null && !isNaN(Number(subscription.reminderValue))) {
      value = Number(subscription.reminderValue);
    } else if (!isNaN(defaultDays)) {
      value = Number(defaultDays);
    } else {
      value = 1;
    }
  }

  if (value < 0 || isNaN(value)) {
    value = 0;
  }

  return { unit, value };
}

function shouldTriggerReminder(reminder, daysDiff, hoursDiff) {
  if (!reminder) {
    return false;
  }
  if (reminder.unit === 'hour') {
    if (reminder.value === 0) {
      return hoursDiff >= 0 && hoursDiff < 1;
    }
    return hoursDiff >= 0 && hoursDiff <= reminder.value;
  }
  if (reminder.value === 0) {
    return daysDiff === 0;
  }
  return daysDiff >= 0 && daysDiff <= reminder.value;
}

function formatNotificationContent(subscriptions, config) {
  const showLunar = config?.SHOW_LUNAR === true;
  const timezone = config?.TIMEZONE || 'UTC';
  const blocks = [];

  for (const sub of subscriptions) {
    const lines = [`⚠ ${sub.name}`];

    const periodUnitText = { day: '天', month: '月', year: '年' }[sub.periodUnit];
    let periodText = '';
    if (sub.periodUnit === 'single') {
      periodText = ' (周期: 单次)';
    } else if (sub.periodValue && periodUnitText) {
      periodText = ` (周期: ${sub.periodValue} ${periodUnitText})`;
    }
    if (sub.customType) {
      lines.push(`类型: ${sub.customType}${periodText}`);
    }

    if (sub.accountSerial) lines.push(`账号序号: ${sub.accountSerial}`);
    if (sub.account) lines.push(`账号 : ${sub.account}`);
    const users = String(sub.users || '').split(/[,，]/).map((u) => u.trim()).filter(Boolean).join(',');
    if (users) lines.push(`使用人 : ${users}`);

    const expiryDateObj = new Date(sub.expiryDate);
    const formattedExpiryDate = formatTimeInTimezone(expiryDateObj, timezone, 'date');
    let lunarExpiryText = '';
    if (showLunar) {
      const parts = getTimezoneDateParts(expiryDateObj, timezone);
      const lunarExpiry = lunarCalendar.solar2lunar(parts.year, parts.month, parts.day);
      if (lunarExpiry) lunarExpiryText = ` (农历: ${lunarExpiry.fullStr})`;
    }
    lines.push(`到期日期: ${formattedExpiryDate}${lunarExpiryText}`);
    lines.push(`自动续期: ${sub.autoRenew ? '是' : '否'}`);

    let statusText;
    if (sub.daysRemaining === 0) statusText = '今天到期！';
    else if (sub.daysRemaining === 1) statusText = '明天到期';
    else if (sub.daysRemaining < 0) statusText = `已过期 ${Math.abs(sub.daysRemaining)} 天`;
    else statusText = `${sub.daysRemaining} 天后到期`;
    lines.push(`到期状态: ${statusText}`);

    blocks.push(lines.join('\n'));
  }

  return blocks.join('\n\n');
}

export { resolveReminderSetting, shouldTriggerReminder, formatNotificationContent };
