// ============================================================================
// db.test.ts — 数据库层测试
// ============================================================================
// 测试 db.ts 中的所有数据库操作函数：
//   - storeMessage / getMessagesSince / getNewMessages: 消息存储与查询
//   - storeChatMetadata / getAllChats: 聊天元数据管理
//   - createTask / getTaskById / updateTask / deleteTask: 任务 CRUD
//   - setRegisteredGroup / getAllRegisteredGroups: 注册群组管理
// 使用 _initTestDatabase() 在每个测试前初始化内存数据库。
// ============================================================================

// === vitest 测试框架 ===
import { describe, it, expect, beforeEach } from 'vitest';

// === 导入被测的数据库函数 ===
import {
  _initTestDatabase, // 初始化内存测试数据库（每次测试重置）
  createTask, // 创建定时任务
  deleteTask, // 删除任务
  getAllChats, // 获取所有聊天
  getAllRegisteredGroups, // 获取所有注册群组
  getMessagesSince, // 获取某时间戳之后的消息
  getNewMessages, // 获取跨群组的新消息
  getTaskById, // 按 ID 获取任务
  setRegisteredGroup, // 设置/更新注册群组
  storeChatMetadata, // 存储聊天元数据
  storeMessage, // 存储消息
  updateTask, // 更新任务
} from './db.js';

// ============================================================================
// 每个测试前重置数据库
// ============================================================================
beforeEach(() => {
  _initTestDatabase(); // 创建全新的内存 SQLite 数据库
});

// ============================================================================
// 辅助函数: 存储消息的简写
// ============================================================================
// 使用 NewMessage 接口格式存储消息，提供默认的 is_from_me=false
function store(overrides: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me?: boolean;
}) {
  storeMessage({
    id: overrides.id,
    chat_jid: overrides.chat_jid,
    sender: overrides.sender,
    sender_name: overrides.sender_name,
    content: overrides.content,
    timestamp: overrides.timestamp,
    is_from_me: overrides.is_from_me ?? false,
  });
}

// ============================================================================
// 测试套件: storeMessage — 消息存储（NewMessage 格式）
// ============================================================================
describe('storeMessage', () => {
  // --- 存储一条消息并检索它 ---
  it('stores a message and retrieves it', () => {
    // 先存储聊天元数据（messages 表通过 chat_jid 关联）
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    store({
      id: 'msg-1',
      chat_jid: 'group@g.us',
      sender: '123@s.whatsapp.net',
      sender_name: 'Alice',
      content: 'hello world',
      timestamp: '2024-01-01T00:00:01.000Z',
    });

    // 查询该时间戳之后的消息
    const messages = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy', // 助手名称（用于过滤 bot 消息的前缀检查）
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('msg-1');
    expect(messages[0].sender).toBe('123@s.whatsapp.net');
    expect(messages[0].sender_name).toBe('Alice');
    expect(messages[0].content).toBe('hello world');
  });

  // --- 空内容的消息被过滤掉 ---
  it('filters out empty content', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    store({
      id: 'msg-2',
      chat_jid: 'group@g.us',
      sender: '111@s.whatsapp.net',
      sender_name: 'Dave',
      content: '', // 空内容
      timestamp: '2024-01-01T00:00:04.000Z',
    });

    const messages = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy',
    );
    // 空内容消息不应被返回
    expect(messages).toHaveLength(0);
  });

  // --- is_from_me 标志被正确存储 ---
  it('stores is_from_me flag', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    store({
      id: 'msg-3',
      chat_jid: 'group@g.us',
      sender: 'me@s.whatsapp.net',
      sender_name: 'Me',
      content: 'my message',
      timestamp: '2024-01-01T00:00:05.000Z',
      is_from_me: true, // 标记为自己发送的消息
    });

    // is_from_me 不影响检索（消息仍然可以查到）
    const messages = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy',
    );
    expect(messages).toHaveLength(1);
  });

  // --- 相同 id+chat_jid 的消息会被 upsert（更新而非插入重复）---
  it('upserts on duplicate id+chat_jid', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    // 第一次插入
    store({
      id: 'msg-dup',
      chat_jid: 'group@g.us',
      sender: '123@s.whatsapp.net',
      sender_name: 'Alice',
      content: 'original',
      timestamp: '2024-01-01T00:00:01.000Z',
    });

    // 相同 id 再次插入（应该更新内容）
    store({
      id: 'msg-dup',
      chat_jid: 'group@g.us',
      sender: '123@s.whatsapp.net',
      sender_name: 'Alice',
      content: 'updated', // 内容变了
      timestamp: '2024-01-01T00:00:01.000Z',
    });

    const messages = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy',
    );
    // 应该只有一条消息（upsert 而非重复插入）
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('updated'); // 内容已更新
  });
});

