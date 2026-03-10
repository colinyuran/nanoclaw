// ============================================================================
// config.ts — NanoClaw 全局配置常量
// ============================================================================
// 本文件集中定义了系统运行所需的所有配置常量。
// 配置来源优先级：process.env > .env 文件 > 默认值
//
// 重要安全设计：
//   - 敏感信息（API Key、Token 等）不在此处读取，
//     而是由 credential-proxy.ts 在需要时直接从 .env 加载，
//     避免秘密泄露到 process.env 或子进程中。
//   - 此处只读取非敏感的配置项（如助手名称、是否有独立号码等）。
//
// 主要配置分类：
//   1. 助手身份配置（名称、是否有独立号码）
//   2. 轮询间隔配置
//   3. 文件路径配置（安全允许列表、存储目录等）
//   4. 容器运行时配置（镜像、超时、输出大小限制等）
//   5. 触发模式（正则表达式）
//   6. 时区配置
// ============================================================================

// Node.js 标准库——操作系统信息和路径处理
import os from 'os';
import path from 'path';

// 本项目的 .env 文件读取工具（不污染 process.env，只返回指定 key 的值）
import { readEnvFile } from './env.js';

// ============================================================================
// 第一部分：从 .env 文件读取非敏感配置
// ============================================================================
// 只读取 ASSISTANT_NAME 和 ASSISTANT_HAS_OWN_NUMBER 两个配置项。
// readEnvFile() 不会将值注入 process.env，保持环境干净。
const envConfig = readEnvFile(['ASSISTANT_NAME', 'ASSISTANT_HAS_OWN_NUMBER']);

// ============================================================================
// 第二部分：助手身份配置
// ============================================================================

// 助手的显示名称，用于构建触发词模式（如 "@Andy"）
// 优先级：process.env > .env 文件 > 默认值 "Andy"
export const ASSISTANT_NAME =
  process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Andy';

// 助手是否拥有独立的电话号码（影响 WhatsApp 消息过滤逻辑）
// 如果为 true，助手使用独立号码，is_from_me 的消息来自助手自身
// 如果为 false，助手与用户共享号码（嵌入式模式）
export const ASSISTANT_HAS_OWN_NUMBER =
  (process.env.ASSISTANT_HAS_OWN_NUMBER ||
    envConfig.ASSISTANT_HAS_OWN_NUMBER) === 'true';

// ============================================================================
// 第三部分：轮询间隔配置
// ============================================================================

// 消息轮询间隔（毫秒）——主循环每隔这么久检查一次新消息
export const POLL_INTERVAL = 2000;

// 定时任务调度器的轮询间隔（毫秒）——每隔 60 秒检查是否有到期的定时任务
export const SCHEDULER_POLL_INTERVAL = 60000;

// ============================================================================
// 第四部分：文件路径配置
// ============================================================================

// 项目根目录——使用 process.cwd() 获取当前工作目录
const PROJECT_ROOT = process.cwd();

// 用户 home 目录——用于解析 ~/.config 路径
const HOME_DIR = process.env.HOME || os.homedir();

// 挂载安全允许列表路径——存储在项目外部 ~/.config/nanoclaw/mount-allowlist.json
// 安全设计：此文件不会被挂载到容器中，防止 Agent 篡改安全策略
export const MOUNT_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'nanoclaw',
  'mount-allowlist.json',
);

// 发送者允许列表路径——控制哪些用户可以触发 Agent
// 同样存储在项目外部，防止容器内 Agent 修改权限
export const SENDER_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'nanoclaw',
  'sender-allowlist.json',
);

// store/ 目录——存储各频道的认证状态（如 WhatsApp session 数据）
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');

// groups/ 目录——每个注册群组在此下有独立的子目录（如 groups/my-group/）
// 容器运行时会将对应的群组目录挂载到容器内的 /workspace/group/
export const GROUPS_DIR = path.resolve(PROJECT_ROOT, 'groups');

// data/ 目录——存储运行时数据（SQLite 数据库、IPC 文件等）
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');

// ============================================================================
// 第五部分：容器运行时配置
// ============================================================================

// 容器镜像名称——默认使用 "nanoclaw-agent:latest"
// 由 container/build.sh 构建，包含 Claude Agent SDK 和所有必要工具
export const CONTAINER_IMAGE =
  process.env.CONTAINER_IMAGE || 'nanoclaw-agent:latest';

// 容器最大运行超时（毫秒）——默认 1800000 即 30 分钟
// 超过此时间容器会被强制终止，防止失控的 Agent 无限运行
export const CONTAINER_TIMEOUT = parseInt(
  process.env.CONTAINER_TIMEOUT || '1800000',
  10,
);

// 容器最大输出大小（字节）——默认 10MB
// 防止 Agent 产生过多输出导致内存问题
export const CONTAINER_MAX_OUTPUT_SIZE = parseInt(
  process.env.CONTAINER_MAX_OUTPUT_SIZE || '10485760',
  10,
); // 10MB default

// 凭证代理 HTTP 端口——容器通过此端口向宿主机请求 API Key
// 这样 API Key 不需要直接传入容器环境变量
export const CREDENTIAL_PROXY_PORT = parseInt(
  process.env.CREDENTIAL_PROXY_PORT || '3001',
  10,
);

// IPC 轮询间隔（毫秒）——每秒检查一次容器写入的 IPC 任务文件
export const IPC_POLL_INTERVAL = 1000;

// 空闲超时（毫秒）——容器最后一次返回结果后多久被关闭
// 默认 30 分钟，允许容器在空闲时保持运行以快速响应后续消息
export const IDLE_TIMEOUT = parseInt(process.env.IDLE_TIMEOUT || '1800000', 10);

// 最大并发容器数——限制同时运行的容器数量，防止资源耗尽
// 默认 5 个，最少 1 个
export const MAX_CONCURRENT_CONTAINERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_CONTAINERS || '5', 10) || 5,
);

// ============================================================================
// 第六部分：触发模式（正则表达式）
// ============================================================================

/**
 * escapeRegex — 转义正则表达式特殊字符
 * 将助手名称中可能包含的正则特殊字符转义，确保安全地构建正则表达式。
 * 例如：如果名称是 "C++" 则需要转义 "+" 号。
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 触发模式正则表达式——匹配以 "@助手名称" 开头的消息
// 例如：如果 ASSISTANT_NAME="Andy"，则匹配 "@Andy 你好" 等消息
// \b 确保是完整单词匹配（不会匹配 "@AndySmith"）
// 'i' 标志表示不区分大小写
export const TRIGGER_PATTERN = new RegExp(
  `^@${escapeRegex(ASSISTANT_NAME)}\\b`,
  'i',
);

// ============================================================================
// 第七部分：时区配置
// ============================================================================

// 系统时区——用于定时任务的 cron 表达式解析和时间显示
// 优先使用 TZ 环境变量，否则使用系统默认时区
export const TIMEZONE =
  process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
