// ============================================================================
// container-runner.test.ts — 容器运行器测试
// ============================================================================
// 测试 container-runner.ts 中 runContainerAgent 函数的超时行为。
// 通过 mock child_process.spawn 来模拟容器进程，验证：
//   1. 超时前已有输出 → 结果为 success
//   2. 超时时无输出 → 结果为 error
//   3. 正常退出后已有输出 → 结果为 success
// ============================================================================

// === 导入 vitest 测试框架 ===
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// === Node.js 事件发射器（用于模拟 ChildProcess 的事件接口） ===
import { EventEmitter } from 'events';
// === PassThrough 流（双向透传流，用于模拟 stdin/stdout/stderr） ===
import { PassThrough } from 'stream';

// ============================================================================
// 标记常量 — 必须与 container-runner.ts 中定义的一致
// ============================================================================
// 容器输出的开始标记（容器在 stdout 中写入此标记表示结构化输出开始）
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
// 容器输出的结束标记（标记之间的内容是 JSON 格式的 ContainerOutput）
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

// ============================================================================
// Mock: 配置模块
// ============================================================================
// 替换 config.js 中的常量，提供测试环境的值
vi.mock('./config.js', () => ({
  CONTAINER_IMAGE: 'nanoclaw-agent:latest',
  CONTAINER_MAX_OUTPUT_SIZE: 10485760, // 10MB 最大输出
  CONTAINER_TIMEOUT: 1800000, // 30 分钟容器超时
  CREDENTIAL_PROXY_PORT: 3001, // 凭证代理端口
  DATA_DIR: '/tmp/nanoclaw-test-data', // 测试数据目录
  GROUPS_DIR: '/tmp/nanoclaw-test-groups', // 测试群组目录
  IDLE_TIMEOUT: 1800000, // 30 分钟空闲超时
  TIMEZONE: 'America/Los_Angeles', // 时区设置
}));

// ============================================================================
// Mock: 日志模块
// ============================================================================
// 用空函数替换 logger，避免测试时打印日志
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ============================================================================
// Mock: 文件系统模块
// ============================================================================
// 保留原始 fs 模块的大部分功能，但 mock 掉具体的文件操作
// 这样 container-runner 中的文件操作（写入 prompt、读取配置等）不会
// 真的触碰文件系统
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(() => false), // 默认文件不存在
      mkdirSync: vi.fn(), // 创建目录：空操作
      writeFileSync: vi.fn(), // 写文件：空操作
      readFileSync: vi.fn(() => ''), // 读文件：返回空字符串
      readdirSync: vi.fn(() => []), // 读目录：返回空数组
      statSync: vi.fn(() => ({ isDirectory: () => false })), // 文件状态
      copyFileSync: vi.fn(), // 复制文件：空操作
    },
  };
});

// ============================================================================
// Mock: 挂载安全验证模块
// ============================================================================
// 跳过挂载路径安全检查（返回空数组表示无额外挂载）
vi.mock('./mount-security.js', () => ({
  validateAdditionalMounts: vi.fn(() => []),
}));

// ============================================================================
// 辅助函数: 创建模拟的 ChildProcess 对象
// ============================================================================
// 创建一个带有 stdin/stdout/stderr 流和 kill 方法的假进程
// 这个对象可以被 container-runner 当作真正的子进程来使用
function createFakeProcess() {
  // 基于 EventEmitter 创建，添加 ChildProcess 需要的属性
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  };
  proc.stdin = new PassThrough(); // 标准输入流
  proc.stdout = new PassThrough(); // 标准输出流（容器结果从这里读取）
  proc.stderr = new PassThrough(); // 标准错误流
  proc.kill = vi.fn(); // mock kill 方法
  proc.pid = 12345; // 假的进程 ID
  return proc;
}

// 模块级变量：当前测试使用的假进程（spawn 返回此对象）
let fakeProc: ReturnType<typeof createFakeProcess>;

// ============================================================================
// Mock: child_process 模块
// ============================================================================
// mock spawn 使其返回 fakeProc（允许测试控制进程行为）
// mock exec 使其立即成功回调（用于容器清理等操作）
vi.mock('child_process', async () => {
  const actual =
    await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn(() => fakeProc),
    exec: vi.fn(
      (_cmd: string, _opts: unknown, cb?: (err: Error | null) => void) => {
        if (cb) cb(null);
        return new EventEmitter();
      },
    ),
  };
});

