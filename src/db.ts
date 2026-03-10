// ============================================================================
// Database — SQLite 数据持久化层
// ============================================================================
// NanoClaw 使用 SQLite 作为唯一的持久化存储（通过 better-sqlite3 库）。
// 数据库文件位于 store/messages.db。
//
// 数据库包含以下表：
//   - chats:            聊天/群组元数据（JID、名称、最后消息时间、所属通道）
//   - messages:         消息内容（发送者、文本、时间戳）
//   - scheduled_tasks:  定时任务（cron/interval/once 类型）
//   - task_run_logs:    定时任务执行日志
//   - router_state:     路由器键值状态（如时间戳游标）
//   - sessions:         群组文件夹 -> Claude Agent 会话 ID 映射
//   - registered_groups: 已注册群组信息（名称、文件夹、触发词等）
//
// 数据库采用增量迁移策略：新列通过 ALTER TABLE ADD COLUMN + try/catch 添加，
// 已存在的列会触发 catch 而被安全跳过。
// ============================================================================

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, DATA_DIR, STORE_DIR } from './config.js';
// isValidGroupFolder: 验证群组文件夹名的安全性（防止路径遍历）
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import {
  NewMessage,
  RegisteredGroup,
  ScheduledTask,
  TaskRunLog,
} from './types.js';

// 模块级数据库连接实例（单例，整个进程共享）
let db: Database.Database;

