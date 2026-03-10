// ============================================================================
// group-folder.test.ts — 群组文件夹验证和路径解析的单元测试
// ============================================================================
// 测试 group-folder.ts 中的文件夹名验证、安全路径解析功能。
// 重点验证路径遍历攻击（path traversal）的防御。
// ============================================================================

import path from 'path';

import { describe, expect, it } from 'vitest';

import {
  isValidGroupFolder,
  resolveGroupFolderPath,
  resolveGroupIpcPath,
} from './group-folder.js';

describe('group folder validation', () => {
  // 测试合法的群组文件夹名——应全部通过验证
  it('accepts normal group folder names', () => {
    expect(isValidGroupFolder('main')).toBe(true);
    expect(isValidGroupFolder('family-chat')).toBe(true);
    expect(isValidGroupFolder('Team_42')).toBe(true);
  });

  // 测试路径遍历和保留名称——应全部拒绝
  it('rejects traversal and reserved names', () => {
    expect(isValidGroupFolder('../../etc')).toBe(false); // 路径遍历
    expect(isValidGroupFolder('/tmp')).toBe(false); // 绝对路径
    expect(isValidGroupFolder('global')).toBe(false); // 保留名称
    expect(isValidGroupFolder('')).toBe(false); // 空字符串
  });

  // 测试安全路径解析——解析后路径应在 groups/ 目录下
  it('resolves safe paths under groups directory', () => {
    const resolved = resolveGroupFolderPath('family-chat');
    expect(resolved.endsWith(`${path.sep}groups${path.sep}family-chat`)).toBe(
      true,
    );
  });

  // 测试 IPC 路径解析——解析后路径应在 data/ipc/ 目录下
  it('resolves safe paths under data ipc directory', () => {
    const resolved = resolveGroupIpcPath('family-chat');
    expect(
      resolved.endsWith(`${path.sep}data${path.sep}ipc${path.sep}family-chat`),
    ).toBe(true);
  });

  // 测试不安全文件夹名——解析时应抛出异常
  it('throws for unsafe folder names', () => {
    expect(() => resolveGroupFolderPath('../../etc')).toThrow();
    expect(() => resolveGroupIpcPath('/tmp')).toThrow();
  });
});
