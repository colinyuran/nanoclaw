// ============================================================================
// GroupQueue — 群组级并发队列与容器生命周期管理
// ============================================================================
// NanoClaw 对每个群组同时只允许一个容器运行（避免同一群组的并发写冲突），
// 同时全局限制并发容器数量（MAX_CONCURRENT_CONTAINERS，通常为 3）。
//
// 核心设计：
//   - 每个群组(groupJid) 维护独立的 GroupState，包含：
//     · 是否有活跃容器、是否在等待、是否是定时任务容器
//     · 待处理的消息标记、待处理的任务队列
//     · 当前容器的 ChildProcess 引用和容器名
//   - 全局维护 activeCount（当前运行的容器数）和 waitingGroups（等待槽位的群组队列）
//   - 当容器完成后，先检查同群组是否有更多任务/消息要处理（drainGroup），
//     再检查是否有其他群组在等待槽位（drainWaiting）
//
// 消息 vs 任务的优先级：
//   - 任务优先于消息（因为任务不会被重新发现，而消息会在下次轮询中重新出现）
//   - 同一任务不会被重复排队（通过 taskId 去重）
//
// 容器间通信（IPC）：
//   - sendMessage: 通过 IPC 文件向活跃容器发送追加消息
//   - closeStdin: 写入 _close 哨兵文件，通知容器结束当前会话
//   - notifyIdle: 容器完成工作后进入空闲等待状态，如果有待处理任务则立即中断
//
// 重试机制：
//   - 容器运行失败后指数退避重试（5s, 10s, 20s, 40s, 80s）
//   - 超过 MAX_RETRIES(5) 次后放弃，等待下一条新消息触发重试
//
// 优雅关闭：
//   - shutdown() 只设置标记，不主动杀容器
//   - 容器会通过自身的超时机制或空闲退出自然终结（--rm 标志确保自动清理）
// ============================================================================

// child_process.ChildProcess: 容器进程的引用（用于 registerProcess 追踪）
import { ChildProcess } from 'child_process';
// fs: 文件系统操作（IPC 消息文件的读写）
import fs from 'fs';
// path: 构建 IPC 目录路径
import path from 'path';

// DATA_DIR: 数据根目录（IPC 文件存放在 DATA_DIR/ipc/{groupFolder}/input/）
// MAX_CONCURRENT_CONTAINERS: 全局最大并发容器数（默认 3）
import { DATA_DIR, MAX_CONCURRENT_CONTAINERS } from './config.js';
import { logger } from './logger.js';

// ============================================================================
// 类型定义
// ============================================================================

// QueuedTask — 排队等待执行的定时任务
// fn 是实际执行函数（调用 runContainerAgent），由 task-scheduler.ts 传入
interface QueuedTask {
  id: string; // 任务 ID（用于去重）
  groupJid: string; // 所属群组 JID
  fn: () => Promise<void>; // 执行函数（启动容器并运行任务）
}

// 重试配置
const MAX_RETRIES = 5; // 最大重试次数
const BASE_RETRY_MS = 5000; // 基础重试间隔（5秒，每次翻倍：5s→10s→20s→40s→80s）

// GroupState — 每个群组的运行时状态
interface GroupState {
  active: boolean; // 是否有活跃容器正在运行
  idleWaiting: boolean; // 容器是否已完成工作、在等待 IPC 输入
  isTaskContainer: boolean; // 当前容器是否为定时任务容器（vs 消息处理容器）
  runningTaskId: string | null; // 当前正在运行的任务 ID（用于去重）
  pendingMessages: boolean; // 是否有待处理的新消息（布尔标记，不是队列）
  pendingTasks: QueuedTask[]; // 待处理的定时任务队列
  process: ChildProcess | null; // 当前容器的进程引用
  containerName: string | null; // 当前容器名（用于日志和 docker stop）
  groupFolder: string | null; // 群组文件夹名（用于 IPC 路径构建）
  retryCount: number; // 连续失败重试计数
}

