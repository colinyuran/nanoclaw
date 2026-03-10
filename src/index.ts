// ============================================================================
// NanoClaw 主入口文件 (Orchestrator)
// ============================================================================
// 这是整个 NanoClaw 项目的核心协调器文件。
// 它负责：
//   1. 初始化所有子系统（数据库、通道、容器运行时、凭证代理等）
//   2. 运行消息轮询循环，从各通道（WhatsApp/Telegram/Slack 等）拉取新消息
//   3. 将消息路由到隔离的容器中运行的 Claude Agent
//   4. 将 Agent 的回复发送回对应的聊天群组
//
// 整体数据流：
//   Channels(通道) --> SQLite(数据库) --> Polling Loop(轮询) --> Container(容器/Agent) --> Response(回复)
// ============================================================================

import fs from 'fs';
import path from 'path';

// --- 配置常量导入 ---
// ASSISTANT_NAME: 助手名称（默认 "Andy"），用于触发词匹配（如 @Andy）
// CREDENTIAL_PROXY_PORT: 凭证代理端口，容器通过它访问 API 密钥
// IDLE_TIMEOUT: 容器空闲超时时间（默认 30 分钟），超时后关闭容器 stdin
// POLL_INTERVAL: 消息轮询间隔（默认 2000ms = 2 秒）
// TIMEZONE: 时区设置，用于定时任务和消息格式化
// TRIGGER_PATTERN: 触发正则表达式，匹配 "@助手名" 开头的消息
import {
  ASSISTANT_NAME,
  CREDENTIAL_PROXY_PORT,
  IDLE_TIMEOUT,
  POLL_INTERVAL,
  TIMEZONE,
  TRIGGER_PATTERN,
} from './config.js';

// --- 凭证代理 ---
// 启动 HTTP 代理服务器，容器中的 Agent 通过它安全地访问 API 密钥（如 Anthropic key）。
// 这样 API 密钥不需要直接挂载到容器中，提高安全性。
import { startCredentialProxy } from './credential-proxy.js';

// --- 通道自注册（副作用导入）---
// 这个导入没有使用任何导出值，但它的 side-effect 会触发所有已安装通道
// （如 WhatsApp、Telegram、Slack、Discord、Gmail）的自注册。
// 每个通道模块在被导入时会调用 registerChannel() 将自己注册到通道注册表中。
import './channels/index.js';

// --- 通道注册表 ---
// getChannelFactory: 根据通道名获取工厂函数，用于创建通道实例
// getRegisteredChannelNames: 获取所有已注册通道的名称列表
import {
  getChannelFactory,
  getRegisteredChannelNames,
} from './channels/registry.js';

// --- 容器运行器 ---
// runContainerAgent: 在隔离容器中启动 Claude Agent 并运行提示
// writeGroupsSnapshot / writeTasksSnapshot: 将群组/任务信息写入快照文件供容器内 Agent 读取
import {
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
} from './container-runner.js';

// --- 容器运行时管理 ---
// ensureContainerRuntimeRunning: 确保 Docker 或 Apple Container 已启动
// cleanupOrphans: 清理孤立的容器进程
// PROXY_BIND_HOST: 凭证代理绑定的主机地址
import {
  cleanupOrphans,
  ensureContainerRuntimeRunning,
  PROXY_BIND_HOST,
} from './container-runtime.js';

// --- 数据库操作 ---
// SQLite 数据库的所有 CRUD 操作：
//   - initDatabase: 初始化数据库表结构
//   - getNewMessages / getMessagesSince: 查询新消息 / 查询某时间点之后的消息
//   - storeMessage / storeChatMetadata: 存储消息 / 存储聊天元数据
//   - getRouterState / setRouterState: 读写路由器状态（如上次处理的时间戳）
//   - getAllSessions / setSession: 管理群组的 Agent 会话 ID
//   - getAllRegisteredGroups / setRegisteredGroup / getRegisteredGroup: 管理已注册群组
//   - getAllChats / getAllTasks: 查询所有聊天 / 所有定时任务
import {
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getMessagesSince,
  getNewMessages,
  getRegisteredGroup,
  getRouterState,
  initDatabase,
  setRegisteredGroup,
  setRouterState,
  setSession,
  storeChatMetadata,
  storeMessage,
} from './db.js';

