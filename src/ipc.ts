// ============================================================================
// IPC — 容器与宿主之间的进程间通信
// ============================================================================
// 容器 Agent 运行在隔离的 Docker/Apple Container 中，无法直接调用宿主进程的函数。
// IPC（Inter-Process Communication）通过文件系统实现双向通信：
//
// 通信方向 1: 宿主 → 容器（在 group-queue.ts 中实现）
//   路径: DATA_DIR/ipc/{groupFolder}/input/
//   用途: 向活跃容器发送追加消息或关闭信号
//
// 通信方向 2: 容器 → 宿主（本文件实现）
//   路径: DATA_DIR/ipc/{groupFolder}/messages/ — 容器请求发送消息到聊天
//   路径: DATA_DIR/ipc/{groupFolder}/tasks/    — 容器请求创建/管理定时任务
//
// 安全模型：
//   - 容器的"身份"由 IPC 目录名决定（即 groupFolder），不可伪造
//   - 非主群组(isMain=false)只能操作自己的资源（发消息给自己的群组、管理自己的任务）
//   - 主群组(isMain=true)拥有跨群组权限（可发消息给任何群组、管理任何任务）
//   - 容器不能通过 IPC 设置 isMain 标志（defense in depth）
//
// 轮询机制：
//   startIpcWatcher 以 IPC_POLL_INTERVAL（默认 1 秒）间隔扫描所有群组的 IPC 目录，
//   读取 JSON 文件 → 处理 → 删除（或移到 errors/ 目录）
//
// 支持的 IPC 操作类型：
//   messages:
//     - type='message': 发送消息到指定 chatJid
//   tasks:
//     - type='schedule_task':   创建定时任务
//     - type='pause_task':      暂停任务
//     - type='resume_task':     恢复任务
//     - type='cancel_task':     删除任务
//     - type='update_task':     更新任务参数
//     - type='refresh_groups':  请求刷新群组元数据（仅主群组）
//     - type='register_group':  注册新群组（仅主群组）
// ============================================================================

// fs: 文件系统操作（读取/删除 IPC 文件）
import fs from 'fs';
// path: 构建 IPC 目录路径
import path from 'path';

// CronExpressionParser: 解析 cron 表达式，计算下次运行时间
import { CronExpressionParser } from 'cron-parser';

// DATA_DIR: 数据根目录（IPC 文件在 DATA_DIR/ipc/ 下）
// IPC_POLL_INTERVAL: IPC 轮询间隔（毫秒，默认 1000）
// TIMEZONE: 时区（用于 cron 表达式解析）
import { DATA_DIR, IPC_POLL_INTERVAL, TIMEZONE } from './config.js';
// AvailableGroup: 可用群组信息类型（用于 writeGroupsSnapshot）
import { AvailableGroup } from './container-runner.js';
// 数据库操作：定时任务的 CRUD
import { createTask, deleteTask, getTaskById, updateTask } from './db.js';
// isValidGroupFolder: 验证群组文件夹名安全性（防止路径遍历攻击）
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';

// ============================================================================
// IpcDeps — IPC 处理器的依赖注入接口
// ============================================================================
// 使用依赖注入避免 ipc.ts 与 index.ts 的循环依赖。
// 所有与外部系统的交互都通过此接口传入。
// ============================================================================
export interface IpcDeps {
  // 发送消息到指定聊天（调用通道的 sendMessage）
  sendMessage: (jid: string, text: string) => Promise<void>;
  // 获取当前已注册群组字典
  registeredGroups: () => Record<string, RegisteredGroup>;
  // 注册新群组（写入数据库 + 创建文件夹）
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  // 同步群组元数据（从通道拉取最新群组列表）
  syncGroups: (force: boolean) => Promise<void>;
  // 获取所有可用群组（包括未注册的）
  getAvailableGroups: () => AvailableGroup[];
  // 将群组快照写入容器可读的文件
  writeGroupsSnapshot: (
    groupFolder: string,
    isMain: boolean,
    availableGroups: AvailableGroup[],
    registeredJids: Set<string>,
  ) => void;
}

// 单例标记：防止重复启动 IPC 轮询
let ipcWatcherRunning = false;