// ============================================================================
// createSchema — 建表 + 增量迁移
// ============================================================================
// 使用 CREATE TABLE IF NOT EXISTS 确保首次运行自动建表，
// 后续运行则安全跳过。迁移新列时用 ALTER TABLE + try/catch 模式：
//   - 如果列不存在 → ALTER 成功，可选地回填(backfill)旧行数据
//   - 如果列已存在 → ALTER 抛错 → catch 静默吞掉，无副作用
// ============================================================================
function createSchema(database: Database.Database): void {
  database.exec(`
    -- -----------------------------------------------------------------------
    -- chats 表：聊天/群组元数据
    -- -----------------------------------------------------------------------
    -- jid:               聊天唯一标识（WhatsApp 用 xxx@g.us / xxx@s.whatsapp.net，
    --                    Telegram 用 tg:xxx，Discord 用 dc:xxx）
    -- name:              群组/聊天显示名称
    -- last_message_time: 最后一条消息的 ISO 时间戳（用于排序和增量拉取）
    -- channel:           所属通道名（whatsapp / telegram / discord / slack 等）
    -- is_group:          是否为群组（1）还是私聊（0）
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      channel TEXT,
      is_group INTEGER DEFAULT 0
    );

    -- -----------------------------------------------------------------------
    -- messages 表：消息内容
    -- -----------------------------------------------------------------------
    -- 复合主键 (id, chat_jid) 防止跨群重复
    -- is_from_me:     是否为本账号发出的消息
    -- is_bot_message: 是否为机器人(Agent)回复的消息（轮询时需排除，避免自问自答）
    -- 外键关联 chats.jid（逻辑约束，SQLite 默认不强制外键）
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      sender_name TEXT,
      content TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      is_bot_message INTEGER DEFAULT 0,
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid)
    );
    -- 按时间戳索引，加速 getNewMessages / getMessagesSince 的 WHERE timestamp > ? 查询
    CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp);

    -- -----------------------------------------------------------------------
    -- scheduled_tasks 表：定时任务
    -- -----------------------------------------------------------------------
    -- schedule_type:  调度类型 — 'cron'（cron 表达式）/ 'interval'（分钟间隔）/ 'once'（一次性）
    -- schedule_value: 具体调度值（如 "*/5 * * * *" 或 "30"）
    -- next_run:       下次应执行的 ISO 时间（轮询比较用）
    -- status:         'active' / 'paused' / 'completed'
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      group_folder TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      next_run TEXT,
      last_run TEXT,
      last_result TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL
    );
    -- 按 next_run 索引，加速 getDueTasks 的 WHERE next_run <= ? 查询
    CREATE INDEX IF NOT EXISTS idx_next_run ON scheduled_tasks(next_run);
    CREATE INDEX IF NOT EXISTS idx_status ON scheduled_tasks(status);

    -- -----------------------------------------------------------------------
    -- task_run_logs 表：定时任务执行日志
    -- -----------------------------------------------------------------------
    -- 每次执行产生一条记录：运行时间、耗时、成功/失败、结果/错误信息
    -- 外键关联 scheduled_tasks.id
    CREATE TABLE IF NOT EXISTS task_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_run_logs ON task_run_logs(task_id, run_at);

    -- -----------------------------------------------------------------------
    -- router_state 表：路由器键值状态
    -- -----------------------------------------------------------------------
    -- 存储轮询游标等全局状态，如：
    --   key='last_timestamp'       → 全局"已见"时间戳
    --   key='last_agent_timestamp' → JSON 对象，每个群的"已处理"时间戳
    CREATE TABLE IF NOT EXISTS router_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- -----------------------------------------------------------------------
    -- sessions 表：群组文件夹 → Claude Agent 会话 ID 映射
    -- -----------------------------------------------------------------------
    -- 用于在容器重启后恢复同一会话（保持 Agent 的上下文连续性）
    CREATE TABLE IF NOT EXISTS sessions (
      group_folder TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );

    -- -----------------------------------------------------------------------
    -- registered_groups 表：已注册群组信息
    -- -----------------------------------------------------------------------
    -- folder:           群组专属文件夹名（如 'main'、'dev-team'），UNIQUE 约束
    -- trigger_pattern:  触发词正则（如 'hey claude'、'@bot'）
    -- container_config: 可选的容器自定义配置（JSON 字符串）
    -- requires_trigger: 是否需要触发词才响应（1=需要，0=每条消息都响应）
    CREATE TABLE IF NOT EXISTS registered_groups (
      jid TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folder TEXT NOT NULL UNIQUE,
      trigger_pattern TEXT NOT NULL,
      added_at TEXT NOT NULL,
      container_config TEXT,
      requires_trigger INTEGER DEFAULT 1
    );
  `);

  // =========================================================================
  // 增量迁移 — 为已有数据库添加新列
  // =========================================================================
  // 策略：ALTER TABLE ADD COLUMN → 成功则回填数据 → 失败(列已存在)则 catch 跳过
  // 这种模式让代码同时兼容全新数据库和旧版数据库，无需版本号管理

  // --- 迁移 1: scheduled_tasks 增加 context_mode 列 ---
  // context_mode 控制定时任务是否共享群组的对话上下文：
  //   'isolated' = 每次执行用独立上下文（默认）
  //   其他值    = 共享群组的已有会话
  try {
    database.exec(
      `ALTER TABLE scheduled_tasks ADD COLUMN context_mode TEXT DEFAULT 'isolated'`,
    );
  } catch {
    /* column already exists */
  }

  // --- 迁移 2: messages 增加 is_bot_message 列 ---
  // 用布尔标记替代早期的"内容前缀"判断（如 "NanoClaw:xxx"）
  // 回填：将所有以 ASSISTANT_NAME + ":" 开头的旧消息标记为机器人消息
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN is_bot_message INTEGER DEFAULT 0`,
    );
    // 回填：将以 "NanoClaw:" 开头的旧消息标记为 bot 消息
    database
      .prepare(`UPDATE messages SET is_bot_message = 1 WHERE content LIKE ?`)
      .run(`${ASSISTANT_NAME}:%`);
  } catch {
    /* column already exists */
  }

  // --- 迁移 3: registered_groups 增加 is_main 列 ---
  // is_main=1 的群组拥有提升的权限：可以看到所有群组/任务，获得项目根目录只读挂载
  // 回填：folder='main' 的旧记录自动标记为主群组
  try {
    database.exec(
      `ALTER TABLE registered_groups ADD COLUMN is_main INTEGER DEFAULT 0`,
    );
    database.exec(
      `UPDATE registered_groups SET is_main = 1 WHERE folder = 'main'`,
    );
  } catch {
    /* column already exists */
  }

  // --- 迁移 4: chats 增加 channel 和 is_group 列 ---
  // 多通道支持后需要区分消息来源通道和是否为群组
  // 回填：根据 JID 格式模式推断通道和群组类型
  //   @g.us             → WhatsApp 群组
  //   @s.whatsapp.net   → WhatsApp 私聊
  //   dc:               → Discord 群组
  //   tg:               → Telegram 群组
  try {
    database.exec(`ALTER TABLE chats ADD COLUMN channel TEXT`);
    database.exec(`ALTER TABLE chats ADD COLUMN is_group INTEGER DEFAULT 0`);
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 1 WHERE jid LIKE '%@g.us'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 0 WHERE jid LIKE '%@s.whatsapp.net'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'discord', is_group = 1 WHERE jid LIKE 'dc:%'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'telegram', is_group = 1 WHERE jid LIKE 'tg:%'`,
    );
  } catch {
    /* columns already exist */
  }
}