// --- 群组队列 ---
// GroupQueue 实现了按群组的消息处理队列，并控制全局并发容器数量上限。
// 确保同一群组的消息按顺序处理，同时允许不同群组并行处理。
import { GroupQueue } from './group-queue.js';

// --- 群组文件夹 ---
// resolveGroupFolderPath: 将群组的 folder 名解析为绝对路径（在 groups/ 目录下）
import { resolveGroupFolderPath } from './group-folder.js';

// --- IPC (进程间通信) ---
// startIpcWatcher: 启动 IPC 文件监视器，容器内的 Agent 通过 IPC 文件与主进程通信
// （如请求发送消息、注册新群组、同步群组列表等）
import { startIpcWatcher } from './ipc.js';

// --- 消息路由 ---
// findChannel: 根据 JID（群组/聊天标识符）找到对应的通道
// formatMessages: 将数据库消息格式化为 Agent 可读的提示格式
// formatOutbound: 格式化出站消息（如去除内部标签）
import { findChannel, formatMessages, formatOutbound } from './router.js';

// --- 发送者白名单 ---
// isSenderAllowed: 检查发送者是否在白名单中
// isTriggerAllowed: 检查发送者是否允许触发 Agent
// loadSenderAllowlist: 加载白名单配置
// shouldDropMessage: 检查是否应丢弃该消息（drop 模式下非白名单用户的消息直接丢弃）
import {
  isSenderAllowed,
  isTriggerAllowed,
  loadSenderAllowlist,
  shouldDropMessage,
} from './sender-allowlist.js';

// --- 定时任务调度器 ---
// startSchedulerLoop: 启动定时任务轮询循环（每 60 秒检查一次是否有任务需要执行）
import { startSchedulerLoop } from './task-scheduler.js';

// --- 类型定义 ---
// Channel: 通道接口（connect、sendMessage、disconnect 等方法）
// NewMessage: 新消息的数据结构
// RegisteredGroup: 已注册群组的数据结构（名称、文件夹、触发词等）
import { Channel, NewMessage, RegisteredGroup } from './types.js';

// --- 日志 ---
// 使用 Pino 日志库，支持结构化日志输出
import { logger } from './logger.js';

// 为了向后兼容，在重构过渡期间重新导出这些工具函数
export { escapeXml, formatMessages } from './router.js';

// ============================================================================
// 模块级状态变量
// ============================================================================
// 这些变量在进程的整个生命周期内保持在内存中，并在启动时从 SQLite 数据库加载。

// lastTimestamp: 全局"已看到"消息的时间戳游标。
// 轮询循环只会获取此时间戳之后的新消息，避免重复处理。
let lastTimestamp = '';

// sessions: 群组文件夹 -> Claude Agent 会话 ID 的映射。
// 每个群组有独立的会话，Agent 可以在多轮对话中保持上下文。
let sessions: Record<string, string> = {};

// registeredGroups: 群组 JID -> 群组注册信息的映射。
// JID 是每个群组/聊天的唯一标识符（如 WhatsApp 的 "xxx@g.us"）。
// 只有已注册的群组才会被轮询和处理。
let registeredGroups: Record<string, RegisteredGroup> = {};

// lastAgentTimestamp: 群组 JID -> 该群组上次 Agent 处理完成的时间戳。
// 这是每个群组粒度的游标，用于确定哪些消息还未被 Agent 处理。
// 与 lastTimestamp（全局游标）不同，这个是每个群组独立的。
let lastAgentTimestamp: Record<string, string> = {};

// messageLoopRunning: 防止消息轮询循环被重复启动的守卫标志
let messageLoopRunning = false;

// channels: 当前活跃的通道实例数组（如 WhatsApp、Telegram 等）
const channels: Channel[] = [];

// queue: 群组消息处理队列。
// 控制全局最大并发容器数（默认 5），并确保同一群组的消息按顺序处理。
const queue = new GroupQueue();

