// ============================================================================
// timezone.ts — 时区格式化工具
// ============================================================================
// 本文件提供 UTC 时间戳到本地时间的格式化功能。
// 使用浏览器/Node.js 内置的 Intl API，无需额外依赖。
//
// 使用场景：
//   - task-scheduler.ts 在日志中显示任务执行时间
//   - 其他需要将 UTC 时间转换为人类可读格式的场景
// ============================================================================

/**
 * formatLocalTime — 将 UTC ISO 时间戳转换为本地化的显示字符串
 *
 * @param utcIso - UTC 格式的 ISO 时间戳（如 "2024-01-15T08:30:00.000Z"）
 * @param timezone - IANA 时区标识符（如 "Asia/Shanghai", "America/New_York"）
 * @returns 格式化后的本地时间字符串（如 "Jan 15, 2024, 4:30 PM"）
 *
 * 输出格式：en-US locale，包含年、月（缩写）、日、12 小时制时间
 */
export function formatLocalTime(utcIso: string, timezone: string): string {
  const date = new Date(utcIso);
  return date.toLocaleString('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}
