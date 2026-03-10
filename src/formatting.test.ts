// ============================================================================
// formatting.test.ts — 消息格式化与触发词匹配测试
// ============================================================================
// 测试消息处理管道中的格式化功能：
//   1. escapeXml: XML 特殊字符转义（用于构建 XML 格式的 prompt）
//   2. formatMessages: 将消息数组格式化为 XML（发送给 Agent 的输入格式）
//   3. TRIGGER_PATTERN: 触发词正则表达式的匹配行为
//   4. stripInternalTags / formatOutbound: 输出消息中 <internal> 标签的清理
//   5. trigger gating: 触发门控逻辑（requiresTrigger 与 isMain 的交互）
// ============================================================================

// === vitest 测试框架 ===
import { describe, it, expect } from 'vitest';

// === 导入配置常量（助手名称和触发词模式）===
import { ASSISTANT_NAME, TRIGGER_PATTERN } from './config.js';
// === 导入被测的格式化函数 ===
import {
  escapeXml, // XML 字符转义
  formatMessages, // 消息数组 → XML 字符串
  formatOutbound, // 输出消息清理（去除 internal 标签 + 前缀）
  stripInternalTags, // 移除 <internal>...</internal> 标签
} from './router.js';
// === 消息类型定义 ===
import { NewMessage } from './types.js';

