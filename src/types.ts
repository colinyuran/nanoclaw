// ============================================================================
// types.ts — NanoClaw 全局类型定义
// ============================================================================
// 本文件定义了整个项目共用的 TypeScript 接口和类型。
// 这些类型被几乎所有模块引用，是理解项目数据结构的关键文件。
// 主要包含：
//   1. 容器挂载相关类型 (AdditionalMount, MountAllowlist, AllowedRoot, ContainerConfig)
//   2. 群组注册相关类型 (RegisteredGroup)
//   3. 消息相关类型 (NewMessage)
//   4. 定时任务相关类型 (ScheduledTask, TaskRunLog)
//   5. 频道抽象接口 (Channel, OnInboundMessage, OnChatMetadata)
// ============================================================================

// ============================================================================
// 第一部分：容器挂载配置类型
// ============================================================================
// NanoClaw 允许用户将宿主机的额外目录挂载到容器中，
// 以便容器内的 Claude Agent 可以读写宿主机上的文件（如代码仓库）。
// 这些类型定义了挂载的配置结构和安全策略。

/**
 * AdditionalMount — 单个额外挂载项的配置
 * 定义了要挂载到容器中的宿主机目录路径、容器内路径和读写权限。
 * 用于 RegisteredGroup.containerConfig.additionalMounts 数组中。
 */
export interface AdditionalMount {
  hostPath: string; // 宿主机上的绝对路径（支持 ~ 表示 home 目录）
  containerPath?: string; // 容器内的挂载路径（可选）——默认使用 hostPath 的 basename，挂载到 /workspace/extra/{value}
  readonly?: boolean; // 是否只读挂载（默认 true，出于安全考虑）
}

/**
 * MountAllowlist — 挂载安全允许列表配置
 * 这个配置文件存储在 ~/.config/nanoclaw/mount-allowlist.json，
 * 位于项目根目录之外，且不会被挂载到任何容器中，
 * 因此容器内的 Agent 无法篡改安全配置——这是防御深度的体现。
 */
export interface MountAllowlist {
  allowedRoots: AllowedRoot[]; // 允许挂载的根目录列表
  blockedPatterns: string[]; // 禁止挂载的 glob 模式（如 ".ssh", ".gnupg"）
  nonMainReadOnly: boolean; // 如果为 true，非主群组只能以只读模式挂载
}

/**
 * AllowedRoot — 允许列表中的单个根目录条目
 * 定义了哪些宿主机目录允许被挂载，以及是否允许读写。
 */
export interface AllowedRoot {
  path: string; // 绝对路径或 ~ 开头的路径（如 "~/projects", "/var/repos"）
  allowReadWrite: boolean; // 是否允许在此根目录下进行读写挂载
  description?: string; // 可选的描述信息，用于文档说明
}

/**
 * ContainerConfig — 群组的容器运行时配置
 * 存储在 RegisteredGroup 中，控制该群组启动容器时的额外挂载和超时设置。
 */
export interface ContainerConfig {
  additionalMounts?: AdditionalMount[]; // 额外挂载列表（可选）
  timeout?: number; // 容器最大运行时间，单位毫秒（默认 300000 即 5 分钟）
}

// ============================================================================
// 第二部分：群组注册类型
// ============================================================================
// NanoClaw 通过"群组"来组织对话。每个群组对应一个聊天频道中的群组或私聊，
// 拥有独立的文件系统目录、触发词和容器配置。

/**
 * RegisteredGroup — 已注册群组的完整信息
 * 由 db.ts 的 getRegisteredGroups() 查询返回。
 * 每个群组在 groups/ 目录下有独立的文件夹，容器运行时会挂载该文件夹。
 */
export interface RegisteredGroup {
  name: string; // 群组显示名称
  folder: string; // 群组的文件夹名（在 groups/ 目录下），也是群组的唯一标识
  trigger: string; // 触发词（如 "@Andy"），用于判断消息是否需要触发 Agent
  added_at: string; // 注册时间（ISO 格式字符串）
  containerConfig?: ContainerConfig; // 容器配置（可选，包含额外挂载和超时）
  requiresTrigger?: boolean; // 是否需要触发词才响应（默认：群组为 true，私聊为 false）
  isMain?: boolean; // 是否为主控群组（主群组无需触发词，拥有更高权限：可看所有群组/任务，可挂载项目根目录）
}

// ============================================================================
// 第三部分：消息类型
// ============================================================================
// 消息是系统的核心数据结构。所有频道（WhatsApp、Telegram 等）收到的消息
// 都会被转换为统一的 NewMessage 格式存入 SQLite 数据库。

/**
 * NewMessage — 统一的入站消息格式
 * 所有频道适配器将平台特定的消息格式转换为此统一格式。
 * 存储在 SQLite 的 messages 表中。
 */
