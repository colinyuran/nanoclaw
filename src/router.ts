// ============================================================================
// Router — 消息格式化与出站路由
// ============================================================================
// 负责两个方向的消息转换：
//
// 入站（用户消息 → Agent）：
//   formatMessages() 将 NewMessage[] 转为 XML 格式字符串，作为 Agent 的输入上下文。
//   XML 格式设计理由：
//     - 结构化但人类可读
//     - 与 Claude 的 XML 标签能力天然契合
//     - 包含发送者、时间、内容等元数据
//
// 出站（Agent 回复 → 用户）：
//   formatOutbound() 清理 Agent 的原始输出（移除 <internal> 标签等）
//   routeOutbound()  将消息路由到正确的通道发送
//
// 通道路由机制：
//   每个 Channel 实现 ownsJid(jid) 方法来声明哪些 JID 属于自己。
//   routeOutbound 遍历所有通道，找到能处理该 JID 且已连接的通道发送消息。
// ============================================================================

// Channel: 通道接口（ownsJid, sendMessage, isConnected 等方法）
// NewMessage: 消息类型定义
import { Channel, NewMessage } from './types.js';
// formatLocalTime: 将 ISO 时间戳转为用户所在时区的本地时间字符串
import { formatLocalTime } from './timezone.js';

// ============================================================================
// escapeXml — XML 特殊字符转义
// ============================================================================
// 防止消息内容中的 <, >, &, " 破坏 XML 结构。
// 所有用户输入在嵌入 XML 前都必须经过此函数处理。
// ============================================================================
export function escapeXml(s: string): string {
  if (!s) return '';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================================================
// formatMessages — 将消息数组格式化为 XML 字符串
// ============================================================================
// 输入: NewMessage[] + 时区
// 输出: 如下格式的 XML 字符串:
//   <context timezone="Asia/Shanghai" />
//   <messages>
//   <message sender="Alice" time="14:30">Hello!</message>
//   <message sender="Bob" time="14:31">Hi there!</message>
//   </messages>
//
// 这个 XML 字符串会作为 Agent 的输入提示（prompt）的一部分，
// 让 Agent 了解群组中最近的对话内容和上下文。
// ============================================================================
export function formatMessages(
  messages: NewMessage[],
  timezone: string,
): string {
  // 将每条消息转为 <message> 标签，包含发送者名和本地时间
  const lines = messages.map((m) => {
    const displayTime = formatLocalTime(m.timestamp, timezone);
    return `<message sender="${escapeXml(m.sender_name)}" time="${escapeXml(displayTime)}">${escapeXml(m.content)}</message>`;
  });

  // 添加上下文头（告诉 Agent 当前时区，帮助它理解时间信息）
  const header = `<context timezone="${escapeXml(timezone)}" />\n`;

  return `${header}<messages>\n${lines.join('\n')}\n</messages>`;
}

// ============================================================================
// stripInternalTags — 移除 Agent 回复中的 <internal>...</internal> 标签
// ============================================================================
// Agent 可以使用 <internal> 标签写入内部思考/笔记，
// 这些内容不应该发送给用户。此函数在发送前将其清除。
// ============================================================================
export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}

// ============================================================================
// formatOutbound — 格式化出站消息
// ============================================================================
// 对 Agent 的原始回复进行清理：
//   1. 移除 <internal> 标签
//   2. 如果清理后为空，返回空字符串（不发送空消息）
// ============================================================================
export function formatOutbound(rawText: string): string {
  const text = stripInternalTags(rawText);
  if (!text) return '';
  return text;
}

// ============================================================================
// routeOutbound — 将消息路由到正确的通道并发送
// ============================================================================
// 遍历所有已注册的通道，找到满足以下条件的通道：
//   1. ownsJid(jid) = true — 该通道声称拥有这个 JID
//   2. isConnected() = true — 该通道当前已连接
// 如果找不到合适的通道，抛出错误（不应该发生，表示配置有误）。
// ============================================================================
export function routeOutbound(
  channels: Channel[],
  jid: string,
  text: string,
): Promise<void> {
  const channel = channels.find((c) => c.ownsJid(jid) && c.isConnected());
  if (!channel) throw new Error(`No channel for JID: ${jid}`);
  return channel.sendMessage(jid, text);
}

// ============================================================================
// findChannel — 查找 JID 所属的通道（不要求已连接）
// ============================================================================
// 与 routeOutbound 不同，此函数不检查 isConnected()。
// 用于在不需要发送消息的场景下确定 JID 的通道归属。
// ============================================================================
export function findChannel(
  channels: Channel[],
  jid: string,
): Channel | undefined {
  return channels.find((c) => c.ownsJid(jid));
}