// ============================================================================
// 导入被测模块（必须在所有 mock 之后导入）
// ============================================================================
import { runContainerAgent, ContainerOutput } from './container-runner.js';
import type { RegisteredGroup } from './types.js';

// ============================================================================
// 测试数据: 注册的群组信息
// ============================================================================
const testGroup: RegisteredGroup = {
  name: 'Test Group',
  folder: 'test-group', // 群组文件夹名
  trigger: '@Andy', // 触发词
  added_at: new Date().toISOString(),
};

// ============================================================================
// 测试数据: 容器输入参数
// ============================================================================
const testInput = {
  prompt: 'Hello', // 发送给 Agent 的 prompt
  groupFolder: 'test-group', // 群组文件夹
  chatJid: 'test@g.us', // 聊天 JID
  isMain: false, // 非主群组
};

// ============================================================================
// 辅助函数: 模拟容器在 stdout 中发送结构化输出
// ============================================================================
// 将 ContainerOutput 对象包裹在 START/END 标记之间写入 stdout
// 这模拟了容器 Agent 完成处理后写回结果的过程
function emitOutputMarker(
  proc: ReturnType<typeof createFakeProcess>,
  output: ContainerOutput,
) {
  const json = JSON.stringify(output);
  proc.stdout.push(`${OUTPUT_START_MARKER}\n${json}\n${OUTPUT_END_MARKER}\n`);
}

// ============================================================================
// 测试套件: 容器运行器的超时行为
// ============================================================================
describe('container-runner timeout behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers(); // 使用虚拟计时器（可手动推进时间）
    fakeProc = createFakeProcess(); // 每个测试创建新的假进程
  });

  afterEach(() => {
    vi.useRealTimers(); // 恢复真实计时器
  });

  // --------------------------------------------------------------------------
  // 测试: 超时前已有输出 → 应视为成功（不是错误）
  // --------------------------------------------------------------------------
  // 场景：Agent 正常输出了结果，但由于某种原因容器没有立刻退出，
  //       最终被硬超时（IDLE_TIMEOUT + 30s = 1830000ms）杀死。
  //       由于已经收到了有效输出，结果应该是 success。
  it('timeout after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {}, // onStderr 回调（忽略）
      onOutput, // 输出回调
    );

    // 模拟容器发送成功输出
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Here is my response',
      newSessionId: 'session-123',
    });

    // 让输出处理逻辑执行
    await vi.advanceTimersByTimeAsync(10);

    // 触发硬超时（IDLE_TIMEOUT 30min + 30s 缓冲 = 1830000ms）
    await vi.advanceTimersByTimeAsync(1830000);

    // 模拟容器被超时杀死后的 close 事件（退出码 137 = SIGKILL）
    fakeProc.emit('close', 137);

    // 让 promise 完成
    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    // 虽然容器被杀死了，但之前已收到输出，所以结果是 success
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-123');
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'Here is my response' }),
    );
  });

  // --------------------------------------------------------------------------
  // 测试: 超时时无输出 → 应视为错误
  // --------------------------------------------------------------------------
  // 场景：容器运行了很长时间但没有任何输出，最终被硬超时杀死。
  //       由于没有收到任何结果，应该返回 error 并包含 "timed out" 信息。
  it('timeout with no output resolves as error', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // 不发送任何输出 — 直接触发硬超时
    await vi.advanceTimersByTimeAsync(1830000);

    // 模拟容器被杀死
    fakeProc.emit('close', 137);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    // 无输出 + 超时 = 错误
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
    // onOutput 不应被调用（因为没有输出）
    expect(onOutput).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------------------
  // 测试: 有输出后正常退出 → 应视为成功
  // --------------------------------------------------------------------------
  // 场景：容器正常输出结果并以退出码 0 退出（最常见的正常流程）
  it('normal exit after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // 模拟容器发送成功输出
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Done',
      newSessionId: 'session-456',
    });

    await vi.advanceTimersByTimeAsync(10);

    // 容器正常退出（退出码 0）
    fakeProc.emit('close', 0);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-456');
  });
});