// ============================================================================
// initDatabase — 初始化生产环境数据库
// ============================================================================
// 在 main() 启动时调用一次。流程：
//   1. 确保 store/ 目录存在（recursive: true 允许多级创建）
//   2. 打开/创建 SQLite 文件 store/messages.db
//   3. 执行建表 + 迁移
//   4. 尝试将旧版 JSON 状态文件迁移到数据库
// ============================================================================
export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  // 确保数据库文件所在目录存在
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  // 打开（或创建）SQLite 数据库文件，赋值给模块级单例变量
  db = new Database(dbPath);
  createSchema(db);

  // 从旧版 JSON 文件迁移状态（首次升级后运行，之后 JSON 文件被重命名为 .migrated）
  migrateJsonState();
}

// ============================================================================
// _initTestDatabase — 测试专用：内存数据库
// ============================================================================
// 使用 ':memory:' 创建纯内存数据库，测试结束即销毁，不影响磁盘状态
// ============================================================================
/** @internal - for tests only. Creates a fresh in-memory database. */
export function _initTestDatabase(): void {
  db = new Database(':memory:');
  createSchema(db);
}

// ============================================================================
// storeChatMetadata — 存储/更新聊天元数据（不含消息内容）
// ============================================================================
// 所有通道来的消息都会调用此函数，用于维护 chats 表的群组列表。
// 特点：
//   - 使用 UPSERT (INSERT ... ON CONFLICT DO UPDATE) 实现"有则更新，无则插入"
//   - 时间戳取 MAX(已有, 新值)，确保不会因乱序消息而倒退
//   - channel/is_group 用 COALESCE 保留已有值（避免被 null 覆盖）
//   - 如果没有提供 name，则用 chatJid 作为 fallback 名称
//
// 参数：
//   chatJid   - 聊天唯一标识（JID）
//   timestamp - 消息的 ISO 时间戳
//   name      - 可选的群组/聊天名称
//   channel   - 可选的通道名称（whatsapp/telegram/discord/slack）
//   isGroup   - 可选的是否为群组标记
// ============================================================================
export function storeChatMetadata(
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
): void {
  // 将 channel/isGroup 转为数据库列值：
  //   channel: undefined → null（COALESCE 时保留已有值）
  //   isGroup: undefined → null, true → 1, false → 0
  const ch = channel ?? null;
  const group = isGroup === undefined ? null : isGroup ? 1 : 0;

  if (name) {
    // 有名称：插入/更新时设置 name
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, name, timestamp, ch, group);
  } else {
    // 无名称：用 jid 作为显示名的 fallback，只更新时间戳
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, chatJid, timestamp, ch, group);
  }
}

// ============================================================================
// updateChatName — 更新聊天名称（不影响时间戳）
// ============================================================================
// 在群组元数据同步（group metadata sync）时调用。
// 对于已存在的聊天，ON CONFLICT 只更新 name，不碰 last_message_time。
// 对于新聊天，使用当前时间作为初始时间戳。
// ============================================================================
export function updateChatName(chatJid: string, name: string): void {
  db.prepare(
    `
    INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET name = excluded.name
  `,
  ).run(chatJid, name, new Date().toISOString());
}

// ChatInfo — getAllChats 返回的聊天信息结构
export interface ChatInfo {
  jid: string; // 聊天唯一标识
  name: string; // 群组/聊天名称
  last_message_time: string; // 最后活跃时间（ISO 格式）
  channel: string; // 所属通道
  is_group: number; // 是否群组（1/0）
}

