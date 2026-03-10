// ============================================================================
// Task Scheduler — 定时任务调度器
// ============================================================================
// 负责定时任务的执行调度。与 IPC 模块配合工作：
//   - ipc.ts 负责任务的创建/修改/删除（Agent 通过 IPC 文件操作）
//   - task-scheduler.ts 负责轮询到期任务并执行
//
// 调度流程：
//   1. startSchedulerLoop 以 SCHEDULER_POLL_INTERVAL 间隔轮询 getDueTasks()
//   2. 到期任务通过 GroupQueue.enqueueTask() 排队执行
//   3. GroupQueue 在有空闲槽位时调用 runTask() 启动容器执行任务
//   4. 任务执行完成后：记录日志、计算下次运行时间、更新数据库
//
// 防漂移设计（computeNextRun）：
//   interval 类型的任务基于上次调度时间（而非当前时间）计算下次运行，
//   防止执行延迟导致的时间累积漂移。
//   例如：30 分钟间隔的任务，即使本次延迟了 5 分钟执行，
//   下次仍然在原定时间的 30 分钟后，而非延迟时间的 30 分钟后。
// ============================================================================

// ChildProcess: 容器进程类型（用于 onProcess 回调签名）
import { ChildProcess } from 'child_process';
// CronExpressionParser: 解析 cron 表达式并计算下次触发时间
import { CronExpressionParser } from 'cron-parser';
// fs: 创建群组目录
import fs from 'fs';

// ASSISTANT_NAME: 助手名称（传给容器用于消息前缀）
// SCHEDULER_POLL_INTERVAL: 调度器轮询间隔（毫秒，默认 30000 = 30 秒）
// TIMEZONE: 时区（用于 cron 表达式的时区感知解析）
import { ASSISTANT_NAME, SCHEDULER_POLL_INTERVAL, TIMEZONE } from './config.js';
// ContainerOutput: 容器输出类型（result, status, error 等）
// runContainerAgent: 启动容器执行 Agent
// writeTasksSnapshot: 将任务列表写入容器可读的快照文件
import {
  ContainerOutput,
  runContainerAgent,
  writeTasksSnapshot,
} from './container-runner.js';
// 数据库操作：获取/更新/记录任务
import {
  getAllTasks,
  getDueTasks,
  getTaskById,
  logTaskRun,
  updateTask,
  updateTaskAfterRun,
} from './db.js';
// GroupQueue: 群组级并发队列
import { GroupQueue } from './group-queue.js';
// resolveGroupFolderPath: 将群组文件夹名解析为绝对路径（含安全校验）
import { resolveGroupFolderPath } from './group-folder.js';
import { logger } from './logger.js';
// RegisteredGroup: 已注册群组类型
// ScheduledTask: 定时任务类型
import { RegisteredGroup, ScheduledTask } from './types.js';

// ============================================================================
// computeNextRun — 计算任务的下次运行时间
// ============================================================================
// 参数: task — 当前任务（包含 schedule_type, schedule_value, next_run）
// 返回: 下次运行的 ISO 时间字符串，或 null（一次性任务不再运行）
//
// 三种调度类型的计算逻辑：
//   'once':     返回 null（一次性任务执行后不再重复）
//   'cron':     用 cron-parser 解析表达式，返回下一个匹配时间
//   'interval': 基于上次调度时间 + 间隔计算，跳过所有已错过的时间点
//               防止漂移：总是以原始 next_run 为锚点，而非 Date.now()
// ============================================================================
export function computeNextRun(task: ScheduledTask): string | null {
  // 一次性任务：不再重复
  if (task.schedule_type === 'once') return null;

  const now = Date.now();

  if (task.schedule_type === 'cron') {
    // cron 类型：解析表达式，获取下一个匹配时间（时区感知）
    const interval = CronExpressionParser.parse(task.schedule_value, {
      tz: TIMEZONE,
    });
    return interval.next().toISOString();
  }

  if (task.schedule_type === 'interval') {
    // interval 类型：基于上次调度时间计算下次，防止漂移
    const ms = parseInt(task.schedule_value, 10);
    if (!ms || ms <= 0) {
      // 防御性处理：非法间隔值不能导致无限循环
      logger.warn(
        { taskId: task.id, value: task.schedule_value },
        'Invalid interval value',
      );
      // 退回到 1 分钟后重试
      return new Date(now + 60_000).toISOString();
    }
    // 以原始 next_run 为锚点，加上间隔
    // 如果错过了多个周期（例如系统关机期间），跳到未来最近的一个
    let next = new Date(task.next_run!).getTime() + ms;
    while (next <= now) {
      next += ms;
    }
    return new Date(next).toISOString();
  }

  return null;
}

