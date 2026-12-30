// 注：dashboard 业务逻辑较多，此处不启用 // @ts-check（依赖外部 currency 模块的复杂返回类型）
/**
 * 仪表盘统计 handler
 *
 * 改动：
 * - 用户时区从 config.TIMEZONE 读取（不再硬编码 'UTC'）
 * - schedulerStatus / schedulerStatusHistory 从新的 scheduler-logs.repo 取
 *   旧 'scheduler_status' / 'scheduler_status_history' 已废弃（迁移会清掉）
 *
 */
import { getAllSubscriptions } from '../../data/subscriptions.js';
import {
  getDynamicRates,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByName
} from '../../core/currency.js';
import { getCurrentTimeInTimezone, getTimezoneDateParts, MS_PER_DAY } from '../../core/time.js';
import * as schedulerLogsRepo from '../../data/scheduler-logs.repo.js';
import { hasD1Binding } from '../../data/d1-schema.js';
import { listLedgerEntriesSince } from '../../data/subscription-ledger.repo.js';

async function handleDashboardStats(env, config) {
  try {
    const subscriptions = await getAllSubscriptions(env);
    const timezone = (config && config.TIMEZONE) || 'UTC';

    /** 本次：从结构化日志库读最新调度状态 */
    let schedulerStatus = null;
    let schedulerStatusHistory = [];
    try {
      const recent = await schedulerLogsRepo.getRecent(env, 10);
      // v03.06.09 需求9：sched_log 原始欄位為 startedAt/sentCount/status，
      // 前端歷史列表讀 lastRunAt/sent——此前直接回原始條目導致全顯示
      // 「未知时间 · 未发送」。映射扁平欄位並保留原始欄位兼容。
      schedulerStatusHistory = recent.map((entry) => ({
        ...entry,
        lastRunAt: entry.startedAt,
        sent: Number(entry.sentCount || 0) > 0
      }));
      // 兼容老前端字段：转一份扁平结构
      if (recent.length > 0) {
        const head = recent[0];
        schedulerStatus = {
          lastRunAt: head.startedAt,
          timezone: head.timezone,
          currentHour: head.currentHour,
          configuredHours: head.configuredHours,
          shouldNotifyThisHour: head.inWindow,
          checkedSubscriptions: head.checkedCount,
          activeSubscriptions: head.checkedCount,
          expiringMatched: head.matchedCount,
          dedupeSkipped: head.dedupedCount,
          updatedSubscriptions: head.autoRenewedCount,
          sent: head.sentCount > 0,
          sendResult: {
            attempted: head.extra && head.extra.channelResults
              ? Object.keys(head.extra.channelResults).length
              : Number(head.sentCount || 0),
            successCount: Number(head.sentCount || 0),
            failedCount: head.extra && head.extra.channelResults
              ? Object.values(head.extra.channelResults).filter((ok) => !ok).length
              : 0
          },
          reason: head.reason,
          status: head.status,
          extra: head.extra
        };
      }
    } catch (error) {
      console.error('读取调度日志失败:', error);
    }

    const rates = await getDynamicRates(env);
    // Batch F：有 D1 時支出只讀帳本（含 legacy 回填與僅歷史金額），
    // 無 D1 fallback 舊 paymentHistory 口徑；兩者永不相加，避免雙計。
    let expenseSource = 'payment_history';
    let expenseRecords = subscriptions;
    if (hasD1Binding(env)) {
      const nowParts = getTimezoneDateParts(new Date(), timezone);
      const yearStart = `${nowParts.year}-01-01`;
      const prevMonth = nowParts.month === 1
        ? `${nowParts.year - 1}-12-01`
        : `${nowParts.year}-${String(nowParts.month - 1).padStart(2, '0')}-01`;
      const from = yearStart < prevMonth ? yearStart : prevMonth;
      const buffered = new Date(`${from}T00:00:00Z`);
      buffered.setUTCDate(buffered.getUTCDate() - 2);
      const entries = await listLedgerEntriesSince(env, buffered.toISOString().slice(0, 10));
      expenseRecords = entries.map((entry) => ({
        name: entry.name,
        customType: entry.customType,
        currency: entry.currency,
        paymentHistory: [{
          amount: entry.amount,
          date: entry.occurredAt,
          note: entry.metadata?.note || ''
        }]
      }));
      expenseSource = 'subscription_ledger';
    }
    const monthlyExpense = calculateMonthlyExpense(expenseRecords, timezone, rates);
    const yearlyExpense = calculateYearlyExpense(expenseRecords, timezone, rates);
    const recentPayments = getRecentPayments(expenseRecords, timezone);
    const upcomingRenewals = getUpcomingRenewals(subscriptions, timezone);
    const expenseByType = getExpenseByType(expenseRecords, timezone, rates);
    const expenseByName = getExpenseByName(expenseRecords, timezone, rates);

    const activeSubscriptions = subscriptions.filter((s) => s.isActive);
    const now = getCurrentTimeInTimezone(timezone);
    const sevenDaysLater = new Date(now.getTime() + 7 * MS_PER_DAY);
    const expiringSoon = activeSubscriptions.filter((s) => {
      const expiryDate = new Date(s.expiryDate);
      return expiryDate >= now && expiryDate <= sevenDaysLater;
    }).length;

    return new Response(
      JSON.stringify({
        success: true,
        data: {
          monthlyExpense,
          yearlyExpense,
          activeSubscriptions: {
            active: activeSubscriptions.length,
            total: subscriptions.length,
            expiringSoon
          },
          recentPayments,
          upcomingRenewals,
          expenseByType,
          expenseByName,
          schedulerStatus,
          schedulerStatusHistory,
          /** 新增：用户时区（前端可据此显示） */
          timezone,
          expenseSource
        }
      }),
      { headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('获取仪表盘统计失败:', error);
    return new Response(
      JSON.stringify({
        success: false,
        message: '获取统计数据失败: ' + (error && error.message ? error.message : error)
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
}

export { handleDashboardStats };