// ============================================================================
// GroupQueue 类 — 群组级并发控制器
// ============================================================================
export class GroupQueue {
  // groups: JID → GroupState 映射（懒初始化，首次访问时创建）
  private groups = new Map<string, GroupState>();
  // activeCount: 当前活跃容器数（所有群组合计，不得超过 MAX_CONCURRENT_CONTAINERS）
  private activeCount = 0;
  // waitingGroups: 因达到并发上限而等待槽位的群组 JID 队列（FIFO）
  private waitingGroups: string[] = [];
  // processMessagesFn: 消息处理回调，由 index.ts 通过 setProcessMessagesFn 注入
  // 签名: (groupJid) => Promise<boolean>，返回 true 表示成功
  private processMessagesFn: ((groupJid: string) => Promise<boolean>) | null =
    null;
  // shuttingDown: 关闭标记，一旦设置则不再接受新任务/消息
  private shuttingDown = false;

  // =========================================================================
  // getGroup — 获取或创建群组状态（懒初始化模式）
  // =========================================================================
  private getGroup(groupJid: string): GroupState {
    let state = this.groups.get(groupJid);
    if (!state) {
      state = {
        active: false,
        idleWaiting: false,
        isTaskContainer: false,
        runningTaskId: null,
        pendingMessages: false,
        pendingTasks: [],
        process: null,
        containerName: null,
        groupFolder: null,
        retryCount: 0,
      };
      this.groups.set(groupJid, state);
    }
    return state;
  }

  // =========================================================================
  // setProcessMessagesFn — 注入消息处理回调
  // =========================================================================
  // 在 index.ts 的 main() 中调用，将 processGroupMessages 函数注入队列。
  // 这种依赖注入模式避免了循环依赖（group-queue ↔ index）。
  // =========================================================================
  setProcessMessagesFn(fn: (groupJid: string) => Promise<boolean>): void {
    this.processMessagesFn = fn;
  }

  // =========================================================================
  // enqueueMessageCheck — 将群组加入消息处理队列
  // =========================================================================
  // 由消息轮询循环（startMessageLoop）在发现新消息时调用。
  //
  // 三种情况：
  //   1. 群组已有活跃容器 → 设置 pendingMessages=true，容器结束后 drain 时处理
  //   2. 达到全局并发上限 → 设置 pendingMessages=true + 加入 waitingGroups 队列
  //   3. 有空闲槽位 → 立即启动容器处理（runForGroup）
  // =========================================================================
  enqueueMessageCheck(groupJid: string): void {
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    if (state.active) {
      state.pendingMessages = true;
      logger.debug({ groupJid }, 'Container active, message queued');
      return;
    }

    if (this.activeCount >= MAX_CONCURRENT_CONTAINERS) {
      state.pendingMessages = true;
      if (!this.waitingGroups.includes(groupJid)) {
        this.waitingGroups.push(groupJid);
      }
      logger.debug(
        { groupJid, activeCount: this.activeCount },
        'At concurrency limit, message queued',
      );
      return;
    }

    // 有空闲槽位：立即启动容器处理消息
    this.runForGroup(groupJid, 'messages').catch((err) =>
      logger.error({ groupJid, err }, 'Unhandled error in runForGroup'),
    );
  }

  // =========================================================================
  // enqueueTask — 将定时任务加入群组的任务队列
  // =========================================================================
  // 由 task-scheduler.ts 在任务到期时调用。
  //
  // 去重逻辑：检查 runningTaskId 和 pendingTasks 中是否已有相同 taskId
  // 如果群组容器正在空闲等待（idleWaiting），发送 _close 信号让它退出，
  // 以便 drainGroup 可以启动新的任务容器。
  // =========================================================================
  enqueueTask(groupJid: string, taskId: string, fn: () => Promise<void>): void {
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    // 去重：检查是否已在运行或已排队
    if (state.runningTaskId === taskId) {
      logger.debug({ groupJid, taskId }, 'Task already running, skipping');
      return;
    }
    if (state.pendingTasks.some((t) => t.id === taskId)) {
      logger.debug({ groupJid, taskId }, 'Task already queued, skipping');
      return;
    }

    if (state.active) {
      // 群组有活跃容器：将任务加入待处理队列
      state.pendingTasks.push({ id: taskId, groupJid, fn });
      if (state.idleWaiting) {
        // 容器正在空闲等待 → 发送关闭信号让它退出，以便 drain 时启动任务容器
        this.closeStdin(groupJid);
      }
      logger.debug({ groupJid, taskId }, 'Container active, task queued');
      return;
    }

    if (this.activeCount >= MAX_CONCURRENT_CONTAINERS) {
      state.pendingTasks.push({ id: taskId, groupJid, fn });
      if (!this.waitingGroups.includes(groupJid)) {
        this.waitingGroups.push(groupJid);
      }
      logger.debug(
        { groupJid, taskId, activeCount: this.activeCount },
        'At concurrency limit, task queued',
      );
      return;
    }

    // 有空闲槽位：立即运行任务
    this.runTask(groupJid, { id: taskId, groupJid, fn }).catch((err) =>
      logger.error({ groupJid, taskId, err }, 'Unhandled error in runTask'),
    );
  }