// ============================================================================
// SchedulerDependencies — 调度器的依赖注入接口
// ============================================================================
// 与 IPC 类似，使用依赖注入避免循环依赖。
// ============================================================================
export interface SchedulerDependencies {
  // 获取当前已注册群组字典
  registeredGroups: () => Record<string, RegisteredGroup>;
  // 获取所有会话映射（group context 模式需要共享会话 ID）
  getSessions: () => Record<string, string>;
  // 群组队列（用于排队和并发控制）
  queue: GroupQueue;
  // 容器进程注册回调（通知 GroupQueue 追踪进程）
  onProcess: (
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder: string,
  ) => void;
  // 发送消息到聊天（任务结果需要发送给用户）
  sendMessage: (jid: string, text: string) => Promise<void>;
}

// ============================================================================
// runTask — 执行单个定时任务
// ============================================================================
// 核心执行流程：
//   1. 校验群组文件夹路径的合法性
//   2. 查找群组的 RegisteredGroup 信息
//   3. 写入任务快照（供容器内的 Agent 查阅）
//   4. 启动容器 Agent 执行任务提示词（prompt）
//   5. 流式处理容器输出：
//      - 收到 result → 发送给用户 → 安排关闭容器
//      - 收到 success → 通知 GroupQueue 容器空闲
//      - 收到 error → 记录错误
//   6. 记录执行日志到 task_run_logs 表
//   7. 计算并更新下次运行时间
//
// 特殊处理：
//   - context_mode='group': 使用群组的现有会话 ID（保持对话上下文连续）
//   - context_mode='isolated': 不传 sessionId（每次执行独立上下文）
//   - 任务容器在产生结果后 10 秒关闭（不等待 30 分钟空闲超时）
// ============================================================================
async function runTask(
  task: ScheduledTask,
  deps: SchedulerDependencies,
): Promise<void> {
  const startTime = Date.now();

  // 步骤 1: 校验并解析群组文件夹路径
  let groupDir: string;
  try {
    groupDir = resolveGroupFolderPath(task.group_folder);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // 非法路径：暂停任务（而非重复重试），记录错误日志
    updateTask(task.id, { status: 'paused' });
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder, error },
      'Task has invalid group folder',
    );
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error,
    });
    return;
  }
  // 确保群组目录存在
  fs.mkdirSync(groupDir, { recursive: true });

  logger.info(
    { taskId: task.id, group: task.group_folder },
    'Running scheduled task',
  );

  // 步骤 2: 查找该群组的注册信息
  const groups = deps.registeredGroups();
  const group = Object.values(groups).find(
    (g) => g.folder === task.group_folder,
  );

  if (!group) {
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder },
      'Group not found for task',
    );
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error: `Group not found: ${task.group_folder}`,
    });
    return;
  }

  // 步骤 3: 写入任务快照（供容器 Agent 查阅当前任务列表）
  const isMain = group.isMain === true;
  const tasks = getAllTasks();
  writeTasksSnapshot(
    task.group_folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  let result: string | null = null;
  let error: string | null = null;

  // 如果是 group context 模式，共享群组的现有会话 ID
  const sessions = deps.getSessions();
  const sessionId =
    task.context_mode === 'group' ? sessions[task.group_folder] : undefined;

  // 任务容器关闭延迟：产生结果后 10 秒关闭（而非等待 30 分钟空闲超时）
  // 短延迟是为了让 Agent 完成可能的最后几个 MCP 调用
  const TASK_CLOSE_DELAY_MS = 10000;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  // 安排容器关闭（幂等：只安排一次）
  const scheduleClose = () => {
    if (closeTimer) return; // 已经安排过了
    closeTimer = setTimeout(() => {
      logger.debug({ taskId: task.id }, 'Closing task container after result');
      deps.queue.closeStdin(task.chat_jid);
    }, TASK_CLOSE_DELAY_MS);
  };

  // 步骤 4: 启动容器 Agent 执行任务
  try {
    const output = await runContainerAgent(
      group,
      {
        prompt: task.prompt, // 任务提示词
        sessionId, // 可选的共享会话 ID
        groupFolder: task.group_folder,
        chatJid: task.chat_jid,
        isMain,
        isScheduledTask: true, // 标记为定时任务（影响容器配置）
        assistantName: ASSISTANT_NAME,
      },
      // 容器进程启动后的回调：注册到 GroupQueue 追踪
      (proc, containerName) =>
        deps.onProcess(task.chat_jid, proc, containerName, task.group_folder),
      // 流式输出回调：处理容器产生的增量输出
      async (streamedOutput: ContainerOutput) => {
        if (streamedOutput.result) {
          result = streamedOutput.result;
          // 将任务结果发送给用户
          await deps.sendMessage(task.chat_jid, streamedOutput.result);
          // 安排容器关闭（给 Agent 留 10 秒做最后的 MCP 调用）
          scheduleClose();
        }
        if (streamedOutput.status === 'success') {
          // 通知队列容器已空闲
          deps.queue.notifyIdle(task.chat_jid);
          // 即使没有 result（如纯 IPC 任务），也安排关闭
          scheduleClose();
        }
        if (streamedOutput.status === 'error') {
          error = streamedOutput.error || 'Unknown error';
        }
      },
    );

    // 容器结束后清理定时器
    if (closeTimer) clearTimeout(closeTimer);

    // 处理最终输出（流式回调可能已经处理过，这里做兜底）
    if (output.status === 'error') {
      error = output.error || 'Unknown error';
    } else if (output.result) {
      result = output.result;
    }

    logger.info(
      { taskId: task.id, durationMs: Date.now() - startTime },
      'Task completed',
    );
  } catch (err) {
    if (closeTimer) clearTimeout(closeTimer);
    error = err instanceof Error ? err.message : String(err);
    logger.error({ taskId: task.id, error }, 'Task failed');
  }

  // 步骤 5: 记录执行日志
  const durationMs = Date.now() - startTime;

  logTaskRun({
    task_id: task.id,
    run_at: new Date().toISOString(),
    duration_ms: durationMs,
    status: error ? 'error' : 'success',
    result,
    error,
  });

  // 步骤 6: 计算下次运行时间并更新数据库
  const nextRun = computeNextRun(task);
  // 结果摘要：取前 200 字符（避免数据库存储过长文本）
  const resultSummary = error
    ? `Error: ${error}`
    : result
      ? result.slice(0, 200)
      : 'Completed';
  // 更新任务状态（如果 nextRun 为 null，任务自动标记为 'completed'）
  updateTaskAfterRun(task.id, nextRun, resultSummary);
}

