// ============================================================================
// ipc-auth.test.ts — IPC 授权测试
// ============================================================================
// 测试 ipc.ts 中 processTaskIpc 函数的安全授权逻辑。
// NanoClaw 的安全模型核心原则：
//   - 主群组（isMain=true）拥有完全权限（可操作所有群组的任务和群组注册）
//   - 非主群组只能操作自己的资源（不能跨群组操作）
//
// 覆盖的 IPC 命令：
//   - schedule_task: 创建定时任务
//   - pause_task / resume_task / cancel_task: 任务生命周期管理
//   - register_group: 注册新群组
//   - refresh_groups: 刷新群组列表
//   - IPC message: 跨群组消息发送
//
// 每个命令都测试了：主群组可以做什么、非主群组可以做什么、
// 以及非主群组试图越权时会被拒绝。
// ============================================================================

// === vitest 测试框架 ===
import { describe, it, expect, beforeEach } from 'vitest';

// === 导入数据库操作函数 ===
import {
  _initTestDatabase, // 初始化内存测试数据库
  createTask, // 创建任务（用于设置测试前置条件）
  getAllTasks, // 获取所有任务（验证创建结果）
  getRegisteredGroup, // 获取注册群组（验证注册结果）
  getTaskById, // 按 ID 获取任务（验证状态变更）
  setRegisteredGroup, // 设置注册群组（测试前置条件）
} from './db.js';
// === 导入被测的 IPC 处理函数和依赖接口 ===
import { processTaskIpc, IpcDeps } from './ipc.js';
// === 类型定义 ===
import { RegisteredGroup } from './types.js';

// ============================================================================
// 测试数据: 预定义的群组
// ============================================================================

// 主群组 — 拥有完全权限
const MAIN_GROUP: RegisteredGroup = {
  name: 'Main',
  folder: 'whatsapp_main', // 主群组文件夹（用于授权匹配）
  trigger: 'always', // 始终触发
  added_at: '2024-01-01T00:00:00.000Z',
  isMain: true, // 标记为主群组
};

// 普通群组 — 只能操作自己的资源
const OTHER_GROUP: RegisteredGroup = {
  name: 'Other',
  folder: 'other-group',
  trigger: '@Andy',
  added_at: '2024-01-01T00:00:00.000Z',
};

// 第三个群组 — 用于测试跨群组访问被拒绝
const THIRD_GROUP: RegisteredGroup = {
  name: 'Third',
  folder: 'third-group',
  trigger: '@Andy',
  added_at: '2024-01-01T00:00:00.000Z',
};

// ============================================================================
// 测试状态
// ============================================================================
let groups: Record<string, RegisteredGroup>; // 运行时的群组注册表
let deps: IpcDeps; // processTaskIpc 的依赖注入

// ============================================================================
// 每个测试前重置数据库和群组注册表
// ============================================================================
beforeEach(() => {
  _initTestDatabase();

  // 设置内存中的群组注册表
  groups = {
    'main@g.us': MAIN_GROUP,
    'other@g.us': OTHER_GROUP,
    'third@g.us': THIRD_GROUP,
  };

  // 同步到数据库（某些操作从 DB 读取群组信息）
  setRegisteredGroup('main@g.us', MAIN_GROUP);
  setRegisteredGroup('other@g.us', OTHER_GROUP);
  setRegisteredGroup('third@g.us', THIRD_GROUP);

  // 构造依赖注入对象（mock 所有外部依赖）
  deps = {
    sendMessage: async () => {}, // 发送消息（空操作）
    registeredGroups: () => groups, // 返回当前群组注册表
    registerGroup: (jid, group) => {
      // 注册群组（更新内存和数据库）
      groups[jid] = group;
      setRegisteredGroup(jid, group);
    },
    syncGroups: async () => {}, // 同步群组（空操作）
    getAvailableGroups: () => [], // 获取可用群组（返回空）
    writeGroupsSnapshot: () => {}, // 写入群组快照（空操作）
  };
});