  // =========================================================================
  // registerProcess — 注册容器进程到群组状态
  // =========================================================================
  // 在 runContainerAgent 启动容器后调用，记录进程引用和容器名。
  // 用于 shutdown 时统计活跃容器、sendMessage 时定位 IPC 路径。
  // =========================================================================
  registerProcess(
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder?: string,
  ): void {
    const state = this.getGroup(groupJid);
    state.process = proc;
    state.containerName = containerName;
    if (groupFolder) state.groupFolder = groupFolder;
  }

  // =========================================================================
  // notifyIdle — 标记容器进入空闲等待状态
  // =========================================================================
  // 容器 Agent 完成当前工作后，通过 IPC 通知宿主它正在等待新输入。
  // 如果此时有待处理的任务，立即发送 _close 信号让容器退出，
  // 这样 drainGroup 可以启动新的任务容器。
  // =========================================================================
  notifyIdle(groupJid: string): void {
    const state = this.getGroup(groupJid);
    state.idleWaiting = true;
    if (state.pendingTasks.length > 0) {
      this.closeStdin(groupJid);
    }
  }

  // =========================================================================
  // sendMessage — 向活跃容器发送追加消息（通过 IPC 文件）
  // =========================================================================
  // 当群组有活跃的消息处理容器时，新消息可以直接追加到容器的输入目录，
  // 而不需要等容器结束再启动新的。
  //
  // IPC 文件协议：
  //   路径: DATA_DIR/ipc/{groupFolder}/input/{timestamp}-{random}.json
  //   内容: { type: 'message', text: '...' }
  //   写入策略: 先写 .tmp 再 rename（原子操作，防止读到半写文件）
  //
  // 不适用于任务容器（isTaskContainer=true），因为任务有自己的执行逻辑
  // 返回 true 表示发送成功，false 表示没有可用容器
  // =========================================================================
  sendMessage(groupJid: string, text: string): boolean {
    const state = this.getGroup(groupJid);
    if (!state.active || !state.groupFolder || state.isTaskContainer)
      return false;
    state.idleWaiting = false; // Agent 即将接收工作，不再空闲

    // 构建 IPC 输入目录路径
    const inputDir = path.join(DATA_DIR, 'ipc', state.groupFolder, 'input');
    try {
      fs.mkdirSync(inputDir, { recursive: true });
      // 文件名用时间戳+随机字符串保证唯一性和顺序
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`;
      const filepath = path.join(inputDir, filename);
      // 原子写入：先写临时文件，再 rename（防止容器读到半写文件）
      const tempPath = `${filepath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify({ type: 'message', text }));
      fs.renameSync(tempPath, filepath);
      return true;
    } catch {
      return false;
    }
  }

  // =========================================================================
  // closeStdin — 发送关闭信号给活跃容器
  // =========================================================================
  // 在 IPC 输入目录写入 _close 哨兵文件。
  // 容器端的 IPC watcher 检测到此文件后会优雅退出当前会话。
  // 用于：
  //   - 有待处理任务时中断空闲容器
  //   - enqueueTask 时容器正在 idleWaiting
  // =========================================================================
  closeStdin(groupJid: string): void {
    const state = this.getGroup(groupJid);
    if (!state.active || !state.groupFolder) return;

    const inputDir = path.join(DATA_DIR, 'ipc', state.groupFolder, 'input');
    try {
      fs.mkdirSync(inputDir, { recursive: true });
      fs.writeFileSync(path.join(inputDir, '_close'), '');
    } catch {
      // ignore
    }
  }

