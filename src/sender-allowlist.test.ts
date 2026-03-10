// ============================================================================
// sender-allowlist.test.ts — 发送者白名单测试
// ============================================================================
// 测试 sender-allowlist.ts 中的所有导出函数：
//   - loadSenderAllowlist: 从 JSON 文件加载白名单配置
//   - isSenderAllowed: 检查某发送者是否被允许
//   - shouldDropMessage: 检查是否应该丢弃消息（drop 模式）
//   - isTriggerAllowed: 检查发送者是否有权触发 Agent
// 测试覆盖了各种边界情况：文件缺失、无效 JSON、schema 错误、
// per-chat 覆盖等。
// ============================================================================

// === 标准库导入 ===
import fs from 'fs'; // 文件系统（创建临时目录、写入配置文件）
import os from 'os'; // 操作系统（获取临时目录路径）
import path from 'path'; // 路径处理
// === vitest 测试框架 ===
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// === 导入被测模块的所有导出 ===
import {
  isSenderAllowed, // 检查发送者是否在白名单中
  isTriggerAllowed, // 检查发送者是否有权触发（结合 allow + mode）
  loadSenderAllowlist, // 从文件加载白名单配置
  SenderAllowlistConfig, // 白名单配置类型
  shouldDropMessage, // 检查消息是否应被丢弃
} from './sender-allowlist.js';

// 临时目录路径（每个测试前创建，测试后删除）
let tmpDir: string;

// ============================================================================
// 辅助函数: 生成配置文件路径
// ============================================================================
function cfgPath(name = 'sender-allowlist.json'): string {
  return path.join(tmpDir, name);
}

// ============================================================================
// 辅助函数: 将配置对象写入 JSON 文件
// ============================================================================
function writeConfig(config: unknown, name?: string): string {
  const p = cfgPath(name);
  fs.writeFileSync(p, JSON.stringify(config));
  return p;
}

// ============================================================================
// 测试生命周期: 创建/清理临时目录
// ============================================================================
beforeEach(() => {
  // 创建唯一的临时目录，避免测试间干扰
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'allowlist-test-'));
});

afterEach(() => {
  // 递归删除临时目录及其所有内容
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ============================================================================
// 测试套件: loadSenderAllowlist — 配置文件加载
// ============================================================================
describe('loadSenderAllowlist', () => {
  // --- 文件不存在时返回默认配置（允许所有人） ---
  it('returns allow-all defaults when file is missing', () => {
    const cfg = loadSenderAllowlist(cfgPath());
    expect(cfg.default.allow).toBe('*'); // '*' 表示允许所有发送者
    expect(cfg.default.mode).toBe('trigger'); // 默认模式：仅限制触发
    expect(cfg.logDenied).toBe(true); // 默认记录被拒绝的请求
  });

  // --- 加载 allow='*' 配置 ---
  it('loads allow=* config', () => {
    const p = writeConfig({
      default: { allow: '*', mode: 'trigger' },
      chats: {},
      logDenied: false,
    });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toBe('*');
    expect(cfg.logDenied).toBe(false); // logDenied 应按配置为 false
  });

  // --- 加载 allow=[]（拒绝所有人）---
  it('loads allow=[] (deny all)', () => {
    const p = writeConfig({
      default: { allow: [], mode: 'trigger' },
      chats: {},
    });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toEqual([]); // 空数组 = 不允许任何人
  });

  // --- 加载 allow=[具体列表] ---
  it('loads allow=[list]', () => {
    const p = writeConfig({
      default: { allow: ['alice', 'bob'], mode: 'drop' },
      chats: {},
    });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toEqual(['alice', 'bob']);
    expect(cfg.default.mode).toBe('drop'); // drop 模式：直接丢弃消息
  });

  // --- per-chat 覆盖优先于默认规则 ---
  it('per-chat override beats default', () => {
    const p = writeConfig({
      default: { allow: '*', mode: 'trigger' },
      chats: { 'group-a': { allow: ['alice'], mode: 'drop' } },
    });
    const cfg = loadSenderAllowlist(p);
    // group-a 有自己的规则，不使用 default
    expect(cfg.chats['group-a'].allow).toEqual(['alice']);
    expect(cfg.chats['group-a'].mode).toBe('drop');
  });

  // --- 无效 JSON 时回退到允许所有人 ---
  it('returns allow-all on invalid JSON', () => {
    const p = cfgPath();
    fs.writeFileSync(p, '{ not valid json }}}');
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toBe('*'); // 解析失败 → 安全降级
  });

  // --- 无效 schema 时回退到允许所有人 ---
  it('returns allow-all on invalid schema', () => {
    const p = writeConfig({ default: { oops: true } });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toBe('*'); // 缺少 allow/mode → 无效
  });

  // --- allow 数组中包含非字符串项时拒绝 ---
  it('rejects non-string allow array items', () => {
    const p = writeConfig({
      default: { allow: [123, null, true], mode: 'trigger' },
      chats: {},
    });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.default.allow).toBe('*'); // 类型不对 → 回退到默认
  });

  // --- 无效的 per-chat 条目被跳过，有效的保留 ---
  it('skips invalid per-chat entries', () => {
    const p = writeConfig({
      default: { allow: '*', mode: 'trigger' },
      chats: {
        good: { allow: ['alice'], mode: 'trigger' }, // 有效
        bad: { allow: 123 }, // 无效（allow 应该是数组或 '*'）
      },
    });
    const cfg = loadSenderAllowlist(p);
    expect(cfg.chats['good']).toBeDefined(); // 有效条目保留
    expect(cfg.chats['bad']).toBeUndefined(); // 无效条目被丢弃
  });
});

// ============================================================================
// 测试套件: isSenderAllowed — 发送者权限检查
// ============================================================================
describe('isSenderAllowed', () => {
  // --- allow='*' 允许任何发送者 ---
  it('allow=* allows any sender', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: '*', mode: 'trigger' },
      chats: {},
      logDenied: true,
    };
    expect(isSenderAllowed('g1', 'anyone', cfg)).toBe(true);
  });

  // --- allow=[] 拒绝任何发送者 ---
  it('allow=[] denies any sender', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: [], mode: 'trigger' },
      chats: {},
      logDenied: true,
    };
    expect(isSenderAllowed('g1', 'anyone', cfg)).toBe(false);
  });

  // --- allow=[列表] 只允许精确匹配 ---
  it('allow=[list] allows exact match only', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: ['alice', 'bob'], mode: 'trigger' },
      chats: {},
      logDenied: true,
    };
    expect(isSenderAllowed('g1', 'alice', cfg)).toBe(true); // 在列表中
    expect(isSenderAllowed('g1', 'eve', cfg)).toBe(false); // 不在列表中
  });

  // --- per-chat 规则优先于 default ---
  it('uses per-chat entry over default', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: '*', mode: 'trigger' },
      chats: { g1: { allow: ['alice'], mode: 'trigger' } },
      logDenied: true,
    };
    // g1 有自己的规则：只允许 alice
    expect(isSenderAllowed('g1', 'bob', cfg)).toBe(false);
    // g2 没有专门规则，使用 default（允许所有人）
    expect(isSenderAllowed('g2', 'bob', cfg)).toBe(true);
  });
});

