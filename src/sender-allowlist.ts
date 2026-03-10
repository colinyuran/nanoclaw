// ============================================================================
// sender-allowlist.ts — 发送者权限控制模块
// ============================================================================
// 本文件实现了 NanoClaw 的发送者权限过滤功能。
// 通过 ~/.config/nanoclaw/sender-allowlist.json 配置文件，
// 管理员可以控制哪些用户可以触发 Agent。
//
// 安全设计：
//   - 配置文件存储在项目外部（~/.config/nanoclaw/），不会被挂载到容器
//   - 容器内的 Agent 无法修改发送者权限
//   - 如果配置文件不存在，默认允许所有人（向后兼容）
//
// 权限模型：
//   - 默认规则（default）：适用于所有未单独配置的聊天
//   - 聊天特定规则（chats）：按 JID 单独配置每个聊天的权限
//   - 每条规则包含两个维度：
//     - allow: 允许的发送者列表（"*" 表示所有人，或具体的 sender ID 数组）
//     - mode: "trigger"（仅忽略未授权用户的触发）或 "drop"（完全丢弃未授权用户的消息）
//
// 使用场景：
//   - index.ts 的消息处理循环中调用 isTriggerAllowed() 检查是否允许触发
//   - shouldDropMessage() 决定是否完全丢弃消息（不存入数据库）
// ============================================================================

// Node.js 标准库——文件系统操作
import fs from 'fs';

// 从配置模块导入允许列表文件路径
import { SENDER_ALLOWLIST_PATH } from './config.js';

// 本项目的日志模块
import { logger } from './logger.js';

// ============================================================================
// 第一部分：类型定义
// ============================================================================

/**
 * ChatAllowlistEntry — 单个聊天的权限规则
 *   - allow: 允许的发送者（"*" 表示所有人，或具体的 sender ID 数组）
 *   - mode: 过滤模式
 *     - "trigger": 未授权用户的消息仍然存入数据库，但不会触发 Agent
 *     - "drop": 未授权用户的消息被完全丢弃（不存入数据库）
 */
export interface ChatAllowlistEntry {
  allow: '*' | string[];
  mode: 'trigger' | 'drop';
}

/**
 * SenderAllowlistConfig — 完整的发送者允许列表配置
 *   - default: 默认规则（适用于未单独配置的聊天）
 *   - chats: 按 JID 索引的聊天特定规则
 *   - logDenied: 是否记录被拒绝的触发尝试到日志（便于调试）
 */
export interface SenderAllowlistConfig {
  default: ChatAllowlistEntry;
  chats: Record<string, ChatAllowlistEntry>;
  logDenied: boolean;
}

// ============================================================================
// 第二部分：默认配置和验证
// ============================================================================

// 默认配置——允许所有人，trigger 模式（最宽松的策略）
// 当配置文件不存在或格式无效时使用此默认配置
const DEFAULT_CONFIG: SenderAllowlistConfig = {
  default: { allow: '*', mode: 'trigger' },
  chats: {},
  logDenied: true,
};

/**
 * isValidEntry — 验证一个对象是否为合法的 ChatAllowlistEntry
 * 使用类型守卫（type guard）确保 JSON 解析的数据符合预期结构。
 *
 * 验证规则：
 *   - allow 必须是 "*" 或字符串数组
 *   - mode 必须是 "trigger" 或 "drop"
 */
function isValidEntry(entry: unknown): entry is ChatAllowlistEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  const validAllow =
    e.allow === '*' ||
    (Array.isArray(e.allow) && e.allow.every((v) => typeof v === 'string'));
  const validMode = e.mode === 'trigger' || e.mode === 'drop';
  return validAllow && validMode;
}

// ============================================================================
// 第三部分：配置加载
// ============================================================================

/**
 * loadSenderAllowlist — 从配置文件加载发送者允许列表
 *
 * @param pathOverride - 可选的路径覆盖（主要用于测试）
 * @returns 解析后的配置对象
 *
 * 容错策略：
 *   - 文件不存在（ENOENT）→ 静默返回默认配置
 *   - 文件无法读取 → 记录警告，返回默认配置
 *   - JSON 格式无效 → 记录警告，返回默认配置
 *   - default 条目无效 → 记录警告，返回默认配置
 *   - 单个 chat 条目无效 → 记录警告并跳过该条目，其余条目正常使用
 *
 * 注意：与 mount-security.ts 不同，此函数不缓存结果。
 * 每次调用都重新读取文件，允许运行时动态修改权限。
 */