export interface NewMessage {
  id: string; // 消息的唯一 ID（各频道自行生成）
  chat_jid: string; // 聊天/群组的唯一标识符（JID = Jabber ID，源自 WhatsApp 协议，但现在泛指所有频道的聊天标识）
  sender: string; // 发送者标识（如电话号码或用户 ID）
  sender_name: string; // 发送者的显示名称
  content: string; // 消息文本内容
  timestamp: string; // 消息时间戳（ISO 格式）
  is_from_me?: boolean; // 是否是自己发送的消息（用于过滤自己的消息避免回环）
  is_bot_message?: boolean; // 是否是机器人发送的消息（用于过滤机器人自身的回复）
}

// ============================================================================
// 第四部分：定时任务类型
// ============================================================================
// NanoClaw 支持定时任务（scheduled tasks），允许 Agent 在容器内通过 IPC
// 创建、暂停、恢复和取消定时任务。任务可以是 cron 表达式、固定间隔或一次性执行。

/**
 * ScheduledTask — 定时任务的完整信息
 * 存储在 SQLite 的 scheduled_tasks 表中。
 * 由 task-scheduler.ts 的轮询循环检查并执行。
 */
export interface ScheduledTask {
  id: string; // 任务唯一 ID（UUID）
  group_folder: string; // 任务所属群组的文件夹名
  chat_jid: string; // 任务关联的聊天标识（执行结果会发送到此聊天）
  prompt: string; // 任务执行时发送给 Agent 的提示词
  schedule_type: 'cron' | 'interval' | 'once'; // 调度类型：cron 表达式 | 固定间隔 | 一次性
  schedule_value: string; // 调度值：cron 表达式字符串 / 间隔毫秒数 / 一次性执行的时间
  context_mode: 'group' | 'isolated'; // 上下文模式：group=使用群组上下文，isolated=隔离的空上下文
  next_run: string | null; // 下次执行时间（ISO 格式，null 表示已完成或暂停）
  last_run: string | null; // 上次执行时间
  last_result: string | null; // 上次执行结果文本
  status: 'active' | 'paused' | 'completed'; // 任务状态：活跃 | 暂停 | 已完成
  created_at: string; // 任务创建时间
}

/**
 * TaskRunLog — 任务执行日志记录
 * 存储在 SQLite 的 task_run_logs 表中。
 * 每次任务执行都会生成一条日志，记录执行结果或错误信息。
 */
export interface TaskRunLog {
  task_id: string; // 关联的任务 ID
  run_at: string; // 执行时间
  duration_ms: number; // 执行耗时（毫秒）
  status: 'success' | 'error'; // 执行结果状态
  result: string | null; // 成功时的结果文本
  error: string | null; // 失败时的错误信息
}

// ============================================================================
// 第五部分：频道抽象接口
// ============================================================================
// NanoClaw 支持多种消息频道（WhatsApp、Telegram、Slack、Discord、Gmail 等）。
// 所有频道都必须实现 Channel 接口，系统通过此统一接口与各频道交互。
// 频道通过 channels/registry.ts 的工厂模式注册，在 index.ts 启动时初始化。

/**
 * Channel — 频道抽象接口
 * 每个频道（WhatsApp、Telegram 等）都必须实现此接口。
 * 系统通过此接口连接、发送消息、断开连接等。
 */
export interface Channel {
  name: string; // 频道名称标识（如 "whatsapp", "telegram", "slack"）

  connect(): Promise<void>; // 连接到频道服务（如登录 WhatsApp、连接 Telegram Bot）
  sendMessage(jid: string, text: string): Promise<void>; // 向指定聊天发送消息
  isConnected(): boolean; // 检查是否已连接
  ownsJid(jid: string): boolean; // 判断某个 JID 是否属于此频道（用于路由出站消息到正确的频道）
  disconnect(): Promise<void>; // 断开频道连接

  // 可选：输入状态指示器。支持"正在输入..."功能的频道可以实现此方法。
  setTyping?(jid: string, isTyping: boolean): Promise<void>;

  // 可选：同步群组/聊天名称。从平台获取最新的群组名称信息。
  syncGroups?(force: boolean): Promise<void>;
}

// ============================================================================
// 第六部分：频道回调类型
// ============================================================================
// 频道在收到消息或发现新聊天时，通过这些回调函数通知宿主进程（index.ts）。
// 这种回调模式实现了频道与核心逻辑的解耦。

/**
 * OnInboundMessage — 入站消息回调类型
 * 频道收到新消息时调用此回调，将消息传递给核心处理逻辑。
 * 在 index.ts 中注册，由各频道适配器调用。
 */
export type OnInboundMessage = (chatJid: string, message: NewMessage) => void;

/**
 * OnChatMetadata — 聊天元数据发现回调类型
 * 当频道发现新的聊天或群组时调用此回调，用于记录聊天的元数据信息。
 * 参数说明：
 *   - chatJid: 聊天的唯一标识符
 *   - timestamp: 发现时间
 *   - name: 聊天/群组名称（可选）——Telegram 等频道在消息中附带名称，WhatsApp 则通过 syncGroups 单独同步
 *   - channel: 频道名称（可选）——标记此聊天来自哪个频道
 *   - isGroup: 是否为群组聊天（可选）——区分群聊和私聊
 */
export type OnChatMetadata = (
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
) => void;
