// ============================================================================
// logger.ts — 全局日志模块
// ============================================================================
// 本文件创建并导出全局的 pino 日志实例，并注册全局异常处理器。
// 整个项目的所有模块都通过 import { logger } from './logger.js' 使用同一个日志实例。
//
// 使用 pino 日志库的优势：
//   - 结构化日志（JSON 格式），支持 key-value 上下文
//   - 高性能（比 console.log 快 5x+）
//   - pino-pretty 开发时美化输出（带颜色和时间戳）
//
// 日志级别通过环境变量 LOG_LEVEL 控制（默认 "info"）：
//   trace → debug → info → warn → error → fatal
// ============================================================================

// pino 日志库
import pino from 'pino';

// 创建全局日志实例
// - level: 日志级别（从环境变量读取，默认 "info"）
// - transport: 使用 pino-pretty 美化输出（带颜色、时间戳、缩进）
export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: { target: 'pino-pretty', options: { colorize: true } },
});

// ============================================================================
// 全局异常处理器
// ============================================================================
// 捕获未处理的异常和 Promise 拒绝，通过 pino 记录日志。
// 这样所有错误输出都带有统一的时间戳格式，便于排查问题。

// 未捕获的同步异常——记录 fatal 级别日志后立即退出进程
// 这种异常通常意味着程序状态已经不可靠，必须退出
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  process.exit(1);
});

// 未处理的 Promise 拒绝——记录 error 级别日志但不退出进程
// 这种情况比同步异常稍温和，可能是某个异步操作失败但不影响整体运行
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled rejection');
});