// 单例标记：防止重复启动调度器循环
let schedulerRunning = false;

// ============================================================================
// startSchedulerLoop — 启动定时任务调度循环
// ============================================================================
// 在 main() 启动时调用一次。以 SCHEDULER_POLL_INTERVAL 间隔：
//   1. 查询所有到期任务（getDueTasks: status='active' 且 next_run <= now）
//   2. 二次检查每个任务的状态（可能在查询后被 IPC 暂停/取消）
//   3. 通过 GroupQueue.enqueueTask 排队执行（遵循并发控制）
//
// 注意：任务的实际执行由 GroupQueue 控制，不一定立即开始。
// 如果群组已有活跃容器或达到全局并发上限，任务会排队等待。
// ============================================================================
export function startSchedulerLoop(deps: SchedulerDependencies): void {
  // 防止重复启动
  if (schedulerRunning) {
    logger.debug('Scheduler loop already running, skipping duplicate start');
    return;
  }
  schedulerRunning = true;
  logger.info('Scheduler loop started');

  const loop = async () => {
    try {
      // 查询到期任务
      const dueTasks = getDueTasks();
      if (dueTasks.length > 0) {
        logger.info({ count: dueTasks.length }, 'Found due tasks');
      }

      for (const task of dueTasks) {
        // 二次检查：任务可能在查询后被 IPC 暂停/取消
        const currentTask = getTaskById(task.id);
        if (!currentTask || currentTask.status !== 'active') {
          continue;
        }

        // 通过 GroupQueue 排队执行（遵循群组级和全局并发控制）
        deps.queue.enqueueTask(currentTask.chat_jid, currentTask.id, () =>
          runTask(currentTask, deps),
        );
      }
    } catch (err) {
      logger.error({ err }, 'Error in scheduler loop');
    }

    // 安排下次轮询（递归 setTimeout，确保本次处理完毕后才安排下次）
    setTimeout(loop, SCHEDULER_POLL_INTERVAL);
  };

  // 启动首次轮询
  loop();
}

/** @internal - 仅供测试使用。重置调度器循环标记。 */
export function _resetSchedulerLoopForTests(): void {
  schedulerRunning = false;
}