// ============================================================================
// 测试套件: schedule_task 授权
// ============================================================================
// 测试创建定时任务的权限控制
describe('schedule_task authorization', () => {
  // --- 主群组可以为其他群组创建任务 ---
  it('main group can schedule for another group', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'do something',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        targetJid: 'other@g.us', // 目标是其他群组
      },
      'whatsapp_main', // 来源：主群组
      true, // isMain = true
      deps,
    );

    // 验证任务被创建在目标群组的文件夹下
    const allTasks = getAllTasks();
    expect(allTasks.length).toBe(1);
    expect(allTasks[0].group_folder).toBe('other-group');
  });

  // --- 非主群组可以为自己创建任务 ---
  it('non-main group can schedule for itself', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'self task',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        targetJid: 'other@g.us', // 目标是自己
      },
      'other-group', // 来源：other-group
      false, // isMain = false
      deps,
    );

    const allTasks = getAllTasks();
    expect(allTasks.length).toBe(1);
    expect(allTasks[0].group_folder).toBe('other-group');
  });

  // --- 非主群组不能为其他群组创建任务 ---
  it('non-main group cannot schedule for another group', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'unauthorized',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        targetJid: 'main@g.us', // 试图在主群组创建任务
      },
      'other-group', // 来源：非主群组
      false,
      deps,
    );

    // 任务应该没有被创建
    const allTasks = getAllTasks();
    expect(allTasks.length).toBe(0);
  });

  // --- 目标 JID 未注册时拒绝 ---
  it('rejects schedule_task for unregistered target JID', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'no target',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        targetJid: 'unknown@g.us', // 未注册的群组
      },
      'whatsapp_main',
      true, // 即使是主群组也不能为未注册的群组创建任务
      deps,
    );

    const allTasks = getAllTasks();
    expect(allTasks.length).toBe(0);
  });
});

// ============================================================================
// 测试套件: pause_task 授权
// ============================================================================
// 测试暂停任务的权限控制
describe('pause_task authorization', () => {
  // 预设：创建两个任务（分别属于主群组和普通群组）
  beforeEach(() => {
    createTask({
      id: 'task-main',
      group_folder: 'whatsapp_main', // 属于主群组
      chat_jid: 'main@g.us',
      prompt: 'main task',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: '2025-06-01T00:00:00.000Z',
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });
    createTask({
      id: 'task-other',
      group_folder: 'other-group', // 属于普通群组
      chat_jid: 'other@g.us',
      prompt: 'other task',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: '2025-06-01T00:00:00.000Z',
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });
  });

  // --- 主群组可以暂停任何任务 ---
  it('main group can pause any task', async () => {
    await processTaskIpc(
      { type: 'pause_task', taskId: 'task-other' },
      'whatsapp_main',
      true,
      deps,
    );
    expect(getTaskById('task-other')!.status).toBe('paused');
  });

  // --- 非主群组可以暂停自己的任务 ---
  it('non-main group can pause its own task', async () => {
    await processTaskIpc(
      { type: 'pause_task', taskId: 'task-other' },
      'other-group', // 来源和任务属于同一群组
      false,
      deps,
    );
    expect(getTaskById('task-other')!.status).toBe('paused');
  });

  // --- 非主群组不能暂停其他群组的任务 ---
  it('non-main group cannot pause another groups task', async () => {
    await processTaskIpc(
      { type: 'pause_task', taskId: 'task-main' }, // 试图暂停主群组的任务
      'other-group',
      false,
      deps,
    );
    // 任务状态应保持不变
    expect(getTaskById('task-main')!.status).toBe('active');
  });
});