// ============================================================================
// loadState() — 从数据库恢复内存状态
// ============================================================================
// 在程序启动时调用，从 SQLite 数据库中加载所有持久化状态到内存变量。
// 这样即使进程重启，也能从上次中断的位置继续处理，不会丢失或重复处理消息。
function loadState(): void {
  // 恢复全局消息游标（上次处理到的时间戳）
  lastTimestamp = getRouterState('last_timestamp') || '';
  // 恢复每个群组的 Agent 处理游标
  const agentTs = getRouterState('last_agent_timestamp');
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }
  // 恢复所有群组的会话 ID 映射
  sessions = getAllSessions();
  // 恢复所有已注册群组的信息
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

// ============================================================================
// saveState() — 将关键状态持久化到数据库
// ============================================================================
// 每次处理完消息后调用，将时间戳游标保存到数据库，
// 确保进程崩溃后重启时不会重复处理已处理的消息。
function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState('last_agent_timestamp', JSON.stringify(lastAgentTimestamp));
}

// ============================================================================
// registerGroup() — 注册一个新的聊天群组
// ============================================================================
// 当用户通过 IPC 或手动操作注册新群组时调用。
// 它会：
//   1. 验证群组文件夹路径的安全性（防止路径遍历攻击）
//   2. 将群组信息保存到内存和数据库
//   3. 在磁盘上创建群组目录（groups/{folder}/logs/）
function registerGroup(jid: string, group: RegisteredGroup): void {
  let groupDir: string;
  try {
    // resolveGroupFolderPath 会验证文件夹名不包含 ".." 等不安全路径
    groupDir = resolveGroupFolderPath(group.folder);
  } catch (err) {
    logger.warn(
      { jid, folder: group.folder, err },
      'Rejecting group registration with invalid folder',
    );
    return;
  }

  // 保存到内存映射和 SQLite 数据库
  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group);

  // 创建群组目录及日志子目录（recursive: true 确保父目录也会被创建）
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );
}

// ============================================================================
// getAvailableGroups() — 获取所有可用群组（供容器内 Agent 查看）
// ============================================================================
// 返回按最近活动排序的群组列表，Agent 可以用它来了解有哪些群组，
// 以及哪些已经注册、哪些还未注册。
/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.is_group)
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

// 内部测试辅助函数：允许测试代码直接设置 registeredGroups 状态
/** @internal - exported for testing */
export function _setRegisteredGroups(
  groups: Record<string, RegisteredGroup>,
): void {
  registeredGroups = groups;
}