// ============================================================================
// 测试套件: getMessagesSince — 按时间戳查询消息
// ============================================================================
describe('getMessagesSince', () => {
  // 预设测试数据：4 条消息（包含 1 条 bot 消息）
  beforeEach(() => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    // 用户消息 1（Alice）
    store({
      id: 'm1',
      chat_jid: 'group@g.us',
      sender: 'Alice@s.whatsapp.net',
      sender_name: 'Alice',
      content: 'first',
      timestamp: '2024-01-01T00:00:01.000Z',
    });
    // 用户消息 2（Bob）
    store({
      id: 'm2',
      chat_jid: 'group@g.us',
      sender: 'Bob@s.whatsapp.net',
      sender_name: 'Bob',
      content: 'second',
      timestamp: '2024-01-01T00:00:02.000Z',
    });
    // Bot 消息（is_bot_message=true，应被过滤）
    storeMessage({
      id: 'm3',
      chat_jid: 'group@g.us',
      sender: 'Bot@s.whatsapp.net',
      sender_name: 'Bot',
      content: 'bot reply',
      timestamp: '2024-01-01T00:00:03.000Z',
      is_bot_message: true, // 标记为 bot 消息
    });
    // 用户消息 3（Carol）
    store({
      id: 'm4',
      chat_jid: 'group@g.us',
      sender: 'Carol@s.whatsapp.net',
      sender_name: 'Carol',
      content: 'third',
      timestamp: '2024-01-01T00:00:04.000Z',
    });
  });

  // --- 返回给定时间戳之后的消息（排除 bot 消息）---
  it('returns messages after the given timestamp', () => {
    const msgs = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:02.000Z', // 在 m2 之后
      'Andy',
    );
    // m1 在时间戳之前，m2 等于时间戳（排除），m3 是 bot（排除）
    // 只有 m4 符合条件
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('third');
  });

  // --- bot 消息通过 is_bot_message 标志被排除 ---
  it('excludes bot messages via is_bot_message flag', () => {
    const msgs = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy',
    );
    const botMsgs = msgs.filter((m) => m.content === 'bot reply');
    expect(botMsgs).toHaveLength(0); // bot 消息不应出现
  });

  // --- sinceTimestamp 为空时返回所有非 bot 消息 ---
  it('returns all non-bot messages when sinceTimestamp is empty', () => {
    const msgs = getMessagesSince('group@g.us', '', 'Andy');
    // 3 条用户消息（bot 消息被排除）
    expect(msgs).toHaveLength(3);
  });

  // --- 迁移前的 bot 消息通过内容前缀回退过滤 ---
  it('filters pre-migration bot messages via content prefix backstop', () => {
    // 模拟迁移前的消息：没有 is_bot_message 标志，但内容以 "Andy: " 开头
    store({
      id: 'm5',
      chat_jid: 'group@g.us',
      sender: 'Bot@s.whatsapp.net',
      sender_name: 'Bot',
      content: 'Andy: old bot reply', // 旧格式的 bot 回复（前缀匹配）
      timestamp: '2024-01-01T00:00:05.000Z',
    });
    const msgs = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:04.000Z',
      'Andy', // 助手名称用于前缀检查
    );
    // 内容以 "Andy: " 开头的消息被视为 bot 消息，被过滤
    expect(msgs).toHaveLength(0);
  });
});