// ============================================================================
// 测试套件: resume_task 授权
// ============================================================================
// 测试恢复任务的权限控制
describe('resume_task authorization', () => {
  // 预设：创建一个已暂停的任务
  beforeEach(() => {
    createTask({
      id: 'task-paused',
      group_folder: 'other-group',
      chat_jid: 'other@g.us',
      prompt: 'paused task',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: '2025-06-01T00:00:00.000Z',
      status: 'paused', // 初始状态为暂停
      created_at: '2024-01-01T00:00:00.000Z',
    });
  });

  // --- 主群组可以恢复任何任务 ---
  it('main group can resume any task', async () => {
    await processTaskIpc(
      { type: 'resume_task', taskId: 'task-paused' },
      'whatsapp_main',
      true,
      deps,
    );
    expect(getTaskById('task-paused')!.status).toBe('active');
  });

  // --- 非主群组可以恢复自己的任务 ---
  it('non-main group can resume its own task', async () => {
    await processTaskIpc(
      { type: 'resume_task', taskId: 'task-paused' },
      'other-group',
      false,
      deps,
    );
    expect(getTaskById('task-paused')!.status).toBe('active');
  });

  // --- 非主群组不能恢复其他群组的任务 ---
  it('non-main group cannot resume another groups task', async () => {
    await processTaskIpc(
      { type: 'resume_task', taskId: 'task-paused' },
      'third-group', // 第三个群组试图恢复 other-group 的任务
      false,
      deps,
    );
    // 任务应保持暂停状态
    expect(getTaskById('task-paused')!.status).toBe('paused');
  });
});

// ============================================================================
// 测试套件: cancel_task 授权
// ============================================================================
// 测试取消（删除）任务的权限控制
describe('cancel_task authorization', () => {
  // --- 主群组可以取消任何任务 ---
  it('main group can cancel any task', async () => {
    createTask({
      id: 'task-to-cancel',
      group_folder: 'other-group',
      chat_jid: 'other@g.us',
      prompt: 'cancel me',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: null,
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });

    await processTaskIpc(
      { type: 'cancel_task', taskId: 'task-to-cancel' },
      'whatsapp_main',
      true,
      deps,
    );
    // 任务应被彻底删除
    expect(getTaskById('task-to-cancel')).toBeUndefined();
  });

  // --- 非主群组可以取消自己的任务 ---
  it('non-main group can cancel its own task', async () => {
    createTask({
      id: 'task-own',
      group_folder: 'other-group',
      chat_jid: 'other@g.us',
      prompt: 'my task',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: null,
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });

    await processTaskIpc(
      { type: 'cancel_task', taskId: 'task-own' },
      'other-group',
      false,
      deps,
    );
    expect(getTaskById('task-own')).toBeUndefined();
  });

  // --- 非主群组不能取消其他群组的任务 ---
  it('non-main group cannot cancel another groups task', async () => {
    createTask({
      id: 'task-foreign',
      group_folder: 'whatsapp_main', // 属于主群组
      chat_jid: 'main@g.us',
      prompt: 'not yours',
      schedule_type: 'once',
      schedule_value: '2025-06-01T00:00:00',
      context_mode: 'isolated',
      next_run: null,
      status: 'active',
      created_at: '2024-01-01T00:00:00.000Z',
    });

    await processTaskIpc(
      { type: 'cancel_task', taskId: 'task-foreign' },
      'other-group', // 非主群组试图取消主群组的任务
      false,
      deps,
    );
    // 任务应仍然存在
    expect(getTaskById('task-foreign')).toBeDefined();
  });
});

// ============================================================================
// 测试套件: register_group 授权
// ============================================================================
// 测试注册新群组的权限控制
describe('register_group authorization', () => {
  // --- 非主群组不能注册群组 ---
  it('non-main group cannot register a group', async () => {
    await processTaskIpc(
      {
        type: 'register_group',
        jid: 'new@g.us',
        name: 'New Group',
        folder: 'new-group',
        trigger: '@Andy',
      },
      'other-group',
      false, // 非主群组
      deps,
    );

    // 群组注册表不应变化
    expect(groups['new@g.us']).toBeUndefined();
  });

  // --- 主群组不能使用不安全的文件夹路径 ---
  it('main group cannot register with unsafe folder path', async () => {
    await processTaskIpc(
      {
        type: 'register_group',
        jid: 'new@g.us',
        name: 'New Group',
        folder: '../../outside', // 路径遍历攻击
        trigger: '@Andy',
      },
      'whatsapp_main',
      true,
      deps,
    );

    // 即使是主群组，不安全的路径也会被拒绝
    expect(groups['new@g.us']).toBeUndefined();
  });
});