  // =========================================================================
  // runForGroup — 启动容器处理群组消息
  // =========================================================================
  // 核心执行流程：
  //   1. 标记群组为活跃状态，增加全局计数
  //   2. 调用 processMessagesFn（由 index.ts 注入的 processGroupMessages）
  //   3. 成功 → 重置重试计数；失败 → 触发指数退避重试
  //   4. finally: 清理状态，减少计数，调用 drainGroup 处理后续工作
  //
  // reason 参数用于日志区分：
  //   'messages' = 由新消息触发
  //   'drain'    = 由 drainGroup 排水触发（处理积压的 pendingMessages）
  // =========================================================================
  private async runForGroup(
    groupJid: string,
    reason: 'messages' | 'drain',
  ): Promise<void> {
    const state = this.getGroup(groupJid);
    // 标记群组为活跃状态
    state.active = true;
    state.idleWaiting = false;
    state.isTaskContainer = false;
    state.pendingMessages = false; // 清除待处理标记（即将处理）
    this.activeCount++;

    logger.debug(
      { groupJid, reason, activeCount: this.activeCount },
      'Starting container for group',
    );

    try {
      if (this.processMessagesFn) {
        const success = await this.processMessagesFn(groupJid);
        if (success) {
          state.retryCount = 0; // 成功：重置重试计数
        } else {
          this.scheduleRetry(groupJid, state); // 失败：安排重试
        }
      }
    } catch (err) {
      logger.error({ groupJid, err }, 'Error processing messages for group');
      this.scheduleRetry(groupJid, state); // 异常：安排重试
    } finally {
      // 清理群组状态
      state.active = false;
      state.process = null;
      state.containerName = null;
      state.groupFolder = null;
      this.activeCount--;
      // 检查并处理该群组的后续工作
      this.drainGroup(groupJid);
    }
  }

  // =========================================================================
  // runTask — 启动容器执行定时任务
  // =========================================================================
  // 与 runForGroup 类似，但执行的是定时任务而非消息处理。
  // 标记 isTaskContainer=true 和 runningTaskId，
  // 确保同一任务不会被重复执行。
  // =========================================================================
  private async runTask(groupJid: string, task: QueuedTask): Promise<void> {
    const state = this.getGroup(groupJid);
    state.active = true;
    state.idleWaiting = false;
    state.isTaskContainer = true;
    state.runningTaskId = task.id;
    this.activeCount++;

    logger.debug(
      { groupJid, taskId: task.id, activeCount: this.activeCount },
      'Running queued task',
    );

    try {
      await task.fn();
    } catch (err) {
      logger.error({ groupJid, taskId: task.id, err }, 'Error running task');
    } finally {
      // 清理任务相关状态
      state.active = false;
      state.isTaskContainer = false;
      state.runningTaskId = null;
      state.process = null;
      state.containerName = null;
      state.groupFolder = null;
      this.activeCount--;
      // 检查并处理该群组的后续工作
      this.drainGroup(groupJid);
    }
  }

  // =========================================================================
  // scheduleRetry — 容器失败后安排指数退避重试
  // =========================================================================
  // 退避公式: BASE_RETRY_MS * 2^(retryCount-1)
  //   第1次: 5s, 第2次: 10s, 第3次: 20s, 第4次: 40s, 第5次: 80s
  // 超过 MAX_RETRIES 后停止重试，但重置计数器：
  //   下一条新消息到达时会重新触发 enqueueMessageCheck，等于"被动重试"
  // =========================================================================
  private scheduleRetry(groupJid: string, state: GroupState): void {
    state.retryCount++;
    if (state.retryCount > MAX_RETRIES) {
      logger.error(
        { groupJid, retryCount: state.retryCount },
        'Max retries exceeded, dropping messages (will retry on next incoming message)',
      );
      state.retryCount = 0;
      return;
    }

    // 计算退避延迟: 5000 * 2^(n-1)
    const delayMs = BASE_RETRY_MS * Math.pow(2, state.retryCount - 1);
    logger.info(
      { groupJid, retryCount: state.retryCount, delayMs },
      'Scheduling retry with backoff',
    );
    setTimeout(() => {
      if (!this.shuttingDown) {
        this.enqueueMessageCheck(groupJid);
      }
    }, delayMs);
  }