// ============================================================================
// startIpcWatcher — 启动 IPC 轮询监听器
// ============================================================================
// 在 main() 启动时调用一次。以 IPC_POLL_INTERVAL 间隔循环扫描
// DATA_DIR/ipc/ 下所有群组子目录的 messages/ 和 tasks/ 文件夹。
//
// 流程：
//   1. 枚举 ipc/ 下所有子目录（每个对应一个群组的 folder 名）
//   2. 确定每个目录是否为主群组（通过 registeredGroups 中的 isMain 标记）
//   3. 读取 messages/*.json 并处理（发送消息后删除文件）
//   4. 读取 tasks/*.json 并处理（执行任务操作后删除文件）
//   5. 处理失败的文件移入 errors/ 目录（便于调试，不丢失数据）
//   6. setTimeout 安排下次轮询
// ============================================================================
export function startIpcWatcher(deps: IpcDeps): void {
  // 防止重复启动（例如 WhatsApp 重连时可能多次调用）
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  // 确保 IPC 根目录存在
  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  // 核心轮询函数：扫描所有群组的 IPC 目录
  const processIpcFiles = async () => {
    // 枚举 ipc/ 下所有子目录（排除 errors/ 目录）
    let groupFolders: string[];
    try {
      groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        const stat = fs.statSync(path.join(ipcBaseDir, f));
        return stat.isDirectory() && f !== 'errors';
      });
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
      return;
    }

    const registeredGroups = deps.registeredGroups();

    // 构建 folder → isMain 查找表（快速判断目录是否属于主群组）
    const folderIsMain = new Map<string, boolean>();
    for (const group of Object.values(registeredGroups)) {
      if (group.isMain) folderIsMain.set(group.folder, true);
    }

    for (const sourceGroup of groupFolders) {
      // 确定该目录是否属于主群组
      const isMain = folderIsMain.get(sourceGroup) === true;
      // 消息输出目录（容器 → 宿主）
      const messagesDir = path.join(ipcBaseDir, sourceGroup, 'messages');
      // 任务操作目录（容器 → 宿主）
      const tasksDir = path.join(ipcBaseDir, sourceGroup, 'tasks');

      // --- 处理消息类 IPC 文件 ---
      // 文件格式: { type: 'message', chatJid: '...', text: '...' }
      try {
        if (fs.existsSync(messagesDir)) {
          const messageFiles = fs
            .readdirSync(messagesDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of messageFiles) {
            const filePath = path.join(messagesDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              if (data.type === 'message' && data.chatJid && data.text) {
                // 授权检查：验证该群组是否有权向目标 chatJid 发送消息
                // 规则：主群组可以发任何消息；普通群组只能发给自己
                const targetGroup = registeredGroups[data.chatJid];
                if (
                  isMain ||
                  (targetGroup && targetGroup.folder === sourceGroup)
                ) {
                  await deps.sendMessage(data.chatJid, data.text);
                  logger.info(
                    { chatJid: data.chatJid, sourceGroup },
                    'IPC message sent',
                  );
                } else {
                  logger.warn(
                    { chatJid: data.chatJid, sourceGroup },
                    'Unauthorized IPC message attempt blocked',
                  );
                }
              }
              // 消息发送成功后删除 IPC 文件
              fs.unlinkSync(filePath);
            } catch (err) {
              // 消息处理失败：将文件移到 errors/ 目录（保留现场用于调试）
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC message',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC messages directory',
        );
      }

      // --- 处理任务类 IPC 文件 ---
      // 文件格式: { type: 'schedule_task'|'pause_task'|..., taskId: '...', ... }
      try {
        if (fs.existsSync(tasksDir)) {
          const taskFiles = fs
            .readdirSync(tasksDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of taskFiles) {
            const filePath = path.join(tasksDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              // Pass source group identity to processTaskIpc for authorization
              // sourceGroup 和 isMain 由目录路径确定，不可被容器伪造
              await processTaskIpc(data, sourceGroup, isMain, deps);
              // 任务处理成功后删除 IPC 文件
              fs.unlinkSync(filePath);
            } catch (err) {
              // 任务处理失败：将文件移到 errors/ 目录
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC task',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading IPC tasks directory');
      }
    }

    // 安排下次轮询（递归 setTimeout，而非 setInterval，确保处理完毕才安排下次）
    setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
  };

  // 启动首次轮询
  processIpcFiles();
  logger.info('IPC watcher started (per-group namespaces)');
}

// ============================================================================
// processTaskIpc — 处理容器发来的任务操作请求
// ============================================================================
// 根据 data.type 分发到不同的处理逻辑。
// 所有操作都有授权检查：非主群组只能操作自己的资源。
//
// 参数：
//   data        - 从 IPC JSON 文件解析的操作数据
//   sourceGroup - 发起请求的群组文件夹名（由目录路径确定，安全可信）
//   isMain      - 是否为主群组（由目录路径确定，安全可信）
//   deps        - 依赖注入的宿主函数
// ============================================================================
export async function processTaskIpc(
  data: {
    type: string;
    taskId?: string;
    prompt?: string;
    schedule_type?: string;
    schedule_value?: string;
    context_mode?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    // register_group 操作专用字段
    jid?: string; // 要注册的群组 JID
    name?: string; // 群组名称
    folder?: string; // 群组文件夹名
    trigger?: string; // 触发词模式
    requiresTrigger?: boolean;
    containerConfig?: RegisteredGroup['containerConfig'];
  },
  sourceGroup: string, // 由 IPC 目录路径确定的群组身份（安全可信）
  isMain: boolean, // 由目录路径确定的主群组标识（安全可信）
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();

  switch (data.type) {
    // =====================================================================
    // schedule_task — 创建新的定时任务
    // =====================================================================
    // 需要: prompt, schedule_type, schedule_value, targetJid
    // 授权: 非主群组只能为自己的 folder 创建任务
    // 流程:
    //   1. 从 targetJid 查找目标群组的 folder
    //   2. 根据 schedule_type 计算 next_run 时间
    //   3. 写入数据库
    // =====================================================================
    case 'schedule_task':
      if (
        data.prompt &&
        data.schedule_type &&
        data.schedule_value &&
        data.targetJid
      ) {
        // 从目标 JID 查找对应的已注册群组
        const targetJid = data.targetJid as string;
        const targetGroupEntry = registeredGroups[targetJid];

        if (!targetGroupEntry) {
          logger.warn(
            { targetJid },
            'Cannot schedule task: target group not registered',
          );
          break;
        }

        const targetFolder = targetGroupEntry.folder;

        // 授权检查：非主群组只能为自己创建任务
        if (!isMain && targetFolder !== sourceGroup) {
          logger.warn(
            { sourceGroup, targetFolder },
            'Unauthorized schedule_task attempt blocked',
          );
          break;
        }

        // 根据调度类型计算下次运行时间
        const scheduleType = data.schedule_type as 'cron' | 'interval' | 'once';

        let nextRun: string | null = null;
        if (scheduleType === 'cron') {
          // cron 表达式：用 cron-parser 计算下一个触发时间
          try {
            const interval = CronExpressionParser.parse(data.schedule_value, {
              tz: TIMEZONE,
            });
            nextRun = interval.next().toISOString();
          } catch {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid cron expression',
            );
            break;
          }
        } else if (scheduleType === 'interval') {
          // 间隔类型：schedule_value 是毫秒数，next_run = 当前时间 + 间隔
          const ms = parseInt(data.schedule_value, 10);
          if (isNaN(ms) || ms <= 0) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid interval',
            );
            break;
          }
          nextRun = new Date(Date.now() + ms).toISOString();
        } else if (scheduleType === 'once') {
          // 一次性任务：schedule_value 是 ISO 时间戳
          const date = new Date(data.schedule_value);
          if (isNaN(date.getTime())) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid timestamp',
            );
            break;
          }
          nextRun = date.toISOString();
        }

        // 生成任务 ID（如果未指定则自动生成）
        const taskId =
          data.taskId ||
          `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // context_mode: 'group'=共享群组会话上下文, 'isolated'=独立上下文
        const contextMode =
          data.context_mode === 'group' || data.context_mode === 'isolated'
            ? data.context_mode
            : 'isolated';
        createTask({
          id: taskId,
          group_folder: targetFolder,
          chat_jid: targetJid,
          prompt: data.prompt,
          schedule_type: scheduleType,
          schedule_value: data.schedule_value,
          context_mode: contextMode,
          next_run: nextRun,
          status: 'active',
          created_at: new Date().toISOString(),
        });
        logger.info(
          { taskId, sourceGroup, targetFolder, contextMode },
          'Task created via IPC',
        );
      }
      break;

    // =====================================================================
    // pause_task — 暂停定时任务
    // =====================================================================
    // 授权: 主群组可暂停任何任务；普通群组只能暂停自己 folder 的任务
    // =====================================================================
    case 'pause_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'paused' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task paused via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task pause attempt',
          );
        }
      }
      break;

    // =====================================================================
    // resume_task — 恢复已暂停的任务
    // =====================================================================
    case 'resume_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'active' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task resumed via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task resume attempt',
          );
        }
      }
      break;

    // =====================================================================
    // cancel_task — 删除定时任务（含运行日志）
    // =====================================================================
    case 'cancel_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isMain || task.group_folder === sourceGroup)) {
          deleteTask(data.taskId);
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task cancelled via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task cancel attempt',
          );
        }
      }
      break;

    // =====================================================================
    // update_task — 部分更新任务参数
    // =====================================================================
    // 可更新字段: prompt, schedule_type, schedule_value
    // 如果调度参数变化，自动重新计算 next_run
    // =====================================================================
    case 'update_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (!task) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Task not found for update',
          );
          break;
        }
        if (!isMain && task.group_folder !== sourceGroup) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task update attempt',
          );
          break;
        }

        const updates: Parameters<typeof updateTask>[1] = {};
        if (data.prompt !== undefined) updates.prompt = data.prompt;
        if (data.schedule_type !== undefined)
          updates.schedule_type = data.schedule_type as
            | 'cron'
            | 'interval'
            | 'once';
        if (data.schedule_value !== undefined)
          updates.schedule_value = data.schedule_value;

        // 如果调度参数变化了，重新计算 next_run
        if (data.schedule_type || data.schedule_value) {
          const updatedTask = {
            ...task,
            ...updates,
          };
          if (updatedTask.schedule_type === 'cron') {
            try {
              const interval = CronExpressionParser.parse(
                updatedTask.schedule_value,
                { tz: TIMEZONE },
              );
              updates.next_run = interval.next().toISOString();
            } catch {
              logger.warn(
                { taskId: data.taskId, value: updatedTask.schedule_value },
                'Invalid cron in task update',
              );
              break;
            }
          } else if (updatedTask.schedule_type === 'interval') {
            const ms = parseInt(updatedTask.schedule_value, 10);
            if (!isNaN(ms) && ms > 0) {
              updates.next_run = new Date(Date.now() + ms).toISOString();
            }
          }
        }

        updateTask(data.taskId, updates);
        logger.info(
          { taskId: data.taskId, sourceGroup, updates },
          'Task updated via IPC',
        );
      }
      break;

    // =====================================================================
    // refresh_groups — 刷新群组元数据（仅主群组可用）
    // =====================================================================
    // 请求宿主从所有通道重新同步群组列表，
    // 然后将更新后的快照写回容器可读的文件。
    // =====================================================================
    case 'refresh_groups':
      // 授权: 只有主群组可以请求刷新
      if (isMain) {
        logger.info(
          { sourceGroup },
          'Group metadata refresh requested via IPC',
        );
        await deps.syncGroups(true);
        // 同步完成后立即写入更新的快照文件，供容器读取
        const availableGroups = deps.getAvailableGroups();
        deps.writeGroupsSnapshot(
          sourceGroup,
          true,
          availableGroups,
          new Set(Object.keys(registeredGroups)),
        );
      } else {
        logger.warn(
          { sourceGroup },
          'Unauthorized refresh_groups attempt blocked',
        );
      }
      break;

    // =====================================================================
    // register_group — 注册新群组（仅主群组可用）
    // =====================================================================
    // 主群组 Agent 可以通过 IPC 注册新的群组到系统中。
    // 安全措施：
    //   - 只有主群组可以执行此操作
    //   - folder 名必须通过 isValidGroupFolder 安全校验
    //   - Agent 不能通过 IPC 设置 isMain 标志（防止权限提升）
    // =====================================================================
    case 'register_group':
      // 授权: 只有主群组可以注册新群组
      if (!isMain) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }
      if (data.jid && data.name && data.folder && data.trigger) {
        if (!isValidGroupFolder(data.folder)) {
          // 安全校验：拒绝包含 ../ 等危险字符的文件夹名
          logger.warn(
            { sourceGroup, folder: data.folder },
            'Invalid register_group request - unsafe folder name',
          );
          break;
        }
        // 纵深防御：不允许容器通过 IPC 设置 isMain（防止权限提升攻击）
        deps.registerGroup(data.jid, {
          name: data.name,
          folder: data.folder,
          trigger: data.trigger,
          added_at: new Date().toISOString(),
          containerConfig: data.containerConfig,
          requiresTrigger: data.requiresTrigger,
        });
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