// ============================================================================
// 测试套件: refresh_groups 授权
// ============================================================================
describe('refresh_groups authorization', () => {
  // --- 非主群组不能触发群组刷新 ---
  it('non-main group cannot trigger refresh', async () => {
    // 应被静默阻止（不崩溃、无效果）
    await processTaskIpc(
      { type: 'refresh_groups' },
      'other-group',
      false,
      deps,
    );
    // 能执行到这里说明授权门控正常工作
  });
});

// ============================================================================
// 测试套件: IPC 消息授权
// ============================================================================
// 测试 startIpcWatcher（ipc.ts）中的消息授权模式。
// 授权逻辑：isMain || (targetGroup && targetGroup.folder === sourceGroup)
// 即：主群组可以发送到任何地方，非主群组只能发送到自己的群组
describe('IPC message authorization', () => {
  // 复现 IPC watcher 中的精确授权检查逻辑
  function isMessageAuthorized(
    sourceGroup: string, // 来源群组文件夹
    isMain: boolean, // 是否为主群组
    targetChatJid: string, // 目标聊天 JID
    registeredGroups: Record<string, RegisteredGroup>,
  ): boolean {
    const targetGroup = registeredGroups[targetChatJid];
    // 主群组始终被授权；非主群组需要目标群组的 folder 与来源匹配
    return isMain || (!!targetGroup && targetGroup.folder === sourceGroup);
  }

  // --- 主群组可以发送到任何群组 ---
  it('main group can send to any group', () => {
    expect(
      isMessageAuthorized('whatsapp_main', true, 'other@g.us', groups),
    ).toBe(true);
    expect(
      isMessageAuthorized('whatsapp_main', true, 'third@g.us', groups),
    ).toBe(true);
  });

  // --- 非主群组可以发送到自己的聊天 ---
  it('non-main group can send to its own chat', () => {
    expect(
      isMessageAuthorized('other-group', false, 'other@g.us', groups),
    ).toBe(true);
  });

  // --- 非主群组不能发送到其他群组的聊天 ---
  it('non-main group cannot send to another groups chat', () => {
    expect(isMessageAuthorized('other-group', false, 'main@g.us', groups)).toBe(
      false,
    );
    expect(
      isMessageAuthorized('other-group', false, 'third@g.us', groups),
    ).toBe(false);
  });

  // --- 非主群组不能发送到未注册的 JID ---
  it('non-main group cannot send to unregistered JID', () => {
    expect(
      isMessageAuthorized('other-group', false, 'unknown@g.us', groups),
    ).toBe(false);
  });

  // --- 主群组可以发送到未注册的 JID（主群组始终被授权）---
  it('main group can send to unregistered JID', () => {
    expect(
      isMessageAuthorized('whatsapp_main', true, 'unknown@g.us', groups),
    ).toBe(true);
  });
});