// ============================================================================
// getAllChats — 获取所有已知聊天，按最近活跃排序
// ============================================================================
// 供容器 Agent 或管理功能列出可用群组使用
// ============================================================================
export function getAllChats(): ChatInfo[] {
  return db
    .prepare(
      `
    SELECT jid, name, last_message_time, channel, is_group
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

// ============================================================================
// getLastGroupSync / setLastGroupSync — 群组元数据同步时间戳
// ============================================================================
// 使用 chats 表中 jid='__group_sync__' 的特殊行来存储上次同步时间。
// 这个"伪聊天"行不会出现在正常的群组列表中（因为没有真实的 JID 格式）。
// ============================================================================

// 获取上次群组元数据同步的时间戳（如果从未同步过则返回 null）
export function getLastGroupSync(): string | null {
  // Store sync time in a special chat entry
  const row = db
    .prepare(`SELECT last_message_time FROM chats WHERE jid = '__group_sync__'`)
    .get() as { last_message_time: string } | undefined;
  return row?.last_message_time || null;
}

// 记录群组元数据已同步（将当前时间写入特殊行）
export function setLastGroupSync(): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES ('__group_sync__', '__group_sync__', ?)`,
  ).run(now);
}

// ============================================================================
// storeMessage — 存储完整消息内容
// ============================================================================
// 只对已注册群组调用（需要消息历史的群组）。
// 使用 INSERT OR REPLACE：相同 (id, chat_jid) 的消息会被覆盖更新。
// is_from_me 和 is_bot_message 从 boolean 转为 SQLite 的 0/1 整数。
// ============================================================================
export function storeMessage(msg: NewMessage): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
  );
}

// ============================================================================
// storeMessageDirect — 直接存储消息（接受原始字段对象）
// ============================================================================
// 与 storeMessage 功能相同，但接受松散的对象结构而非 NewMessage 类型。
// 供内部或通道适配器在消息结构略有差异时使用。
// ============================================================================
export function storeMessageDirect(msg: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me: boolean;
  is_bot_message?: boolean;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
  );
}

// ============================================================================
// getNewMessages — 获取指定群组在某时间戳之后的新消息
// ============================================================================
// 这是消息轮询循环的核心查询函数。
//
// 参数：
//   jids          - 要查询的聊天 JID 列表
//   lastTimestamp  - 上次查询的时间戳（只获取比这更新的消息）
//   botPrefix     - 机器人名称前缀（用于过滤机器人自己的回复）
//   limit         - 最多返回多少条消息（默认 200）
//
// 过滤逻辑（双重保障）：
//   1. is_bot_message = 0 → 排除已标记的机器人消息
//   2. content NOT LIKE 'NanoClaw:%' → 兼容迁移前未打标的旧消息
//   3. content != '' AND content IS NOT NULL → 排除空消息
//
// 查询策略（子查询 + 外查询）：
//   内层：按时间降序取最近 N 条（LIMIT）→ 确保只取最新的
//   外层：再按时间升序排列 → 返回给调用者时按时间正序
//
// 返回：
//   messages      - 消息数组（按时间正序）
//   newTimestamp   - 本批最新消息的时间戳（下次轮询用作 lastTimestamp）
// ============================================================================
export function getNewMessages(
  jids: string[],
  lastTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): { messages: NewMessage[]; newTimestamp: string } {
  // 如果没有要查询的 JID，直接返回空结果
  if (jids.length === 0) return { messages: [], newTimestamp: lastTimestamp };

  // 动态构建 IN (?, ?, ...) 占位符
  const placeholders = jids.map(() => '?').join(',');
  // 双重过滤机器人消息：is_bot_message 标记 + 内容前缀匹配（兼容旧数据）
  // 子查询按时间降序取 N 条，外查询重新按升序排列
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me
      FROM messages
      WHERE timestamp > ? AND chat_jid IN (${placeholders})
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;

  // 执行查询：参数顺序 = lastTimestamp, ...jids, botPrefix模式, limit
  const rows = db
    .prepare(sql)
    .all(lastTimestamp, ...jids, `${botPrefix}:%`, limit) as NewMessage[];

  // 遍历结果，找出本批最新的时间戳作为下次轮询的起点
  let newTimestamp = lastTimestamp;
  for (const row of rows) {
    if (row.timestamp > newTimestamp) newTimestamp = row.timestamp;
  }

  return { messages: rows, newTimestamp };
}