// ============================================================================
// 测试套件: getNewMessages — 跨群组获取新消息
// ============================================================================
describe('getNewMessages', () => {
  // 预设测试数据：跨两个群组的消息
  beforeEach(() => {
    storeChatMetadata('group1@g.us', '2024-01-01T00:00:00.000Z');
    storeChatMetadata('group2@g.us', '2024-01-01T00:00:00.000Z');

    // group1 的用户消息
    store({
      id: 'a1',
      chat_jid: 'group1@g.us',
      sender: 'user@s.whatsapp.net',
      sender_name: 'User',
      content: 'g1 msg1',
      timestamp: '2024-01-01T00:00:01.000Z',
    });
    // group2 的用户消息
    store({
      id: 'a2',
      chat_jid: 'group2@g.us',
      sender: 'user@s.whatsapp.net',
      sender_name: 'User',
      content: 'g2 msg1',
      timestamp: '2024-01-01T00:00:02.000Z',
    });
    // group1 的 bot 消息（应被过滤）
    storeMessage({
      id: 'a3',
      chat_jid: 'group1@g.us',
      sender: 'user@s.whatsapp.net',
      sender_name: 'User',
      content: 'bot reply',
      timestamp: '2024-01-01T00:00:03.000Z',
      is_bot_message: true,
    });
    // group1 的第二条用户消息
    store({
      id: 'a4',
      chat_jid: 'group1@g.us',
      sender: 'user@s.whatsapp.net',
      sender_name: 'User',
      content: 'g1 msg2',
      timestamp: '2024-01-01T00:00:04.000Z',
    });
  });

  // --- 跨多个群组返回新消息 ---
  it('returns new messages across multiple groups', () => {
    const { messages, newTimestamp } = getNewMessages(
      ['group1@g.us', 'group2@g.us'],
      '2024-01-01T00:00:00.000Z', // 全局时间戳游标
      'Andy',
    );
    // 排除 bot 消息，返回 3 条用户消息
    expect(messages).toHaveLength(3);
    // newTimestamp 应更新为最新消息的时间戳
    expect(newTimestamp).toBe('2024-01-01T00:00:04.000Z');
  });

  // --- 按时间戳过滤 ---
  it('filters by timestamp', () => {
    const { messages } = getNewMessages(
      ['group1@g.us', 'group2@g.us'],
      '2024-01-01T00:00:02.000Z', // 在 a2 之后
      'Andy',
    );
    // 只有 g1 msg2 符合（时间戳之后且非 bot）
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('g1 msg2');
  });

  // --- 空群组列表返回空结果 ---
  it('returns empty for no registered groups', () => {
    const { messages, newTimestamp } = getNewMessages([], '', 'Andy');
    expect(messages).toHaveLength(0);
    expect(newTimestamp).toBe('');
  });
});

// ============================================================================
// 测试套件: storeChatMetadata — 聊天元数据存储
// ============================================================================
describe('storeChatMetadata', () => {
  // --- JID 作为默认名称 ---
  it('stores chat with JID as default name', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');
    const chats = getAllChats();
    expect(chats).toHaveLength(1);
    expect(chats[0].jid).toBe('group@g.us');
    expect(chats[0].name).toBe('group@g.us'); // 没指定名称时用 JID
  });

  // --- 显式指定名称 ---
  it('stores chat with explicit name', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z', 'My Group');
    const chats = getAllChats();
    expect(chats[0].name).toBe('My Group');
  });

  // --- 再次调用时更新名称 ---
  it('updates name on subsequent call with name', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');
    storeChatMetadata('group@g.us', '2024-01-01T00:00:01.000Z', 'Updated Name');
    const chats = getAllChats();
    expect(chats).toHaveLength(1); // 没有重复创建
    expect(chats[0].name).toBe('Updated Name');
  });

  // --- 冲突时保留较新的时间戳 ---
  it('preserves newer timestamp on conflict', () => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:05.000Z'); // 较新
    storeChatMetadata('group@g.us', '2024-01-01T00:00:01.000Z'); // 较旧
    const chats = getAllChats();
    // 应保留较新的时间戳（MAX 语义）
    expect(chats[0].last_message_time).toBe('2024-01-01T00:00:05.000Z');
  });
});

// ============================================================================
// 测试套件: task CRUD — 任务的创建/读取/更新/删除
// ============================================================================
describe('task CRUD', () => {
  // --- 创建任务并检索 ---
  it('creates and retrieves a task', () => {
    createTask({
      id: 'task-1',
      group_folder: 'main', // 所属群组文件夹
      chat_jid: 'group@g.us', // 关联的聊天 JID
      prompt: 'do something', // 任务提示词
      schedule_type: 'once', // 调度类型：一次性
      schedule_value: '2024-06-01T00:00:00.000Z', // 调度值
      context_mode: 'isolated', // 上下文模式：隔离
      next_run: '2024-06-01T00:00:00.000Z', // 下次运行时间
      status: 'active', // 任务状态
      created_at: '2024-01-01T00:00:00.000Z',
    });

    const task = getTaskById('task-1');
    expect(task).toBeDefined();
    expect(task!.prompt).toBe('do something');
    expect(task!.status).toBe('active');
  });

  // --- 更新任务状态 ---
  it('updates task status', () => {
    createTask({
      id: 'task-2',
      group_folder: 'main',
      chat_jid: 'group@g.us',
      prompt: 'test',
      schedule_type: 'once',
      schedule_value: '2024-06-01T00:00:00.000Z',
      context_mode: 'isolated',
      next_run: null,
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });

    updateTask('task-2', { status: 'paused' }); // 暂停任务
    expect(getTaskById('task-2')!.status).toBe('paused');
  });

  // --- 删除任务及其运行日志 ---
  it('deletes a task and its run logs', () => {
    createTask({
      id: 'task-3',
      group_folder: 'main',
      chat_jid: 'group@g.us',
      prompt: 'delete me',
      schedule_type: 'once',
      schedule_value: '2024-06-01T00:00:00.000Z',
      context_mode: 'isolated',
      next_run: null,
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });

    deleteTask('task-3');
    // 删除后应查不到
    expect(getTaskById('task-3')).toBeUndefined();
  });
});