// ============================================================================
// 测试套件: shouldDropMessage — 消息丢弃模式检查
// ============================================================================
describe('shouldDropMessage', () => {
  // --- trigger 模式不丢弃消息（消息存入数据库，只是不触发 Agent）---
  it('returns false for trigger mode', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: '*', mode: 'trigger' },
      chats: {},
      logDenied: true,
    };
    expect(shouldDropMessage('g1', cfg)).toBe(false);
  });

  // --- drop 模式丢弃消息（消息完全不处理）---
  it('returns true for drop mode', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: '*', mode: 'drop' },
      chats: {},
      logDenied: true,
    };
    expect(shouldDropMessage('g1', cfg)).toBe(true);
  });

  // --- per-chat 模式覆盖 ---
  it('per-chat mode override', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: '*', mode: 'trigger' }, // 默认 trigger
      chats: { g1: { allow: '*', mode: 'drop' } }, // g1 覆盖为 drop
      logDenied: true,
    };
    expect(shouldDropMessage('g1', cfg)).toBe(true); // g1 用 per-chat 的 drop
    expect(shouldDropMessage('g2', cfg)).toBe(false); // g2 用 default 的 trigger
  });
});

// ============================================================================
// 测试套件: isTriggerAllowed — 触发权限检查（综合 allow + mode）
// ============================================================================
describe('isTriggerAllowed', () => {
  // --- 允许的发送者可以触发 ---
  it('allows trigger for allowed sender', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: ['alice'], mode: 'trigger' },
      chats: {},
      logDenied: false,
    };
    expect(isTriggerAllowed('g1', 'alice', cfg)).toBe(true);
  });

  // --- 不允许的发送者不能触发 ---
  it('denies trigger for disallowed sender', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: ['alice'], mode: 'trigger' },
      chats: {},
      logDenied: false,
    };
    expect(isTriggerAllowed('g1', 'eve', cfg)).toBe(false);
  });

  // --- logDenied=true 时记录被拒绝的触发（验证不崩溃）---
  it('logs when logDenied is true', () => {
    const cfg: SenderAllowlistConfig = {
      default: { allow: ['alice'], mode: 'trigger' },
      chats: {},
      logDenied: true,
    };
    isTriggerAllowed('g1', 'eve', cfg);
    // logger.debug 会被调用 — 这里只验证不会崩溃；logger 是真实的 pino 实例
  });
});