// ============================================================================
// getMessagesSince — 获取单个聊天在某时间戳之后的消息
// ============================================================================
// 与 getNewMessages 类似，但只查单个 chatJid（不是 JID 列表）。
// 供容器 Agent 在需要上下文窗口时调用（如"最近的对话历史"）。
// 同样使用双重机器人消息过滤和子查询倒序+外查询正序的策略。
// ============================================================================
export function getMessagesSince(
  chatJid: string,
  sinceTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): NewMessage[] {
  // 子查询倒序取 N 条 → 外查询正序排列（与 getNewMessages 相同策略）
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, timestamp, is_from_me
      FROM messages
      WHERE chat_jid = ? AND timestamp > ?
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;
  return db
    .prepare(sql)
    .all(chatJid, sinceTimestamp, `${botPrefix}:%`, limit) as NewMessage[];
}

// ============================================================================
// 定时任务 CRUD 操作
// ============================================================================
// 定时任务由容器 Agent 通过 IPC 创建，task-scheduler.ts 负责轮询执行。
// 支持三种调度类型：
//   - 'cron':     cron 表达式（如 "0 9 * * *" = 每天早9点）
//   - 'interval': 分钟间隔（如 "30" = 每30分钟）
//   - 'once':     一次性任务（执行后 status 变为 'completed'）
// ============================================================================

// 创建新的定时任务（Omit 排除 last_run/last_result，因为新任务还没执行过）
export function createTask(
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
): void {
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, next_run, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    task.group_folder,
    task.chat_jid,
    task.prompt,
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.next_run,
    task.status,
    task.created_at,
  );
}

// 按 ID 查询单个任务
export function getTaskById(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined;
}

// 获取某群组的所有定时任务（按创建时间倒序）
export function getTasksForGroup(groupFolder: string): ScheduledTask[] {
  return db
    .prepare(
      'SELECT * FROM scheduled_tasks WHERE group_folder = ? ORDER BY created_at DESC',
    )
    .all(groupFolder) as ScheduledTask[];
}

// 获取所有定时任务（跨群组，供主群组 Agent 使用）
export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[];
}

// ============================================================================
// updateTask — 部分更新定时任务字段
// ============================================================================
// 使用动态 SQL 构建：只更新传入的字段，未传入的保持不变。
// 支持更新的字段：prompt, schedule_type, schedule_value, next_run, status
// ============================================================================
export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      'prompt' | 'schedule_type' | 'schedule_value' | 'next_run' | 'status'
    >
  >,
): void {
  // 动态构建 SET 子句：只加入有值的字段
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(updates.prompt);
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }

  // 没有字段需要更新则直接返回
  if (fields.length === 0) return;

  // 将 id 追加到参数数组末尾（对应 WHERE id = ?）
  values.push(id);
  // 拼接 UPDATE SET field1=?, field2=? WHERE id=? 并执行
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
  ).run(...values);
}

// 删除定时任务（先删子表 task_run_logs 的关联记录，再删主表记录）
export function deleteTask(id: string): void {
  // 先删除子记录（外键约束要求）
  db.prepare('DELETE FROM task_run_logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

// ============================================================================
// getDueTasks — 获取所有到期待执行的任务
// ============================================================================
// task-scheduler.ts 的轮询函数调用此方法。
// 条件：status='active' 且 next_run 不为空且 <= 当前时间
// 按 next_run 升序排列（最早到期的优先执行）
// ============================================================================
export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `
    SELECT * FROM scheduled_tasks
    WHERE status = 'active' AND next_run IS NOT NULL AND next_run <= ?
    ORDER BY next_run
  `,
    )
    .all(now) as ScheduledTask[];
}

