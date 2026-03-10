// ============================================================================
// channels/registry.test.ts — 频道注册表的单元测试
// ============================================================================
// 测试 channels/registry.ts 中频道工厂的注册、查询和覆盖功能。
// 注意：注册表是模块级状态，测试之间共享（测试顺序会影响结果）。
// ============================================================================

import { describe, it, expect, beforeEach } from 'vitest';

import {
  registerChannel,
  getChannelFactory,
  getRegisteredChannelNames,
} from './registry.js';

describe('channel registry', () => {
  // 注意：注册表是模块级共享状态，测试按顺序执行时累积注册

  // 测试查询不存在的频道——应返回 undefined
  it('getChannelFactory returns undefined for unknown channel', () => {
    expect(getChannelFactory('nonexistent')).toBeUndefined();
  });

  // 测试注册和查询的往返一致性——注册后能用同名查到
  it('registerChannel and getChannelFactory round-trip', () => {
    const factory = () => null;
    registerChannel('test-channel', factory);
    expect(getChannelFactory('test-channel')).toBe(factory);
  });

  // 测试 getRegisteredChannelNames 返回所有已注册频道名
  it('getRegisteredChannelNames includes registered channels', () => {
    registerChannel('another-channel', () => null);
    const names = getRegisteredChannelNames();
    expect(names).toContain('test-channel');
    expect(names).toContain('another-channel');
  });

  // 测试重复注册——后者覆盖前者
  it('later registration overwrites earlier one', () => {
    const factory1 = () => null;
    const factory2 = () => null;
    registerChannel('overwrite-test', factory1);
    registerChannel('overwrite-test', factory2);
    expect(getChannelFactory('overwrite-test')).toBe(factory2);
  });
});
