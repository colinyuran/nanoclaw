// ============================================================================
// group-queue.test.ts — 群组队列测试
// ============================================================================
// 测试 group-queue.ts 中 GroupQueue 类的所有核心行为：
//   1. 每个群组同一时间只运行一个容器（单群组互斥）
//   2. 全局并发限制（MAX_CONCURRENT_CONTAINERS）
//   3. 任务优先于普通消息处理
//   4. 失败后指数退避重试
//   5. shutdown 后阻止新入队
//   6. 最大重试次数限制
//   7. 等待中的群组在有空闲槽位时被激活
//   8. 运行中任务的去重（防止调度器重复入队）
//   9. 空闲抢占机制（idle preemption）
// ============================================================================

// === vitest 测试框架 ===
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

// === 导入被测类 ===
import { GroupQueue } from './group-queue.js';

// ============================================================================
// Mock: 配置模块
// ============================================================================
// 控制测试中的并发限制
vi.mock('./config.js', () => ({
  DATA_DIR: '/tmp/nanoclaw-test-data',
  MAX_CONCURRENT_CONTAINERS: 2, // 最大同时运行 2 个容器
}));

// ============================================================================
// Mock: 文件系统模块
// ============================================================================
// mock sendMessage 和 closeStdin 使用的 fs 操作
// 这些操作通过文件系统与容器通信（IPC 文件）
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      mkdirSync: vi.fn(), // 创建 IPC 目录
      writeFileSync: vi.fn(), // 写入 IPC 文件（消息、关闭信号）
      renameSync: vi.fn(), // 原子重命名（用于 IPC 文件投递）
    },
  };
});

