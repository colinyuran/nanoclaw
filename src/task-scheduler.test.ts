// ============================================================================
// task-scheduler.test.ts — 定时任务调度器的单元测试
// ============================================================================
// 测试 task-scheduler.ts 中的 computeNextRun 和 startSchedulerLoop 功能。
// 主要验证：
//   - 无效群组文件夹的任务会被暂停（防止重试风暴）
//   - 间隔任务的下次执行时间锚定到调度时间（防止时间漂移）
//   - 一次性任务执行后不再调度
//   - 错过多个间隔的任务能正确跳过到未来时间
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _initTestDatabase, createTask, getTaskById } from './db.js';
import {
  _resetSchedulerLoopForTests,
  computeNextRun,
  startSchedulerLoop,
} from './task-scheduler.js';

describe('task scheduler', () => {
  beforeEach(() => {
    _initTestDatabase(); // 使用内存数据库
    _resetSchedulerLoopForTests(); // 重置调度器状态
    vi.useFakeTimers(); // 使用假定时器控制时间推进
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 测试：无效群组文件夹的到期任务应被自动暂停
  // 防止无效任务反复重试导致资源浪费（retry churn）
  it('pauses due tasks with invalid group folders to prevent retry churn', async () => {
    createTask({
      id: 'task-invalid-folder',
      group_folder: '../../outside', // 路径遍历——无效文件夹名
      chat_jid: 'bad@g.us',
      prompt: 'run',
      schedule_type: 'once',
      schedule_value: '2026-02-22T00:00:00.000Z',
      context_mode: 'isolated',
      next_run: new Date(Date.now() - 60_000).toISOString(), // 已过期
      status: 'active',
      created_at: '2026-02-22T00:00:00.000Z',
    });

    // 模拟 enqueueTask——调用传入的回调函数
    const enqueueTask = vi.fn(
      (_groupJid: string, _taskId: string, fn: () => Promise<void>) => {
        void fn();
      },
    );

    // 启动调度器循环
    startSchedulerLoop({
      registeredGroups: () => ({}),
      getSessions: () => ({}),
      queue: { enqueueTask } as any,
      onProcess: () => {},
      sendMessage: async () => {},
    });

    await vi.advanceTimersByTimeAsync(10);

    // 验证任务被自动暂停
    const task = getTaskById('task-invalid-folder');
    expect(task?.status).toBe('paused');
  });

  // 测试：间隔任务的下次执行时间应锚定到原始调度时间
  // 防止时间漂移（drift）——每次执行后 next_run = 上次调度时间 + 间隔
  it('computeNextRun anchors interval tasks to scheduled time to prevent drift', () => {
    const scheduledTime = new Date(Date.now() - 2000).toISOString(); // 2 秒前
    const task = {
      id: 'drift-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: '60000', // 1 分钟间隔
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();

    // 应为 scheduledTime + 60s，而不是 Date.now() + 60s
    const expected = new Date(scheduledTime).getTime() + 60000;
    expect(new Date(nextRun!).getTime()).toBe(expected);
  });

  // 测试：一次性任务执行后 computeNextRun 应返回 null（不再调度）
  it('computeNextRun returns null for once-tasks', () => {
    const task = {
      id: 'once-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'once' as const,
      schedule_value: '2026-01-01T00:00:00.000Z',
      context_mode: 'isolated' as const,
      next_run: new Date(Date.now() - 1000).toISOString(),
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    expect(computeNextRun(task)).toBeNull();
  });

  // 测试：错过多个间隔的任务应正确跳过到未来时间
  // 如果任务错过了 10 个间隔，不应逐个补执行，而是直接跳到下一个未来时间点
  // 并且最终时间应对齐到原始调度网格上
  it('computeNextRun skips missed intervals without infinite loop', () => {
    const ms = 60000;
    const missedBy = ms * 10; // 错过了 10 个间隔
    const scheduledTime = new Date(Date.now() - missedBy).toISOString();

    const task = {
      id: 'skip-test',
      group_folder: 'test',
      chat_jid: 'test@g.us',
      prompt: 'test',
      schedule_type: 'interval' as const,
      schedule_value: String(ms),
      context_mode: 'isolated' as const,
      next_run: scheduledTime,
      last_run: null,
      last_result: null,
      status: 'active' as const,
      created_at: '2026-01-01T00:00:00.000Z',
    };

    const nextRun = computeNextRun(task);
    expect(nextRun).not.toBeNull();
    // 必须在未来
    expect(new Date(nextRun!).getTime()).toBeGreaterThan(Date.now());
    // 必须对齐到原始调度网格（偏移量为 0）
    const offset =
      (new Date(nextRun!).getTime() - new Date(scheduledTime).getTime()) % ms;
    expect(offset).toBe(0);
  });
});
