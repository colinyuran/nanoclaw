// ============================================================================
// env.ts — .env 文件解析器
// ============================================================================
// 本文件提供了一个安全的 .env 文件读取函数。
//
// 关键安全设计：
//   - 不使用 dotenv 库，不会自动将所有变量注入 process.env
//   - 调用者必须显式指定要读取的 key 列表
//   - 返回的值由调用者自行决定如何使用
//   - 这样敏感信息（API Key 等）不会泄露到 process.env 中，
//     也就不会被子进程继承（容器进程）
//
// 使用场景：
//   - config.ts 用它读取 ASSISTANT_NAME 等非敏感配置
//   - credential-proxy.ts 用它读取 ANTHROPIC_API_KEY 等敏感凭证
// ============================================================================

// Node.js 标准库——文件系统操作和路径处理
import fs from 'fs';
import path from 'path';

// 本项目的日志模块
import { logger } from './logger.js';

/**
 * readEnvFile — 从项目根目录的 .env 文件中读取指定 key 的值
 *
 * @param keys - 要读取的环境变量名称列表
 * @returns 一个 key-value 记录，只包含 .env 中存在且值非空的条目
 *
 * 解析规则：
 *   - 忽略空行和 # 开头的注释行
 *   - 支持 KEY=VALUE 格式（等号两侧可有空格）
 *   - 支持单引号和双引号包裹的值（会自动去除引号）
 *   - 只返回调用者请求的 key，其余 key 被忽略
 *   - 如果 .env 文件不存在，静默返回空对象（不报错）
 */
export function readEnvFile(keys: string[]): Record<string, string> {
  // 定位 .env 文件——位于项目根目录（process.cwd()）
  const envFile = path.join(process.cwd(), '.env');

  // 尝试同步读取 .env 文件内容
  let content: string;
  try {
    content = fs.readFileSync(envFile, 'utf-8');
  } catch (err) {
    // 文件不存在或无法读取——这是正常情况，使用 debug 级别记录
    logger.debug({ err }, '.env file not found, using defaults');
    return {};
  }

  // 结果对象——只存储请求的 key 对应的值
  const result: Record<string, string> = {};

  // 将请求的 key 列表转为 Set，提高查找效率
  const wanted = new Set(keys);

  // 逐行解析 .env 文件
  for (const line of content.split('\n')) {
    const trimmed = line.trim();

    // 跳过空行和注释行
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 查找等号分隔符
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue; // 无等号的行，跳过

    // 提取 key（等号左侧，去除首尾空格）
    const key = trimmed.slice(0, eqIdx).trim();

    // 如果不是调用者请求的 key，跳过（安全过滤）
    if (!wanted.has(key)) continue;

    // 提取 value（等号右侧，去除首尾空格）
    let value = trimmed.slice(eqIdx + 1).trim();

    // 如果值被引号包裹（单引号或双引号），去除引号
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    // 只存储非空值
    if (value) result[key] = value;
  }

  return result;
}
