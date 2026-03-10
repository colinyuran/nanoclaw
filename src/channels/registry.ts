// ============================================================================
// Channel Registry — 通道工厂注册表
// ============================================================================
// NanoClaw 的通道（Channel）系统采用"自注册"模式：
//   1. 每个通道模块（WhatsApp、Telegram、Slack、Discord 等）在启动时
//      调用 registerChannel() 将自己的工厂函数注册到全局注册表
//   2. index.ts 在 main() 中遍历注册表，调用工厂函数创建通道实例
//   3. 工厂函数返回 Channel | null（null 表示缺少配置/不启用）
//
// 这种设计的好处：
//   - 新增通道只需添加一个模块文件，无需修改核心代码
//   - 通道的启用/禁用由各自的工厂函数根据环境变量决定
//   - 避免了 index.ts 对具体通道实现的硬编码依赖
//
// 文件扫描入口在 src/channels/index.ts，它会自动 import 该目录下
// 所有通道模块，触发各模块的自注册。
// ============================================================================

import {
  Channel, // 通道接口（connect, sendMessage, ownsJid 等）
  OnInboundMessage, // 入站消息回调类型
  OnChatMetadata, // 聊天元数据回调类型
  RegisteredGroup, // 已注册群组信息类型
} from '../types.js';

// ============================================================================
// ChannelOpts — 通道工厂函数的初始化参数
// ============================================================================
// 工厂函数创建通道实例时需要的依赖：
//   onMessage:         新消息到达时的回调（存储消息并触发处理）
//   onChatMetadata:    聊天元数据变化时的回调（更新 chats 表）
//   registeredGroups:  获取当前已注册群组的函数（用于判断哪些消息需要存储）
// ============================================================================
export interface ChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

// ChannelFactory — 通道工厂函数类型
// 接收 ChannelOpts，返回 Channel 实例或 null（表示该通道不可用）
export type ChannelFactory = (opts: ChannelOpts) => Channel | null;

// 全局通道工厂注册表（name → factory 映射）
const registry = new Map<string, ChannelFactory>();

// ============================================================================
// registerChannel — 注册通道工厂到全局注册表
// ============================================================================
// 由各通道模块在 import 时调用（模块级副作用）。
// 例如 WhatsApp 通道模块的底部会有：
//   registerChannel('whatsapp', createWhatsAppChannel);
// ============================================================================
export function registerChannel(name: string, factory: ChannelFactory): void {
  registry.set(name, factory);
}

// 按名称获取通道工厂函数
export function getChannelFactory(name: string): ChannelFactory | undefined {
  return registry.get(name);
}

// 获取所有已注册的通道名称列表
export function getRegisteredChannelNames(): string[] {
  return [...registry.keys()];
}