// ============================================================================
// processGroupMessages() — 处理某个群组的所有待处理消息
// ============================================================================
// 这是消息处理的核心函数，由 GroupQueue 在轮到该群组时调用。
// 处理流程：
//   1. 查找该群组对应的通道（WhatsApp/Telegram 等）
//   2. 从数据库获取该群组自上次 Agent 处理以来的所有新消息
//   3. 检查是否需要触发词（非主群组需要 @助手名 才会触发）
//   4. 格式化消息并发送给容器中的 Agent
//   5. 将 Agent 的回复发送回群组
//   6. 如果出错且未发送过回复，则回滚游标以便重试
//
// 返回值：true 表示处理成功（或跳过），false 表示失败需重试
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;

  // 找到管理该 JID 的通道（每个 JID 属于特定的通道，如 WhatsApp 或 Telegram）
  const channel = findChannel(channels, chatJid);
  if (!channel) {
    logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
    return true;
  }

  // 主群组（isMain=true）是控制群组，不需要触发词，所有消息都会被处理
  const isMainGroup = group.isMain === true;

  // 获取该群组自上次 Agent 处理以来的所有未处理消息
  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(
    chatJid,
    sinceTimestamp,
    ASSISTANT_NAME,
  );

  if (missedMessages.length === 0) return true;

  // 非主群组需要检查是否有触发词（@助手名）
  // requiresTrigger 默认为 true（群组聊天），false（私聊）
  if (!isMainGroup && group.requiresTrigger !== false) {
    const allowlistCfg = loadSenderAllowlist();
    // 检查是否有任何消息包含触发词，且发送者有权限触发
    const hasTrigger = missedMessages.some(
      (m) =>
        TRIGGER_PATTERN.test(m.content.trim()) &&
        (m.is_from_me || isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
    );
    if (!hasTrigger) return true; // 没有触发词，跳过
  }

  // 将消息格式化为 Agent 可读的提示文本
  const prompt = formatMessages(missedMessages, TIMEZONE);

  // 先行推进游标（乐观更新），保存旧游标以便失败时回滚
  // 这样做是为了防止轮询循环中 startMessageLoop 的"管道"路径重复获取这些消息
  const previousCursor = lastAgentTimestamp[chatJid] || '';
  lastAgentTimestamp[chatJid] =
    missedMessages[missedMessages.length - 1].timestamp;
  saveState();

  logger.info(
    { group: group.name, messageCount: missedMessages.length },
    'Processing messages',
  );

  // --- 空闲超时计时器 ---
  // 如果 Agent 在 IDLE_TIMEOUT（默认 30 分钟）内没有产出新结果，
  // 则关闭容器的 stdin，让 Agent 优雅退出。
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug(
        { group: group.name },
        'Idle timeout, closing container stdin',
      );
      queue.closeStdin(chatJid);
    }, IDLE_TIMEOUT);
  };

  // 设置"正在输入"状态，让用户知道 Agent 正在处理
  await channel.setTyping?.(chatJid, true);
  let hadError = false;
  let outputSentToUser = false; // 追踪是否已向用户发送过输出

  // 调用 runAgent 在容器中运行 Claude Agent，并提供流式回调
  const output = await runAgent(group, prompt, chatJid, async (result) => {
    // --- 流式输出回调 ---
    // Agent 每产出一段结果就会调用这个回调
    if (result.result) {
      const raw =
        typeof result.result === 'string'
          ? result.result
          : JSON.stringify(result.result);
      // 去除 <internal>...</internal> 标签 — Agent 用这些标签包裹内部推理过程，不应发给用户
      const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
      logger.info({ group: group.name }, `Agent output: ${raw.slice(0, 200)}`);
      if (text) {
        // 通过通道将 Agent 的回复发送回群组
        await channel.sendMessage(chatJid, text);
        outputSentToUser = true;
      }
      // 收到实际结果后重置空闲计时器（result: null 的会话更新标记不重置）
      resetIdleTimer();
    }

    // Agent 完成处理，通知队列该群组现在空闲
    if (result.status === 'success') {
      queue.notifyIdle(chatJid);
    }

    if (result.status === 'error') {
      hadError = true;
    }
  });

  // 处理完成，关闭"正在输入"状态并清理计时器
  await channel.setTyping?.(chatJid, false);
  if (idleTimer) clearTimeout(idleTimer);

  // --- 错误处理与游标回滚逻辑 ---
  if (output === 'error' || hadError) {
    // 如果已经向用户发送了部分回复，则不回滚游标。
    // 因为回滚会导致重新处理，用户会收到重复消息。
    if (outputSentToUser) {
      logger.warn(
        { group: group.name },
        'Agent error after output was sent, skipping cursor rollback to prevent duplicates',
      );
      return true;
    }
    // 没有发送过回复，安全回滚游标，下次重试时会重新处理这些消息
    lastAgentTimestamp[chatJid] = previousCursor;
    saveState();
    logger.warn(
      { group: group.name },
      'Agent error, rolled back message cursor for retry',
    );
    return false; // 返回 false 表示需要重试
  }

  return true; // 成功
}