// ============================================================================
// 测试套件: message query LIMIT — 消息查询的数量限制
// ============================================================================
// 测试 getNewMessages 和 getMessagesSince 的 LIMIT 参数行为。
// 当消息数量超过 limit 时，应返回最新的 N 条消息（按时间倒序截取后
// 再按时间正序返回）。
describe('message query LIMIT', () => {
  // 预设 10 条消息
  beforeEach(() => {
    storeChatMetadata('group@g.us', '2024-01-01T00:00:00.000Z');

    for (let i = 1; i <= 10; i++) {
      store({
        id: `lim-${i}`,
        chat_jid: 'group@g.us',
        sender: 'user@s.whatsapp.net',
        sender_name: 'User',
        content: `message ${i}`,
        timestamp: `2024-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
      });
    }
  });

  // --- getNewMessages: limit=3 返回最新 3 条，按时间正序 ---
  it('getNewMessages caps to limit and returns most recent in chronological order', () => {
    const { messages, newTimestamp } = getNewMessages(
      ['group@g.us'],
      '2024-01-01T00:00:00.000Z',
      'Andy',
      3, // 只要最新的 3 条
    );
    expect(messages).toHaveLength(3);
    // 最新 3 条是 message 8, 9, 10
    expect(messages[0].content).toBe('message 8');
    expect(messages[2].content).toBe('message 10');
    // 时间正序（从旧到新）
    expect(messages[1].timestamp > messages[0].timestamp).toBe(true);
    // newTimestamp 反映返回的最新一条消息
    expect(newTimestamp).toBe('2024-01-01T00:00:10.000Z');
  });

  // --- getMessagesSince: 同样的 limit 行为 ---
  it('getMessagesSince caps to limit and returns most recent in chronological order', () => {
    const messages = getMessagesSince(
      'group@g.us',
      '2024-01-01T00:00:00.000Z',
      'Andy',
      3,
    );
    expect(messages).toHaveLength(3);
    expect(messages[0].content).toBe('message 8');
    expect(messages[2].content).toBe('message 10');
    expect(messages[1].timestamp > messages[0].timestamp).toBe(true);
  });

  // --- 消息数少于 limit 时返回全部 ---
  it('returns all messages when count is under the limit', () => {
    const { messages } = getNewMessages(
      ['group@g.us'],
      '2024-01-01T00:00:00.000Z',
      'Andy',
      50, // limit 大于实际消息数
    );
    expect(messages).toHaveLength(10); // 返回全部 10 条
  });
});

// ============================================================================
// 测试套件: registered group isMain — 注册群组的 isMain 属性持久化
// ============================================================================
describe('registered group isMain', () => {
  // --- isMain=true 在 set/get 往返中被保留 ---
  it('persists isMain=true through set/get round-trip', () => {
    setRegisteredGroup('main@s.whatsapp.net', {
      name: 'Main Chat',
      folder: 'whatsapp_main',
      trigger: '@Andy',
      added_at: '2024-01-01T00:00:00.000Z',
      isMain: true, // 标记为主群组
    });

    const groups = getAllRegisteredGroups();
    const group = groups['main@s.whatsapp.net'];
    expect(group).toBeDefined();
    expect(group.isMain).toBe(true); // isMain 被正确持久化
    expect(group.folder).toBe('whatsapp_main');
  });

  // --- 非主群组不设置 isMain 字段 ---
  it('omits isMain for non-main groups', () => {
    setRegisteredGroup('group@g.us', {
      name: 'Family Chat',
      folder: 'whatsapp_family-chat',
      trigger: '@Andy',
      added_at: '2024-01-01T00:00:00.000Z',
      // 没有设置 isMain
    });

    const groups = getAllRegisteredGroups();
    const group = groups['group@g.us'];
    expect(group).toBeDefined();
    expect(group.isMain).toBeUndefined(); // isMain 应该不存在
  });
});