export function loadSenderAllowlist(
  pathOverride?: string,
): SenderAllowlistConfig {
  const filePath = pathOverride ?? SENDER_ALLOWLIST_PATH;

  // 尝试读取配置文件
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_CONFIG; // 文件不存在——正常情况
    logger.warn(
      { err, path: filePath },
      'sender-allowlist: cannot read config',
    );
    return DEFAULT_CONFIG;
  }

  // 尝试解析 JSON
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn({ path: filePath }, 'sender-allowlist: invalid JSON');
    return DEFAULT_CONFIG;
  }

  const obj = parsed as Record<string, unknown>;

  // 验证 default 条目——这是必须有效的字段
  if (!isValidEntry(obj.default)) {
    logger.warn(
      { path: filePath },
      'sender-allowlist: invalid or missing default entry',
    );
    return DEFAULT_CONFIG;
  }

  // 解析 chats 字段——逐个验证每个聊天条目
  const chats: Record<string, ChatAllowlistEntry> = {};
  if (obj.chats && typeof obj.chats === 'object') {
    for (const [jid, entry] of Object.entries(
      obj.chats as Record<string, unknown>,
    )) {
      if (isValidEntry(entry)) {
        chats[jid] = entry;
      } else {
        // 单个条目无效——跳过但不影响其余条目
        logger.warn(
          { jid, path: filePath },
          'sender-allowlist: skipping invalid chat entry',
        );
      }
    }
  }

  return {
    default: obj.default as ChatAllowlistEntry,
    chats,
    logDenied: obj.logDenied !== false, // 默认 true（除非显式设为 false）
  };
}

// ============================================================================
// 第四部分：权限查询函数
// ============================================================================

/**
 * getEntry — 获取指定聊天的权限规则
 * 如果该聊天有单独配置的规则，使用该规则；否则使用默认规则。
 *
 * @param chatJid - 聊天 JID
 * @param cfg - 配置对象
 * @returns 适用的权限规则
 */
function getEntry(
  chatJid: string,
  cfg: SenderAllowlistConfig,
): ChatAllowlistEntry {
  return cfg.chats[chatJid] ?? cfg.default;
}

/**
 * isSenderAllowed — 检查某个发送者是否在指定聊天中被允许
 *
 * @param chatJid - 聊天 JID
 * @param sender - 发送者标识
 * @param cfg - 配置对象
 * @returns true 如果发送者被允许
 */
export function isSenderAllowed(
  chatJid: string,
  sender: string,
  cfg: SenderAllowlistConfig,
): boolean {
  const entry = getEntry(chatJid, cfg);
  if (entry.allow === '*') return true; // 通配符——允许所有人
  return entry.allow.includes(sender); // 检查 sender 是否在允许列表中
}

/**
 * shouldDropMessage — 检查是否应该完全丢弃来自指定聊天的未授权消息
 * 如果模式为 "drop"，未授权用户的消息将不会被存入数据库。
 *
 * @param chatJid - 聊天 JID
 * @param cfg - 配置对象
 * @returns true 如果该聊天的未授权消息应该被丢弃
 */
export function shouldDropMessage(
  chatJid: string,
  cfg: SenderAllowlistConfig,
): boolean {
  return getEntry(chatJid, cfg).mode === 'drop';
}

/**
 * isTriggerAllowed — 检查某个发送者是否被允许触发 Agent
 * 这是 index.ts 消息处理循环中调用的主要函数。
 * 结合了发送者检查和日志记录。
 *
 * @param chatJid - 聊天 JID
 * @param sender - 发送者标识
 * @param cfg - 配置对象
 * @returns true 如果允许触发
 *
 * 副作用：如果拒绝且 logDenied=true，记录 debug 日志
 */
export function isTriggerAllowed(
  chatJid: string,
  sender: string,
  cfg: SenderAllowlistConfig,
): boolean {
  const allowed = isSenderAllowed(chatJid, sender, cfg);
  if (!allowed && cfg.logDenied) {
    logger.debug(
      { chatJid, sender },
      'sender-allowlist: trigger denied for sender',
    );
  }
  return allowed;
}