// ============================================================================
// runAgent() — 在隔离容器中运行 Claude Agent
// ============================================================================
// 这是实际启动容器并运行 Agent 的函数。
// 处理流程：
//   1. 准备上下文数据：将当前任务列表和群组列表写入快照文件，供 Agent 在容器内读取
//   2. 调用 runContainerAgent 启动容器（Docker 或 Apple Container）
//   3. 通过流式回调接收 Agent 的输出
//   4. 追踪会话 ID 以实现多轮对话
//
// 参数：
//   group: 目标群组信息
//   prompt: 格式化后的用户消息
//   chatJid: 群组的唯一标识
//   onOutput: 流式输出回调，每当 Agent 产出结果时调用
async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<'success' | 'error'> {
  const isMain = group.isMain === true;
  // 获取该群组之前的会话 ID（如果有的话），用于恢复多轮对话上下文
  const sessionId = sessions[group.folder];

  // 将当前所有定时任务写入快照文件，Agent 可在容器内读取
  // 主群组可以看到所有任务，非主群组只能看到自己的任务
  const tasks = getAllTasks();
  writeTasksSnapshot(
    group.folder,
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

  // 将可用群组列表写入快照文件（同样，主群组可见范围更大）
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  // 包装 onOutput 回调，额外追踪会话 ID 的更新。
  // Agent 可能会创建新会话或更新会话 ID，需要保存下来以维持对话连续性。
  const wrappedOnOutput = onOutput
    ? async (output: ContainerOutput) => {
        if (output.newSessionId) {
          sessions[group.folder] = output.newSessionId;
          setSession(group.folder, output.newSessionId);
        }
        await onOutput(output);
      }
    : undefined;

  try {
    // 启动容器并运行 Agent
    // runContainerAgent 会：
    //   - 构建容器挂载点（群组目录、IPC 目录等）
    //   - 启动容器进程
    //   - 通过 stdin 发送提示，通过 stdout 接收输出
    const output = await runContainerAgent(
      group,
      {
        prompt,
        sessionId,
        groupFolder: group.folder,
        chatJid,
        isMain,
        assistantName: ASSISTANT_NAME,
      },
      // 注册容器进程到队列，以便队列可以管理它（如发送新消息到 stdin、关闭 stdin 等）
      (proc, containerName) =>
        queue.registerProcess(chatJid, proc, containerName, group.folder),
      wrappedOnOutput,
    );

    // 处理最终输出中的会话 ID 更新
    if (output.newSessionId) {
      sessions[group.folder] = output.newSessionId;
      setSession(group.folder, output.newSessionId);
    }

    if (output.status === 'error') {
      logger.error(
        { group: group.name, error: output.error },
        'Container agent error',
      );
      return 'error';
    }

    return 'success';
  } catch (err) {
    logger.error({ group: group.name, err }, 'Agent error');
    return 'error';
  }
}

// ============================================================================
// startMessageLoop() — 主消息轮询循环
// ============================================================================
// 这是 NanoClaw 的"心跳"。它每 POLL_INTERVAL（默认 2 秒）执行一次：
//   1. 从数据库查询所有已注册群组中比 lastTimestamp 更新的消息
//   2. 按群组分组消息
//   3. 对于每个有新消息的群组：
//      a. 检查是否需要触发词
//      b. 尝试将消息"管道"到已运行的容器（如果该群组有活跃容器）
//      c. 如果没有活跃容器，则入队等待新容器处理
//   4. 等待 POLL_INTERVAL 后重复
//
// 注意：这是一个无限循环，只有在进程退出时才会停止。
async function startMessageLoop(): Promise<void> {
  // 防止重复启动（如果已经有一个轮询循环在运行）
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`NanoClaw running (trigger: @${ASSISTANT_NAME})`);

  // 无限轮询循环
  while (true) {
    try {
      // 获取所有已注册群组的 JID
      const jids = Object.keys(registeredGroups);
      // 从数据库获取在 lastTimestamp 之后到达的新消息
      const { messages, newTimestamp } = getNewMessages(
        jids,
        lastTimestamp,
        ASSISTANT_NAME,
      );

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // 立即推进全局"已看到"游标，确保下次轮询不会重复获取这些消息
        lastTimestamp = newTimestamp;
        saveState();

        // 按群组 JID 对消息进行分组
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        // 遍历每个有新消息的群组
        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const channel = findChannel(channels, chatJid);
          if (!channel) {
            logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
            continue;
          }

          const isMainGroup = group.isMain === true;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // 对于非主群组，只在有触发词时才触发 Agent。
          // 不含触发词的消息会积累在数据库中，等到下次有触发词时作为上下文一起发送。
          if (needsTrigger) {
            const allowlistCfg = loadSenderAllowlist();
            const hasTrigger = groupMessages.some(
              (m) =>
                TRIGGER_PATTERN.test(m.content.trim()) &&
                (m.is_from_me ||
                  isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
            );
            if (!hasTrigger) continue; // 没有触发词，跳过该群组
          }

          // 拉取自 lastAgentTimestamp 以来的所有消息（包括之前积累的非触发消息）
          // 这样 Agent 能看到完整的上下文，而不仅仅是触发消息本身
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          const messagesToSend =
            allPending.length > 0 ? allPending : groupMessages;
          const formatted = formatMessages(messagesToSend, TIMEZONE);

          // 尝试"管道"模式：如果该群组已有活跃的容器在运行，
          // 直接将新消息通过 stdin 管道发送到该容器，无需启动新容器。
          if (queue.sendMessage(chatJid, formatted)) {
            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            // 更新该群组的 Agent 处理游标
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            // 显示"正在输入"指示器
            channel
              .setTyping?.(chatJid, true)
              ?.catch((err) =>
                logger.warn({ chatJid, err }, 'Failed to set typing indicator'),
              );
          } else {
            // 没有活跃容器 — 入队等待。
            // GroupQueue 会在有可用容器槽位时调用 processGroupMessages 来处理。
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      // 轮询循环中的错误不应该导致整个进程退出，
      // 而是记录日志后继续下一轮轮询
      logger.error({ err }, 'Error in message loop');
    }
    // 等待 POLL_INTERVAL（默认 2 秒）后进入下一轮轮询
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

// ============================================================================
// recoverPendingMessages() — 启动恢复：检查是否有未处理的消息
// ============================================================================
// 处理以下崩溃场景：进程在推进 lastTimestamp 之后、但在 Agent 处理消息之前崩溃。
// 此时 lastTimestamp 已经跳过了这些消息，但 Agent 还没有处理它们。
// 这个函数通过检查每个群组的 lastAgentTimestamp 来发现这些"漏网"消息，
// 并将它们重新入队处理。
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

// 确保容器运行时（Docker 或 Apple Container）已启动，并清理孤立容器
function ensureContainerSystemRunning(): void {
  ensureContainerRuntimeRunning();
  cleanupOrphans();
}

// ============================================================================
// main() — 主启动函数
// ============================================================================
// 按顺序初始化所有子系统，是整个应用的启动入口。
// 启动顺序：
//   1. 确保容器运行时可用
//   2. 初始化 SQLite 数据库
//   3. 从数据库加载状态
//   4. 启动凭证代理（HTTP 代理，容器通过它安全访问 API 密钥）
//   5. 注册优雅关闭处理器（SIGTERM/SIGINT）
//   6. 创建并连接所有消息通道（WhatsApp/Telegram/Slack 等）
//   7. 启动定时任务调度器
//   8. 启动 IPC 文件监视器
//   9. 设置群组队列的消息处理函数
//  10. 执行崩溃恢复
//  11. 启动消息轮询循环
async function main(): Promise<void> {
  // 步骤 1: 确保 Docker/Apple Container 正在运行，清理孤立容器
  ensureContainerSystemRunning();

  // 步骤 2: 初始化 SQLite 数据库（创建表结构，如果不存在）
  initDatabase();
  logger.info('Database initialized');

  // 步骤 3: 从数据库恢复所有内存状态
  loadState();

  // 步骤 4: 启动凭证代理
  // 容器中的 Agent 通过 HTTP 请求到这个代理来获取 API 密钥，
  // 这样 API 密钥不需要作为环境变量或文件挂载到容器中。
  const proxyServer = await startCredentialProxy(
    CREDENTIAL_PROXY_PORT,
    PROXY_BIND_HOST,
  );

  // 步骤 5: 注册优雅关闭处理器
  // 收到 SIGTERM 或 SIGINT 信号时，依次关闭凭证代理、等待队列清空、断开所有通道。
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    proxyServer.close();
    await queue.shutdown(10000); // 最多等 10 秒让活跃容器完成
    for (const ch of channels) await ch.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 步骤 6: 创建通道回调和连接所有通道
  // channelOpts 定义了所有通道共享的回调函数：
  //   - onMessage: 收到新消息时的回调（存储到数据库，可能会被白名单过滤）
  //   - onChatMetadata: 发现新聊天/群组元数据时的回调（存储名称等信息）
  //   - registeredGroups: 返回当前已注册群组的引用（通道用它判断哪些群组需要关注）
  const channelOpts = {
    onMessage: (chatJid: string, msg: NewMessage) => {
      // 发送者白名单 drop 模式：在存储之前就丢弃非白名单用户的消息
      if (!msg.is_from_me && !msg.is_bot_message && registeredGroups[chatJid]) {
        const cfg = loadSenderAllowlist();
        if (
          shouldDropMessage(chatJid, cfg) &&
          !isSenderAllowed(chatJid, msg.sender, cfg)
        ) {
          if (cfg.logDenied) {
            logger.debug(
              { chatJid, sender: msg.sender },
              'sender-allowlist: dropping message (drop mode)',
            );
          }
          return; // 直接丢弃，不存储到数据库
        }
      }
      // 将消息存储到 SQLite 数据库
      storeMessage(msg);
    },
    onChatMetadata: (
      chatJid: string,
      timestamp: string,
      name?: string,
      channel?: string,
      isGroup?: boolean,
    ) => storeChatMetadata(chatJid, timestamp, name, channel, isGroup),
    registeredGroups: () => registeredGroups,
  };

  // 遍历所有已注册的通道，创建实例并连接。
  // 通道工厂在凭证缺失时返回 null，表示该通道未配置，会被跳过。
  for (const channelName of getRegisteredChannelNames()) {
    const factory = getChannelFactory(channelName)!;
    const channel = factory(channelOpts);
    if (!channel) {
      logger.warn(
        { channel: channelName },
        'Channel installed but credentials missing — skipping. Check .env or re-run the channel skill.',
      );
      continue;
    }
    channels.push(channel);
    await channel.connect(); // 连接到平台（如 WhatsApp WebSocket、Telegram Bot API 等）
  }
  // 如果没有任何通道连接成功，无法接收/发送消息，直接退出
  if (channels.length === 0) {
    logger.fatal('No channels connected');
    process.exit(1);
  }

  // 步骤 7: 启动定时任务调度器
  // 每 60 秒检查一次是否有需要执行的定时任务（cron/interval/once 类型）
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) =>
      queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (jid, rawText) => {
      const channel = findChannel(channels, jid);
      if (!channel) {
        logger.warn({ jid }, 'No channel owns JID, cannot send message');
        return;
      }
      const text = formatOutbound(rawText);
      if (text) await channel.sendMessage(jid, text);
    },
  });

  // 步骤 8: 启动 IPC 文件监视器
  // 容器内的 Agent 通过写入 IPC 文件与主进程通信，
  // 支持的操作包括：发送消息、注册新群组、同步群组列表等。
  startIpcWatcher({
    sendMessage: (jid, text) => {
      const channel = findChannel(channels, jid);
      if (!channel) throw new Error(`No channel for JID: ${jid}`);
      return channel.sendMessage(jid, text);
    },
    registeredGroups: () => registeredGroups,
    registerGroup,
    syncGroups: async (force: boolean) => {
      await Promise.all(
        channels
          .filter((ch) => ch.syncGroups)
          .map((ch) => ch.syncGroups!(force)),
      );
    },
    getAvailableGroups,
    writeGroupsSnapshot: (gf, im, ag, rj) =>
      writeGroupsSnapshot(gf, im, ag, rj),
  });

  // 步骤 9: 将 processGroupMessages 设置为队列的消息处理回调函数
  queue.setProcessMessagesFn(processGroupMessages);

  // 步骤 10: 崩溃恢复 — 检查并重新入队未处理的消息
  recoverPendingMessages();

  // 步骤 11: 启动主消息轮询循环（无限循环，每 2 秒轮询一次）
  startMessageLoop().catch((err) => {
    logger.fatal({ err }, 'Message loop crashed unexpectedly');
    process.exit(1);
  });
}

// ============================================================================
// 启动入口判断
// ============================================================================
// 只有当该文件被直接执行时（如 `node dist/index.js` 或 `tsx src/index.ts`）
// 才会调用 main()。
// 当被测试文件 import 时，不会自动启动，避免测试时启动整个应用。
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname ===
    new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start NanoClaw');
    process.exit(1);
  });
}