// ============================================================================
// 辅助函数: 创建测试消息
// ============================================================================
// 提供默认值，允许通过 overrides 覆盖任意字段
function makeMsg(overrides: Partial<NewMessage> = {}): NewMessage {
  return {
    id: '1',
    chat_jid: 'group@g.us',
    sender: '123@s.whatsapp.net',
    sender_name: 'Alice',
    content: 'hello',
    timestamp: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ============================================================================
// 测试套件: escapeXml — XML 特殊字符转义
// ============================================================================
// 这些字符在 XML 中有特殊含义，必须转义才能安全嵌入 XML 文档
describe('escapeXml', () => {
  // --- & → &amp; ---
  it('escapes ampersands', () => {
    expect(escapeXml('a & b')).toBe('a &amp; b');
  });

  // --- < → &lt; ---
  it('escapes less-than', () => {
    expect(escapeXml('a < b')).toBe('a &lt; b');
  });

  // --- > → &gt; ---
  it('escapes greater-than', () => {
    expect(escapeXml('a > b')).toBe('a &gt; b');
  });

  // --- " → &quot; ---
  it('escapes double quotes', () => {
    expect(escapeXml('"hello"')).toBe('&quot;hello&quot;');
  });

  // --- 多个特殊字符同时出现 ---
  it('handles multiple special characters together', () => {
    expect(escapeXml('a & b < c > d "e"')).toBe(
      'a &amp; b &lt; c &gt; d &quot;e&quot;',
    );
  });

  // --- 不含特殊字符的字符串直接透传 ---
  it('passes through strings with no special chars', () => {
    expect(escapeXml('hello world')).toBe('hello world');
  });

  // --- 空字符串 ---
  it('handles empty string', () => {
    expect(escapeXml('')).toBe('');
  });
});

// ============================================================================
// 测试套件: formatMessages — 消息格式化为 XML
// ============================================================================
// formatMessages 将 NewMessage[] 转换为 XML 字符串，作为 Agent 的 prompt 输入。
// 格式包含 <context> 头（时区信息）和 <messages> 体（每条消息一个 XML 元素）。
describe('formatMessages', () => {
  const TZ = 'UTC'; // 使用 UTC 时区避免时区偏移干扰测试

  // --- 单条消息格式化 ---
  it('formats a single message as XML with context header', () => {
    const result = formatMessages([makeMsg()], TZ);
    expect(result).toContain('<context timezone="UTC" />'); // 时区头
    expect(result).toContain('<message sender="Alice"'); // 发送者属性
    expect(result).toContain('>hello</message>'); // 消息内容
    expect(result).toContain('Jan 1, 2024'); // 格式化后的日期
  });

  // --- 多条消息格式化 ---
  it('formats multiple messages', () => {
    const msgs = [
      makeMsg({
        id: '1',
        sender_name: 'Alice',
        content: 'hi',
        timestamp: '2024-01-01T00:00:00.000Z',
      }),
      makeMsg({
        id: '2',
        sender_name: 'Bob',
        content: 'hey',
        timestamp: '2024-01-01T01:00:00.000Z',
      }),
    ];
    const result = formatMessages(msgs, TZ);
    expect(result).toContain('sender="Alice"');
    expect(result).toContain('sender="Bob"');
    expect(result).toContain('>hi</message>');
    expect(result).toContain('>hey</message>');
  });

  // --- 发送者名称中的特殊字符被转义 ---
  it('escapes special characters in sender names', () => {
    const result = formatMessages([makeMsg({ sender_name: 'A & B <Co>' })], TZ);
    expect(result).toContain('sender="A &amp; B &lt;Co&gt;"');
  });

  // --- 消息内容中的特殊字符被转义（防止 XSS/注入）---
  it('escapes special characters in content', () => {
    const result = formatMessages(
      [makeMsg({ content: '<script>alert("xss")</script>' })],
      TZ,
    );
    expect(result).toContain(
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;',
    );
  });

  // --- 空消息数组 ---
  it('handles empty array', () => {
    const result = formatMessages([], TZ);
    expect(result).toContain('<context timezone="UTC" />');
    expect(result).toContain('<messages>\n\n</messages>');
  });

  // --- 时间戳按指定时区转换 ---
  it('converts timestamps to local time for given timezone', () => {
    // 2024-01-01T18:30:00Z 在 America/New_York (EST) = 下午1:30
    const result = formatMessages(
      [makeMsg({ timestamp: '2024-01-01T18:30:00.000Z' })],
      'America/New_York',
    );
    expect(result).toContain('1:30');
    expect(result).toContain('PM');
    expect(result).toContain('<context timezone="America/New_York" />');
  });
});

// ============================================================================
// 测试套件: TRIGGER_PATTERN — 触发词正则表达式
// ============================================================================
// TRIGGER_PATTERN 匹配消息开头的 @AssistantName，用于判断是否应触发 Agent。
// 它是一个大小写不敏感的正则，要求 @Name 在消息开头且后面是词边界。
describe('TRIGGER_PATTERN', () => {
  const name = ASSISTANT_NAME; // 当前配置的助手名称
  const lower = name.toLowerCase();
  const upper = name.toUpperCase();

  // --- 匹配消息开头的 @name ---
  it('matches @name at start of message', () => {
    expect(TRIGGER_PATTERN.test(`@${name} hello`)).toBe(true);
  });

  // --- 大小写不敏感 ---
  it('matches case-insensitively', () => {
    expect(TRIGGER_PATTERN.test(`@${lower} hello`)).toBe(true);
    expect(TRIGGER_PATTERN.test(`@${upper} hello`)).toBe(true);
  });

  // --- 不匹配消息中间的 @name ---
  it('does not match when not at start of message', () => {
    expect(TRIGGER_PATTERN.test(`hello @${name}`)).toBe(false);
  });

  // --- 不匹配部分名称如 @NameExtra（要求词边界）---
  it('does not match partial name like @NameExtra (word boundary)', () => {
    expect(TRIGGER_PATTERN.test(`@${name}extra hello`)).toBe(false);
  });

  // --- 所有格形式 @name's 可以匹配（撇号前是词边界）---
  it('matches with word boundary before apostrophe', () => {
    expect(TRIGGER_PATTERN.test(`@${name}'s thing`)).toBe(true);
  });

  // --- 单独的 @name（字符串末尾是词边界）---
  it('matches @name alone (end of string is a word boundary)', () => {
    expect(TRIGGER_PATTERN.test(`@${name}`)).toBe(true);
  });

  // --- 前导空格被 trim 后可以匹配 ---
  it('matches with leading whitespace after trim', () => {
    // 实际使用中会先 trim: TRIGGER_PATTERN.test(m.content.trim())
    expect(TRIGGER_PATTERN.test(`@${name} hey`.trim())).toBe(true);
  });
});

// ============================================================================
// 测试套件: stripInternalTags — 移除 <internal> 标签
// ============================================================================
// Agent 的回复中可能包含 <internal>...</internal> 标签，
// 这些内容是给系统内部使用的，不应发送给用户。
describe('stripInternalTags', () => {
  // --- 单行 internal 标签被移除 ---
  it('strips single-line internal tags', () => {
    expect(stripInternalTags('hello <internal>secret</internal> world')).toBe(
      'hello  world',
    );
  });

  // --- 多行 internal 标签被移除 ---
  it('strips multi-line internal tags', () => {
    expect(
      stripInternalTags('hello <internal>\nsecret\nstuff\n</internal> world'),
    ).toBe('hello  world');
  });

  // --- 多个 internal 标签块都被移除 ---
  it('strips multiple internal tag blocks', () => {
    expect(
      stripInternalTags('<internal>a</internal>hello<internal>b</internal>'),
    ).toBe('hello');
  });

  // --- 全部内容都是 internal 时返回空字符串 ---
  it('returns empty string when text is only internal tags', () => {
    expect(stripInternalTags('<internal>only this</internal>')).toBe('');
  });
});

// ============================================================================
// 测试套件: formatOutbound — 输出消息格式化
// ============================================================================
// formatOutbound 是最终的输出处理函数，去除 internal 标签后返回清理过的文本
describe('formatOutbound', () => {
  // --- 普通文本直接返回 ---
  it('returns text with internal tags stripped', () => {
    expect(formatOutbound('hello world')).toBe('hello world');
  });

  // --- 全部是 internal 内容时返回空字符串 ---
  it('returns empty string when all text is internal', () => {
    expect(formatOutbound('<internal>hidden</internal>')).toBe('');
  });

  // --- internal 标签被移除，其余文本保留 ---
  it('strips internal tags from remaining text', () => {
    expect(
      formatOutbound('<internal>thinking</internal>The answer is 42'),
    ).toBe('The answer is 42');
  });
});

// ============================================================================
// 测试套件: trigger gating — 触发门控逻辑
// ============================================================================
// 复现 processGroupMessages 和 startMessageLoop 中的实际逻辑：
//   if (!isMainGroup && group.requiresTrigger !== false) { 检查触发词 }
// 这决定了哪些群组需要 @mention 才能触发 Agent，哪些自动触发。
describe('trigger gating (requiresTrigger interaction)', () => {
  // 复现代码中的实际判断逻辑
  function shouldRequireTrigger(
    isMainGroup: boolean,
    requiresTrigger: boolean | undefined,
  ): boolean {
    // 主群组永远不需要触发词
    // 非主群组：requiresTrigger 默认为 true（undefined !== false → true）
    return !isMainGroup && requiresTrigger !== false;
  }

  // 判断一批消息是否应该被处理
  function shouldProcess(
    isMainGroup: boolean,
    requiresTrigger: boolean | undefined,
    messages: NewMessage[],
  ): boolean {
    // 不需要触发词的群组：直接处理
    if (!shouldRequireTrigger(isMainGroup, requiresTrigger)) return true;
    // 需要触发词：至少一条消息包含触发词才处理
    return messages.some((m) => TRIGGER_PATTERN.test(m.content.trim()));
  }

  // --- 主群组: 永远处理（不需要触发词）---
  it('main group always processes (no trigger needed)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(true, undefined, msgs)).toBe(true);
  });

  // --- 主群组: 即使 requiresTrigger=true 也处理 ---
  it('main group processes even with requiresTrigger=true', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(true, true, msgs)).toBe(true);
  });

  // --- 非主群组 + requiresTrigger=undefined: 需要触发词（默认行为）---
  it('non-main group with requiresTrigger=undefined requires trigger (defaults to true)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, undefined, msgs)).toBe(false);
  });

  // --- 非主群组 + requiresTrigger=true: 需要触发词 ---
  it('non-main group with requiresTrigger=true requires trigger', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, true, msgs)).toBe(false);
  });

  // --- 非主群组 + requiresTrigger=true + 有触发词: 处理 ---
  it('non-main group with requiresTrigger=true processes when trigger present', () => {
    const msgs = [makeMsg({ content: `@${ASSISTANT_NAME} do something` })];
    expect(shouldProcess(false, true, msgs)).toBe(true);
  });

  // --- 非主群组 + requiresTrigger=false: 不需要触发词（始终处理）---
  it('non-main group with requiresTrigger=false always processes (no trigger needed)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, false, msgs)).toBe(true);
  });
});
