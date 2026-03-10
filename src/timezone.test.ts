// ============================================================================
// timezone.test.ts — formatLocalTime 函数的单元测试
// ============================================================================
// 测试 timezone.ts 中的 UTC 时间转本地时间格式化功能。
// 验证不同时区下的时间转换是否正确。
// ============================================================================

import { describe, it, expect } from 'vitest';

import { formatLocalTime } from './timezone.js';

// --- formatLocalTime 测试 ---

describe('formatLocalTime', () => {
  // 测试基本的 UTC 到本地时间转换
  // 2026-02-04T18:30:00Z 在纽约（EST, UTC-5）应为 1:30 PM
  it('converts UTC to local time display', () => {
    const result = formatLocalTime(
      '2026-02-04T18:30:00.000Z',
      'America/New_York',
    );
    expect(result).toContain('1:30');
    expect(result).toContain('PM');
    expect(result).toContain('Feb');
    expect(result).toContain('2026');
  });

  // 测试同一 UTC 时间在不同时区下产生不同的本地时间
  // 纽约夏令时 UTC-4，东京 UTC+9
  it('handles different timezones', () => {
    const utc = '2026-06-15T12:00:00.000Z';
    const ny = formatLocalTime(utc, 'America/New_York');
    const tokyo = formatLocalTime(utc, 'Asia/Tokyo');
    // 纽约夏令时（EDT）为 8:00 AM，东京为 9:00 PM
    expect(ny).toContain('8:00');
    expect(tokyo).toContain('9:00');
  });
});
