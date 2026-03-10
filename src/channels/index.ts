// ============================================================================
// channels/index.ts — 频道自动注册入口文件（Barrel File）
// ============================================================================
// 本文件是频道模块的统一入口。
// 当 import './channels/index.js' 时，此文件中列出的所有频道模块会被自动导入。
// 每个频道模块在被导入时会执行其顶层的 registerChannel() 调用，
// 将自身注册到 channels/registry.ts 的频道工厂注册表中。
//
// 工作机制：
//   1. index.ts（主入口）导入本文件
//   2. 本文件导入各个频道模块（如 WhatsApp、Telegram 等）
//   3. 各频道模块在模块加载时调用 registerChannel() 注册工厂函数
//   4. index.ts 启动时从 registry 获取已注册的频道，逐个调用 connect()
//
// 当前状态：
//   所有频道都被注释掉了——这些频道是通过 skill 系统（/add-whatsapp、
//   /add-telegram 等）按需安装的，安装时会取消注释对应的 import 行。
//   基础版的 NanoClaw 不包含任何预启用的频道。
// ============================================================================

// discord — Discord 机器人频道
// 通过 /add-discord skill 安装后取消注释

// gmail — Gmail 邮件频道
// 通过 /add-gmail skill 安装后取消注释

// slack — Slack 频道（使用 Socket Mode，无需公网 URL）
// 通过 /add-slack skill 安装后取消注释

// telegram — Telegram Bot 频道
// 通过 /add-telegram skill 安装后取消注释

// whatsapp — WhatsApp 频道（使用 Baileys 库连接 WhatsApp Web）
// 通过 /add-whatsapp skill 安装后取消注释
