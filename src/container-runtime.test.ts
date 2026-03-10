// ============================================================================
// container-runtime.test.ts — 容器运行时抽象层的单元测试
// ============================================================================
// 测试 container-runtime.ts 中的容器管理功能。
// 使用 vi.mock 模拟 child_process 和 logger，隔离系统依赖。
// 主要验证：
//   - readonlyMountArgs 生成正确的挂载参数
//   - stopContainer 生成正确的停止命令
//   - ensureContainerRuntimeRunning 的运行时检测逻辑
//   - cleanupOrphans 的孤儿容器清理逻辑
// ============================================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 模拟 logger——避免测试输出中出现日志
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 模拟 child_process——控制 execSync 的行为
const mockExecSync = vi.fn();
vi.mock('child_process', () => ({
  execSync: (...args: unknown[]) => mockExecSync(...args),
}));

import {
  CONTAINER_RUNTIME_BIN,
  readonlyMountArgs,
  stopContainer,
  ensureContainerRuntimeRunning,
  cleanupOrphans,
} from './container-runtime.js';
import { logger } from './logger.js';

beforeEach(() => {
  vi.clearAllMocks(); // 每个测试前清除所有模拟的调用记录
});

// --- 纯函数测试 ---

describe('readonlyMountArgs', () => {
  // 测试只读挂载参数生成——应返回 -v 标志和 :ro 后缀
  it('returns -v flag with :ro suffix', () => {
    const args = readonlyMountArgs('/host/path', '/container/path');
    expect(args).toEqual(['-v', '/host/path:/container/path:ro']);
  });
});

describe('stopContainer', () => {
  // 测试停止命令生成——应使用正确的容器运行时二进制文件
  it('returns stop command using CONTAINER_RUNTIME_BIN', () => {
    expect(stopContainer('nanoclaw-test-123')).toBe(
      `${CONTAINER_RUNTIME_BIN} stop nanoclaw-test-123`,
    );
  });
});

// --- ensureContainerRuntimeRunning 测试 ---

describe('ensureContainerRuntimeRunning', () => {
  // 测试运行时已在运行——应只检查一次，不做其他操作
  it('does nothing when runtime is already running', () => {
    mockExecSync.mockReturnValueOnce('');

    ensureContainerRuntimeRunning();

    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync).toHaveBeenCalledWith(`${CONTAINER_RUNTIME_BIN} info`, {
      stdio: 'pipe',
      timeout: 10000,
    });
    expect(logger.debug).toHaveBeenCalledWith(
      'Container runtime already running',
    );
  });

  // 测试运行时未运行——docker info 失败时应抛出异常
  it('throws when docker info fails', () => {
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('Cannot connect to the Docker daemon');
    });

    expect(() => ensureContainerRuntimeRunning()).toThrow(
      'Container runtime is required but failed to start',
    );
    expect(logger.error).toHaveBeenCalled();
  });
});

// --- cleanupOrphans 测试 ---

describe('cleanupOrphans', () => {
  // 测试清理孤儿容器——应逐个停止所有以 nanoclaw- 开头的容器
  it('stops orphaned nanoclaw containers', () => {
    // docker ps 返回容器名称列表
    mockExecSync.mockReturnValueOnce(
      'nanoclaw-group1-111\nnanoclaw-group2-222\n',
    );
    // stop 命令成功
    mockExecSync.mockReturnValue('');

    cleanupOrphans();

    // 1 次 ps + 2 次 stop = 3 次调用
    expect(mockExecSync).toHaveBeenCalledTimes(3);
    expect(mockExecSync).toHaveBeenNthCalledWith(
      2,
      `${CONTAINER_RUNTIME_BIN} stop nanoclaw-group1-111`,
      { stdio: 'pipe' },
    );
    expect(mockExecSync).toHaveBeenNthCalledWith(
      3,
      `${CONTAINER_RUNTIME_BIN} stop nanoclaw-group2-222`,
      { stdio: 'pipe' },
    );
    expect(logger.info).toHaveBeenCalledWith(
      { count: 2, names: ['nanoclaw-group1-111', 'nanoclaw-group2-222'] },
      'Stopped orphaned containers',
    );
  });

  // 测试无孤儿容器——不应有任何停止操作
  it('does nothing when no orphans exist', () => {
    mockExecSync.mockReturnValueOnce('');

    cleanupOrphans();

    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  // 测试 ps 命令失败——应记录警告但不崩溃
  it('warns and continues when ps fails', () => {
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('docker not available');
    });

    cleanupOrphans(); // 不应抛出异常

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'Failed to clean up orphaned containers',
    );
  });

  // 测试单个容器停止失败——应继续停止剩余容器
  it('continues stopping remaining containers when one stop fails', () => {
    mockExecSync.mockReturnValueOnce('nanoclaw-a-1\nnanoclaw-b-2\n');
    // 第一个 stop 失败
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('already stopped');
    });
    // 第二个 stop 成功
    mockExecSync.mockReturnValueOnce('');

    cleanupOrphans(); // 不应抛出异常

    expect(mockExecSync).toHaveBeenCalledTimes(3);
    expect(logger.info).toHaveBeenCalledWith(
      { count: 2, names: ['nanoclaw-a-1', 'nanoclaw-b-2'] },
      'Stopped orphaned containers',
    );
  });
});