// ============================================================================
// 测试套件: schedule_task 调度类型
// ============================================================================
// 测试 cron、interval、once 三种调度类型的创建和验证
describe('schedule_task schedule types', () => {
  // --- cron 调度：创建任务并计算 next_run ---
  it('creates task with cron schedule and computes next_run', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'cron task',
        schedule_type: 'cron',
        schedule_value: '0 9 * * *', // 每天上午 9 点
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].schedule_type).toBe('cron');
    expect(tasks[0].next_run).toBeTruthy();
    // next_run 应该是未来的有效 ISO 日期
    expect(new Date(tasks[0].next_run!).getTime()).toBeGreaterThan(
      Date.now() - 60000,
    );
  });

  // --- 无效的 cron 表达式被拒绝 ---
  it('rejects invalid cron expression', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'bad cron',
        schedule_type: 'cron',
        schedule_value: 'not a cron', // 无效的 cron 表达式
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    // 任务不应被创建
    expect(getAllTasks()).toHaveLength(0);
  });

  // --- interval 调度：创建任务并计算 next_run ---
  it('creates task with interval schedule', async () => {
    const before = Date.now();

    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'interval task',
        schedule_type: 'interval',
        schedule_value: '3600000', // 1 小时（毫秒）
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].schedule_type).toBe('interval');
    // next_run 应该约为 1 小时后
    const nextRun = new Date(tasks[0].next_run!).getTime();
    expect(nextRun).toBeGreaterThanOrEqual(before + 3600000 - 1000);
    expect(nextRun).toBeLessThanOrEqual(Date.now() + 3600000 + 1000);
  });

  // --- 无效的 interval（非数字）被拒绝 ---
  it('rejects invalid interval (non-numeric)', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'bad interval',
        schedule_type: 'interval',
        schedule_value: 'abc', // 不是数字
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    expect(getAllTasks()).toHaveLength(0);
  });

  // --- 无效的 interval（零值）被拒绝 ---
  it('rejects invalid interval (zero)', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'zero interval',
        schedule_type: 'interval',
        schedule_value: '0', // 零间隔无意义
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    expect(getAllTasks()).toHaveLength(0);
  });

  // --- 无效的 once 时间戳被拒绝 ---
  it('rejects invalid once timestamp', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'bad once',
        schedule_type: 'once',
        schedule_value: 'not-a-date', // 无效日期
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    expect(getAllTasks()).toHaveLength(0);
  });
});

// ============================================================================
// 测试套件: schedule_task context_mode 默认值
// ============================================================================
// context_mode 决定任务容器如何获取上下文：
//   - 'group': 使用群组的对话历史
//   - 'isolated': 不使用群组历史，完全隔离
describe('schedule_task context_mode', () => {
  // --- 接受 context_mode='group' ---
  it('accepts context_mode=group', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'group context',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        context_mode: 'group',
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    expect(tasks[0].context_mode).toBe('group');
  });

  // --- 接受 context_mode='isolated' ---
  it('accepts context_mode=isolated', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'isolated context',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        context_mode: 'isolated',
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    expect(tasks[0].context_mode).toBe('isolated');
  });

  // --- 无效的 context_mode 降级为 'isolated' ---
  it('defaults invalid context_mode to isolated', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'bad context',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        context_mode: 'bogus' as any, // 无效值
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    // 安全降级为 isolated
    expect(tasks[0].context_mode).toBe('isolated');
  });

  // --- 缺失的 context_mode 默认为 'isolated' ---
  it('defaults missing context_mode to isolated', async () => {
    await processTaskIpc(
      {
        type: 'schedule_task',
        prompt: 'no context mode',
        schedule_type: 'once',
        schedule_value: '2025-06-01T00:00:00',
        // 没有指定 context_mode
        targetJid: 'other@g.us',
      },
      'whatsapp_main',
      true,
      deps,
    );

    const tasks = getAllTasks();
    expect(tasks[0].context_mode).toBe('isolated');
  });
});

// ============================================================================
// 测试套件: register_group 成功路径
// ============================================================================
// 测试主群组成功注册新群组的正常流程
describe('register_group success', () => {
  // --- 主群组可以注册新群组 ---
  it('main group can register a new group', async () => {
    await processTaskIpc(
      {
        type: 'register_group',
        jid: 'new@g.us',
        name: 'New Group',
        folder: 'new-group',
        trigger: '@Andy',
      },
      'whatsapp_main',
      true,
      deps,
    );

    // 验证群组已注册到数据库中
    const group = getRegisteredGroup('new@g.us');
    expect(group).toBeDefined();
    expect(group!.name).toBe('New Group');
    expect(group!.folder).toBe('new-group');
    expect(group!.trigger).toBe('@Andy');
  });

  // --- 缺少必填字段时拒绝注册 ---
  it('register_group rejects request with missing fields', async () => {
    await processTaskIpc(
      {
        type: 'register_group',
        jid: 'partial@g.us',
        name: 'Partial',
        // 缺少 folder 和 trigger 字段
      },
      'whatsapp_main',
      true,
      deps,
    );

    // 不完整的请求不应创建群组
    expect(getRegisteredGroup('partial@g.us')).toBeUndefined();
  });
});