// ============================================================================
// 测试套件: GroupQueue
// ============================================================================
describe('GroupQueue', () => {
  let queue: GroupQueue;

  beforeEach(() => {
    vi.useFakeTimers(); // 使用虚拟计时器（可精确控制时间推进）
    queue = new GroupQueue(); // 每个测试创建新的队列实例
  });

  afterEach(() => {
    vi.useRealTimers(); // 恢复真实计时器
  });

  // --------------------------------------------------------------------------
  // 测试: 同一群组同时只运行一个容器
  // --------------------------------------------------------------------------
  it('only runs one container per group at a time', async () => {
    let concurrentCount = 0; // 当前并发数
    let maxConcurrent = 0; // 记录最大并发数

    const processMessages = vi.fn(async (groupJid: string) => {
      concurrentCount++;
      maxConcurrent = Math.max(maxConcurrent, concurrentCount);
      // 模拟异步处理耗时
      await new Promise((resolve) => setTimeout(resolve, 100));
      concurrentCount--;
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 同一群组入队两次
    queue.enqueueMessageCheck('group1@g.us');
    queue.enqueueMessageCheck('group1@g.us');

    // 推进时间让第一个处理完成
    await vi.advanceTimersByTimeAsync(200);

    // 第二次入队应该排队等待，不应并发执行
    expect(maxConcurrent).toBe(1);
  });

  // --------------------------------------------------------------------------
  // 测试: 遵守全局并发限制
  // --------------------------------------------------------------------------
  it('respects global concurrency limit', async () => {
    let activeCount = 0; // 当前活跃容器数
    let maxActive = 0; // 记录最大活跃数
    const completionCallbacks: Array<() => void> = []; // 手动控制完成

    const processMessages = vi.fn(async (groupJid: string) => {
      activeCount++;
      maxActive = Math.max(maxActive, activeCount);
      // 用 Promise + callback 数组实现手动控制完成时机
      await new Promise<void>((resolve) => completionCallbacks.push(resolve));
      activeCount--;
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 入队 3 个不同群组（全局限制为 2）
    queue.enqueueMessageCheck('group1@g.us');
    queue.enqueueMessageCheck('group2@g.us');
    queue.enqueueMessageCheck('group3@g.us');

    // 让 promise 执行
    await vi.advanceTimersByTimeAsync(10);

    // 只有 2 个活跃（MAX_CONCURRENT_CONTAINERS = 2）
    expect(maxActive).toBe(2);
    expect(activeCount).toBe(2);

    // 完成第一个 → 第三个应该启动
    completionCallbacks[0]();
    await vi.advanceTimersByTimeAsync(10);

    // 总共调用了 3 次 processMessages
    expect(processMessages).toHaveBeenCalledTimes(3);
  });

  // --------------------------------------------------------------------------
  // 测试: 任务优先于消息处理
  // --------------------------------------------------------------------------
  // 当同一群组有待处理的任务和消息时，任务应先执行
  it('drains tasks before messages for same group', async () => {
    const executionOrder: string[] = []; // 记录执行顺序
    let resolveFirst: () => void;

    const processMessages = vi.fn(async (groupJid: string) => {
      if (executionOrder.length === 0) {
        // 第一次调用：阻塞直到手动释放
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      executionOrder.push('messages');
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 开始处理消息（占据活跃槽位）
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 在容器活跃期间，同时入队一个任务和新消息
    const taskFn = vi.fn(async () => {
      executionOrder.push('task');
    });
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);
    queue.enqueueMessageCheck('group1@g.us');

    // 释放第一个处理
    resolveFirst!();
    await vi.advanceTimersByTimeAsync(10);

    // 执行顺序：先是第一次消息处理，然后任务优先于第二次消息检查
    expect(executionOrder[0]).toBe('messages'); // 第一次调用
    expect(executionOrder[1]).toBe('task'); // 任务优先执行
    // 消息检查会在任务完成后运行
  });

  // --------------------------------------------------------------------------
  // 测试: 失败后指数退避重试
  // --------------------------------------------------------------------------
  it('retries with exponential backoff on failure', async () => {
    let callCount = 0;

    const processMessages = vi.fn(async () => {
      callCount++;
      return false; // 返回 false 表示失败
    });

    queue.setProcessMessagesFn(processMessages);
    queue.enqueueMessageCheck('group1@g.us');

    // 第一次调用立即执行
    await vi.advanceTimersByTimeAsync(10);
    expect(callCount).toBe(1);

    // 第一次重试：5000ms 后（BASE_RETRY_MS * 2^0 = 5000ms）
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10);
    expect(callCount).toBe(2);

    // 第二次重试：10000ms 后（BASE_RETRY_MS * 2^1 = 10000ms）
    await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(10);
    expect(callCount).toBe(3);
  });

  // --------------------------------------------------------------------------
  // 测试: shutdown 后阻止新入队
  // --------------------------------------------------------------------------
  it('prevents new enqueues after shutdown', async () => {
    const processMessages = vi.fn(async () => true);
    queue.setProcessMessagesFn(processMessages);

    // 先执行 shutdown
    await queue.shutdown(1000);

    // shutdown 后尝试入队 → 应被忽略
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(100);

    expect(processMessages).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // 测试: 超过最大重试次数后停止重试
  // --------------------------------------------------------------------------
  it('stops retrying after MAX_RETRIES and resets', async () => {
    let callCount = 0;

    const processMessages = vi.fn(async () => {
      callCount++;
      return false; // 一直失败
    });

    queue.setProcessMessagesFn(processMessages);
    queue.enqueueMessageCheck('group1@g.us');

    // 初始调用
    await vi.advanceTimersByTimeAsync(10);
    expect(callCount).toBe(1);

    // MAX_RETRIES = 5 次重试
    // 退避延迟：5s → 10s → 20s → 40s → 80s
    const retryDelays = [5000, 10000, 20000, 40000, 80000];
    for (let i = 0; i < retryDelays.length; i++) {
      await vi.advanceTimersByTimeAsync(retryDelays[i] + 10);
      expect(callCount).toBe(i + 2);
    }

    // 5 次重试后（总共 6 次调用）应停止
    const countAfterMaxRetries = callCount;
    await vi.advanceTimersByTimeAsync(200000); // 等很长时间
    expect(callCount).toBe(countAfterMaxRetries); // 不再增加
  });

  // --------------------------------------------------------------------------
  // 测试: 槽位释放后激活等待中的群组
  // --------------------------------------------------------------------------
  it('drains waiting groups when active slots free up', async () => {
    const processed: string[] = []; // 记录已处理的群组
    const completionCallbacks: Array<() => void> = [];

    const processMessages = vi.fn(async (groupJid: string) => {
      processed.push(groupJid);
      await new Promise<void>((resolve) => completionCallbacks.push(resolve));
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 填满两个槽位
    queue.enqueueMessageCheck('group1@g.us');
    queue.enqueueMessageCheck('group2@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 入队第三个（应等待）
    queue.enqueueMessageCheck('group3@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 此时只有前两个被处理
    expect(processed).toEqual(['group1@g.us', 'group2@g.us']);

    // 释放一个槽位
    completionCallbacks[0]();
    await vi.advanceTimersByTimeAsync(10);

    // 第三个群组应该被激活
    expect(processed).toContain('group3@g.us');
  });

  // --------------------------------------------------------------------------
  // 测试: 运行中的任务去重（Issue #138）
  // --------------------------------------------------------------------------
  // 调度器可能在任务还在运行时再次发现同一个任务并尝试入队，
  // 这应该被静默忽略以避免重复执行
  it('rejects duplicate enqueue of a currently-running task', async () => {
    let resolveTask: () => void;
    let taskCallCount = 0;

    const taskFn = vi.fn(async () => {
      taskCallCount++;
      await new Promise<void>((resolve) => {
        resolveTask = resolve;
      });
    });

    // 启动任务（立即执行，有可用槽位）
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);
    await vi.advanceTimersByTimeAsync(10);
    expect(taskCallCount).toBe(1);

    // 调度器轮询时再次发现同一任务 → 应静默丢弃
    const dupFn = vi.fn(async () => {});
    queue.enqueueTask('group1@g.us', 'task-1', dupFn);
    await vi.advanceTimersByTimeAsync(10);

    // 重复的任务函数不应被调用
    expect(dupFn).not.toHaveBeenCalled();

    // 完成原始任务
    resolveTask!();
    await vi.advanceTimersByTimeAsync(10);

    // 总共只执行了一次
    expect(taskCallCount).toBe(1);
  });

  // --------------------------------------------------------------------------
  // 测试: 非空闲时不抢占容器
  // --------------------------------------------------------------------------
  // 当容器正在处理消息（非空闲）时，即使有新任务入队也不应抢占
  it('does NOT preempt active container when not idle', async () => {
    const fs = await import('fs');
    let resolveProcess: () => void;

    const processMessages = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveProcess = resolve;
      });
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 开始处理（占据活跃槽位）
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 注册进程信息（registerProcess 关联容器进程与群组）
    queue.registerProcess(
      'group1@g.us',
      {} as any, // 假的 ChildProcess
      'container-1', // 容器 ID
      'test-group', // 群组文件夹
    );

    // 在容器活跃但非空闲时入队任务
    const taskFn = vi.fn(async () => {});
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);

    // 检查是否写入了 _close 文件（关闭信号）
    const writeFileSync = vi.mocked(fs.default.writeFileSync);
    const closeWrites = writeFileSync.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].endsWith('_close'),
    );
    // 不应写入 _close（容器正在工作，不是空闲的）
    expect(closeWrites).toHaveLength(0);

    resolveProcess!();
    await vi.advanceTimersByTimeAsync(10);
  });

  // --------------------------------------------------------------------------
  // 测试: 空闲容器在有任务入队时被抢占
  // --------------------------------------------------------------------------
  // 当容器处于空闲等待状态（idleWaiting）且有任务需要执行时，
  // 应通过写入 _close 文件来优雅终止空闲容器，以便启动任务容器
  it('preempts idle container when task is enqueued', async () => {
    const fs = await import('fs');
    let resolveProcess: () => void;

    const processMessages = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveProcess = resolve;
      });
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 开始处理
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 注册进程并标记为空闲
    queue.registerProcess(
      'group1@g.us',
      {} as any,
      'container-1',
      'test-group',
    );
    queue.notifyIdle('group1@g.us'); // 标记容器为空闲状态

    // 清除之前的写入记录，然后入队任务
    const writeFileSync = vi.mocked(fs.default.writeFileSync);
    writeFileSync.mockClear();

    const taskFn = vi.fn(async () => {});
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);

    // _close 文件应该被写入（抢占空闲容器）
    const closeWrites = writeFileSync.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].endsWith('_close'),
    );
    expect(closeWrites).toHaveLength(1);

    resolveProcess!();
    await vi.advanceTimersByTimeAsync(10);
  });

  // --------------------------------------------------------------------------
  // 测试: sendMessage 重置空闲状态，后续任务不抢占
  // --------------------------------------------------------------------------
  // 当容器处于空闲状态后收到新用户消息（sendMessage），
  // 空闲状态应被重置（容器又在工作了），此时入队任务不应抢占
  it('sendMessage resets idleWaiting so a subsequent task enqueue does not preempt', async () => {
    const fs = await import('fs');
    let resolveProcess: () => void;

    const processMessages = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveProcess = resolve;
      });
      return true;
    });

    queue.setProcessMessagesFn(processMessages);
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(10);
    queue.registerProcess(
      'group1@g.us',
      {} as any,
      'container-1',
      'test-group',
    );

    // 容器进入空闲状态
    queue.notifyIdle('group1@g.us');

    // 新用户消息到达 → 重置空闲状态（Agent 开始处理新消息）
    queue.sendMessage('group1@g.us', 'hello');

    // 此时入队任务 → 不应抢占（Agent 正在处理消息）
    const writeFileSync = vi.mocked(fs.default.writeFileSync);
    writeFileSync.mockClear();

    const taskFn = vi.fn(async () => {});
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);

    const closeWrites = writeFileSync.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].endsWith('_close'),
    );
    // 不应写入 _close（消息重置了空闲状态）
    expect(closeWrites).toHaveLength(0);

    resolveProcess!();
    await vi.advanceTimersByTimeAsync(10);
  });

  // --------------------------------------------------------------------------
  // 测试: 任务容器不接受用户消息
  // --------------------------------------------------------------------------
  // 当容器正在执行定时任务时，sendMessage 应返回 false，
  // 这样用户消息会被排队等待，而不是发送到任务容器中
  it('sendMessage returns false for task containers so user messages queue up', async () => {
    let resolveTask: () => void;

    const taskFn = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveTask = resolve;
      });
    });

    // 启动一个任务（设置 isTaskContainer = true）
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);
    await vi.advanceTimersByTimeAsync(10);
    queue.registerProcess(
      'group1@g.us',
      {} as any,
      'container-1',
      'test-group',
    );

    // sendMessage 应返回 false — 用户消息不能发送到任务容器
    const result = queue.sendMessage('group1@g.us', 'hello');
    expect(result).toBe(false);

    resolveTask!();
    await vi.advanceTimersByTimeAsync(10);
  });

  // --------------------------------------------------------------------------
  // 测试: 容器变为空闲且有待处理任务时触发抢占
  // --------------------------------------------------------------------------
  // 如果先入队任务（此时容器不空闲，不抢占），之后容器变为空闲，
  // 此时应立即抢占空闲容器以执行待处理的任务
  it('preempts when idle arrives with pending tasks', async () => {
    const fs = await import('fs');
    let resolveProcess: () => void;

    const processMessages = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        resolveProcess = resolve;
      });
      return true;
    });

    queue.setProcessMessagesFn(processMessages);

    // 开始处理
    queue.enqueueMessageCheck('group1@g.us');
    await vi.advanceTimersByTimeAsync(10);

    // 注册进程，入队任务（此时不空闲 → 不抢占）
    queue.registerProcess(
      'group1@g.us',
      {} as any,
      'container-1',
      'test-group',
    );

    const writeFileSync = vi.mocked(fs.default.writeFileSync);
    writeFileSync.mockClear();

    const taskFn = vi.fn(async () => {});
    queue.enqueueTask('group1@g.us', 'task-1', taskFn);

    // 验证任务入队时没有写 _close
    let closeWrites = writeFileSync.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].endsWith('_close'),
    );
    expect(closeWrites).toHaveLength(0);

    // 现在容器变为空闲 → 应立即抢占（因为有待处理的任务）
    writeFileSync.mockClear();
    queue.notifyIdle('group1@g.us');

    closeWrites = writeFileSync.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].endsWith('_close'),
    );
    // 空闲到达时有待处理任务 → 写入 _close 抢占
    expect(closeWrites).toHaveLength(1);

    resolveProcess!();
    await vi.advanceTimersByTimeAsync(10);
  });
});