// ============================================================================
// updateTaskAfterRun — 任务执行后更新状态
// ============================================================================
// 参数：
//   id         - 任务 ID
//   nextRun    - 下次运行时间（null 表示不再运行 → 一次性任务标为 'completed'）
//   lastResult - 本次执行的结果摘要
//
// SQL 中的 CASE：如果 nextRun 为 NULL，则将 status 改为 'completed'；
// 否则保持原来的 status（通常是 'active'）
// ============================================================================
export function updateTaskAfterRun(
  id: string,
  nextRun: string | null,
  lastResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE scheduled_tasks
    SET next_run = ?, last_run = ?, last_result = ?, status = CASE WHEN ? IS NULL THEN 'completed' ELSE status END
    WHERE id = ?
  `,
  ).run(nextRun, now, lastResult, nextRun, id);
}

// 记录任务执行日志（每次运行产生一条，用于审计和调试）
export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

// ============================================================================
// 路由器状态访问器 — 键值对存储
// ============================================================================
// router_state 表存储轮询相关的全局状态：
//   'last_timestamp'       → 全局"已见"消息时间戳游标
//   'last_agent_timestamp' → JSON 字符串，每个群组的"已处理"时间戳
// 这些值在 index.ts 的 loadState/saveState 中读写
// ============================================================================

// 获取路由器状态值（不存在则返回 undefined）
export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

// 设置路由器状态值（INSERT OR REPLACE = upsert）
export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

// ============================================================================
// 会话访问器 — 群组文件夹 ↔ Claude Agent 会话 ID
// ============================================================================
// 每个群组维护一个 Claude Agent SDK 的会话 ID。
// 会话 ID 允许容器 Agent 在多次调用之间保持对话连续性。
// 当用户发 "new session" 或 Agent 判断需要重置时，会话 ID 被更新。
// ============================================================================

// 获取群组的当前会话 ID
export function getSession(groupFolder: string): string | undefined {
  const row = db
    .prepare('SELECT session_id FROM sessions WHERE group_folder = ?')
    .get(groupFolder) as { session_id: string } | undefined;
  return row?.session_id;
}

// 设置/更新群组的会话 ID
export function setSession(groupFolder: string, sessionId: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (group_folder, session_id) VALUES (?, ?)',
  ).run(groupFolder, sessionId);
}

// 获取所有会话映射（返回 { groupFolder: sessionId } 字典）
// 在 loadState() 中使用，一次性加载所有会话
export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare('SELECT group_folder, session_id FROM sessions')
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// ============================================================================
// 已注册群组访问器
// ============================================================================
// 已注册群组 = 用户明确配置让 Agent 监听的群组。
// 每个群组有：名称、文件夹（隔离目录）、触发词、容器配置等。
// 数据库中用 SQLite 整数存储布尔值，读出时转回 JS 的 boolean/undefined。
// container_config 以 JSON 字符串存储，读出时 parse 回对象。
// ============================================================================

// ============================================================================
// getRegisteredGroup — 按 JID 获取单个已注册群组
// ============================================================================
// 安全校验：读出后验证 folder 的合法性（防止数据库被篡改导致路径遍历）
// 如果 folder 不合法，记录警告并返回 undefined（等同于未注册）
// ============================================================================
export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = db
    .prepare('SELECT * FROM registered_groups WHERE jid = ?')
    .get(jid) as
    | {
        jid: string;
        name: string;
        folder: string;
        trigger_pattern: string;
        added_at: string;
        container_config: string | null;
        requires_trigger: number | null;
        is_main: number | null;
      }
    | undefined;
  if (!row) return undefined;
  // 安全校验：验证文件夹名是否合法（不含 .. 或 / 等危险字符）
  if (!isValidGroupFolder(row.folder)) {
    logger.warn(
      { jid: row.jid, folder: row.folder },
      'Skipping registered group with invalid folder',
    );
    return undefined;
  }
  // 将数据库行转换为 RegisteredGroup 接口格式：
  //   trigger_pattern → trigger
  //   container_config JSON 字符串 → parse 为对象（null → undefined）
  //   requires_trigger 整数 → boolean（null → undefined）
  //   is_main 整数 → true/undefined
  return {
    jid: row.jid,
    name: row.name,
    folder: row.folder,
    trigger: row.trigger_pattern,
    added_at: row.added_at,
    containerConfig: row.container_config
      ? JSON.parse(row.container_config)
      : undefined,
    requiresTrigger:
      row.requires_trigger === null ? undefined : row.requires_trigger === 1,
    isMain: row.is_main === 1 ? true : undefined,
  };
}

// ============================================================================
// setRegisteredGroup — 注册或更新群组
// ============================================================================
// 先验证 folder 合法性（不合法则抛异常，阻止恶意注册）。
// 使用 INSERT OR REPLACE 实现 upsert。
// RegisteredGroup 对象的字段映射到数据库列：
//   trigger → trigger_pattern
//   containerConfig 对象 → JSON.stringify
//   requiresTrigger boolean → 0/1（undefined → 1 即默认需要触发词）
//   isMain boolean → 0/1
// ============================================================================
export function setRegisteredGroup(jid: string, group: RegisteredGroup): void {
  // 安全校验：阻止非法文件夹名写入数据库
  if (!isValidGroupFolder(group.folder)) {
    throw new Error(`Invalid group folder "${group.folder}" for JID ${jid}`);
  }
  db.prepare(
    `INSERT OR REPLACE INTO registered_groups (jid, name, folder, trigger_pattern, added_at, container_config, requires_trigger, is_main)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    jid,
    group.name,
    group.folder,
    group.trigger,
    group.added_at,
    group.containerConfig ? JSON.stringify(group.containerConfig) : null,
    group.requiresTrigger === undefined ? 1 : group.requiresTrigger ? 1 : 0,
    group.isMain ? 1 : 0,
  );
}