  // =========================================================================
  // drainGroup — 容器结束后处理该群组的后续工作
  // =========================================================================
  // 优先级顺序：
  //   1. 先处理待处理任务（pendingTasks）— 任务不会被 DB 轮询重新发现
  //   2. 再处理待处理消息（pendingMessages）— 消息会在下次轮询中重新出现
  //   3. 两者都没有 → 释放槽位给其他等待的群组（drainWaiting）
  // =========================================================================
  private drainGroup(groupJid: string): void {
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    // 优先处理任务（任务从队列中取出后不会被重新发现）
    if (state.pendingTasks.length > 0) {
      const task = state.pendingTasks.shift()!;
      this.runTask(groupJid, task).catch((err) =>
        logger.error(
          { groupJid, taskId: task.id, err },
          'Unhandled error in runTask (drain)',
        ),
      );
      return;
    }

    // 其次处理待处理消息
    if (state.pendingMessages) {
      this.runForGroup(groupJid, 'drain').catch((err) =>
        logger.error(
          { groupJid, err },
          'Unhandled error in runForGroup (drain)',
        ),
      );
      return;
    }

    // 该群组没有待处理工作 → 检查是否有其他群组在等待槽位
    this.drainWaiting();
  }

  // =========================================================================
  // drainWaiting — 为等待槽位的群组分配空闲容器
  // =========================================================================
  // 从 waitingGroups 队列（FIFO）依次取出群组，
  // 在有空闲槽位时启动容器，直到队列清空或达到并发上限。
  // 同样遵循"任务优先于消息"的优先级。
  // =========================================================================
  private drainWaiting(): void {
    while (
      this.waitingGroups.length > 0 &&
      this.activeCount < MAX_CONCURRENT_CONTAINERS
    ) {
      const nextJid = this.waitingGroups.shift()!;
      const state = this.getGroup(nextJid);

      // 优先处理任务
      if (state.pendingTasks.length > 0) {
        const task = state.pendingTasks.shift()!;
        this.runTask(nextJid, task).catch((err) =>
          logger.error(
            { groupJid: nextJid, taskId: task.id, err },
            'Unhandled error in runTask (waiting)',
          ),
        );
      } else if (state.pendingMessages) {
        this.runForGroup(nextJid, 'drain').catch((err) =>
          logger.error(
            { groupJid: nextJid, err },
            'Unhandled error in runForGroup (waiting)',
          ),
        );
      }
      // 如果既无任务也无消息，跳过该群组（状态可能已变化）
    }
  }

  // =========================================================================
  // shutdown — 优雅关闭队列
  // =========================================================================
  // 设置 shuttingDown 标记阻止新任务进入，但不主动杀死活跃容器。
  // 容器会通过自身的超时机制或空闲退出自然终结，
  // Docker 的 --rm 标志确保容器退出后自动清理。
  // 这样做是为了避免在 WhatsApp 重连时误杀正在工作的 Agent。
  // =========================================================================
  async shutdown(_gracePeriodMs: number): Promise<void> {
    this.shuttingDown = true;

    // 统计活跃容器（仅记录日志，不执行 kill）
    // 容器会通过自身超时或 --rm 标志自动清理
    const activeContainers: string[] = [];
    for (const [jid, state] of this.groups) {
      if (state.process && !state.process.killed && state.containerName) {
        activeContainers.push(state.containerName);
      }
    }

    logger.info(
      { activeCount: this.activeCount, detachedContainers: activeContainers },
      'GroupQueue shutting down (containers detached, not killed)',
    );
  }
}