// ============================================================================
// getAllRegisteredGroups — 获取所有已注册群组（返回 JID → RegisteredGroup 字典）
// ============================================================================
// 在 main() 启动时由 loadState() 调用，一次性加载所有群组配置。
// 同样对每个 folder 做安全校验，不合法的跳过并记录警告。
// ============================================================================
export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = db.prepare('SELECT * FROM registered_groups').all() as Array<{
    jid: string;
    name: string;
    folder: string;
    trigger_pattern: string;
    added_at: string;
    container_config: string | null;
    requires_trigger: number | null;
    is_main: number | null;
  }>;
  const result: Record<string, RegisteredGroup> = {};
  for (const row of rows) {
    // 安全校验：跳过不合法的文件夹名
    if (!isValidGroupFolder(row.folder)) {
      logger.warn(
        { jid: row.jid, folder: row.folder },
        'Skipping registered group with invalid folder',
      );
      continue;
    }
    result[row.jid] = {
      name: row.name,
      folder: row.folder,
      trigger: row.trigger_pattern,
      added_at: row.added_at,
      containerConfig: row.container_config
        ? JSON.parse(row.container_config)
        : undefined,
      requiresTrigger:
        row.requires_trigger === null ? undefined : row.requires_trigger === 1,
      isMain: row.is_main === 1 ? true : undefined,
    };
  }
  return result;
}

// ============================================================================
// migrateJsonState — 从旧版 JSON 文件迁移到 SQLite
// ============================================================================
// NanoClaw 早期版本使用 JSON 文件存储状态（router_state.json、sessions.json、
// registered_groups.json）。升级到 SQLite 后，此函数负责一次性迁移：
//   1. 读取 JSON 文件内容
//   2. 将数据写入对应的 SQLite 表
//   3. 将 JSON 文件重命名为 .migrated（标记已迁移，不删除以防万一）
//
// 如果 JSON 文件不存在或解析失败，静默跳过（幂等安全）。
// ============================================================================
function migrateJsonState(): void {
  // 辅助函数：读取并迁移单个 JSON 文件
  // 成功则返回解析后的数据，文件不存在或解析失败则返回 null
  const migrateFile = (filename: string) => {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      // 重命名为 .migrated 而非删除（保留备份）
      fs.renameSync(filePath, `${filePath}.migrated`);
      return data;
    } catch {
      return null;
    }
  };

  // --- 迁移 router_state.json ---
  // 包含 last_timestamp（全局游标）和 last_agent_timestamp（per-group 游标字典）
  const routerState = migrateFile('router_state.json') as {
    last_timestamp?: string;
    last_agent_timestamp?: Record<string, string>;
  } | null;
  if (routerState) {
    if (routerState.last_timestamp) {
      setRouterState('last_timestamp', routerState.last_timestamp);
    }
    if (routerState.last_agent_timestamp) {
      setRouterState(
        'last_agent_timestamp',
        JSON.stringify(routerState.last_agent_timestamp),
      );
    }
  }

  // --- 迁移 sessions.json ---
  // 包含 { groupFolder: sessionId } 的扁平映射
  const sessions = migrateFile('sessions.json') as Record<
    string,
    string
  > | null;
  if (sessions) {
    for (const [folder, sessionId] of Object.entries(sessions)) {
      setSession(folder, sessionId);
    }
  }

  // --- 迁移 registered_groups.json ---
  // 包含 { jid: RegisteredGroup } 的字典
  // 注意：迁移时可能遇到非法 folder，用 try/catch 跳过并记录警告
  const groups = migrateFile('registered_groups.json') as Record<
    string,
    RegisteredGroup
  > | null;
  if (groups) {
    for (const [jid, group] of Object.entries(groups)) {
      try {
        setRegisteredGroup(jid, group);
      } catch (err) {
        logger.warn(
          { jid, folder: group.folder, err },
          'Skipping migrated registered group with invalid folder',
        );
      }
    }
  }
}
