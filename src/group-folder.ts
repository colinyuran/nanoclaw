// ============================================================================
// group-folder.ts — 群组文件夹路径解析与安全验证
// ============================================================================
// 本文件提供群组文件夹名的合法性验证和安全路径解析功能。
// 这是系统安全的关键模块之一——防止路径遍历攻击（path traversal）。
//
// 安全设计：
//   - 群组文件夹名必须匹配严格的正则模式（字母数字开头，最长 64 字符）
//   - 禁止包含路径分隔符 (/ 和 \) 和上级目录引用 (..)
//   - 解析后的路径必须确保在基准目录内（不能逃逸到上级目录）
//   - 预留 "global" 作为保留文件夹名，防止冲突
//
// 使用场景：
//   - container-runner.ts 在构建容器挂载路径时调用
//   - ipc.ts 在解析 IPC 文件路径时调用
//   - index.ts 在注册新群组时调用
// ============================================================================

// Node.js 标准库——路径处理
import path from 'path';

// 从配置模块导入关键目录路径
import { DATA_DIR, GROUPS_DIR } from './config.js';

// ============================================================================
// 第一部分：验证常量
// ============================================================================

// 群组文件夹名的合法模式：
// - 必须以字母或数字开头
// - 只允许字母、数字、下划线、连字符
// - 长度 1-64 个字符
const GROUP_FOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// 保留文件夹名——这些名称不能用作群组文件夹
// "global" 用于全局共享数据，避免被群组占用
const RESERVED_FOLDERS = new Set(['global']);

// ============================================================================
// 第二部分：验证函数
// ============================================================================

/**
 * isValidGroupFolder — 检查群组文件夹名是否合法
 *
 * @param folder - 要验证的文件夹名
 * @returns true 如果文件夹名合法，false 否则
 *
 * 验证规则（任一不满足即返回 false）：
 *   1. 不能为空
 *   2. 不能有前后空格（防止空格绕过）
 *   3. 必须匹配正则模式（字母数字开头，1-64 字符）
 *   4. 不能包含路径分隔符（防止路径注入）
 *   5. 不能包含 ".."（防止路径遍历）
 *   6. 不能是保留名称
 */
export function isValidGroupFolder(folder: string): boolean {
  if (!folder) return false;
  if (folder !== folder.trim()) return false;
  if (!GROUP_FOLDER_PATTERN.test(folder)) return false;
  if (folder.includes('/') || folder.includes('\\')) return false;
  if (folder.includes('..')) return false;
  if (RESERVED_FOLDERS.has(folder.toLowerCase())) return false;
  return true;
}

/**
 * assertValidGroupFolder — 断言群组文件夹名合法，否则抛出异常
 * 用于需要立即中断执行的场景。
 */
export function assertValidGroupFolder(folder: string): void {
  if (!isValidGroupFolder(folder)) {
    throw new Error(`Invalid group folder "${folder}"`);
  }
}

// ============================================================================
// 第三部分：安全路径解析
// ============================================================================

/**
 * ensureWithinBase — 确保解析后的路径在基准目录内
 * 这是防止路径遍历攻击的最后一道防线。
 * 即使文件夹名通过了正则验证，解析后的完整路径仍需检查：
 *   - 相对路径不能以 ".." 开头（逃逸到上级）
 *   - 相对路径不能是绝对路径（跳转到完全无关的目录）
 *
 * @param baseDir - 基准目录（如 GROUPS_DIR）
 * @param resolvedPath - 解析后的完整路径
 * @throws 如果路径逃逸出基准目录
 */
function ensureWithinBase(baseDir: string, resolvedPath: string): void {
  const rel = path.relative(baseDir, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes base directory: ${resolvedPath}`);
  }
}

/**
 * resolveGroupFolderPath — 安全地将群组文件夹名解析为完整路径
 *
 * @param folder - 群组文件夹名（如 "my-group"）
 * @returns 完整路径（如 "/path/to/nanoclaw/groups/my-group"）
 * @throws 如果文件夹名不合法或路径逃逸
 *
 * 流程：验证文件夹名 → 解析到 GROUPS_DIR 下 → 确保不逃逸
 */
export function resolveGroupFolderPath(folder: string): string {
  assertValidGroupFolder(folder);
  const groupPath = path.resolve(GROUPS_DIR, folder);
  ensureWithinBase(GROUPS_DIR, groupPath);
  return groupPath;
}

/**
 * resolveGroupIpcPath — 安全地将群组文件夹名解析为 IPC 目录路径
 *
 * @param folder - 群组文件夹名（如 "my-group"）
 * @returns IPC 目录路径（如 "/path/to/nanoclaw/data/ipc/my-group"）
 * @throws 如果文件夹名不合法或路径逃逸
 *
 * IPC 目录用于容器与宿主进程之间的文件系统通信。
 * 容器将任务文件写入此目录，ipc.ts 的轮询循环读取并处理。
 */
export function resolveGroupIpcPath(folder: string): string {
  assertValidGroupFolder(folder);
  const ipcBaseDir = path.resolve(DATA_DIR, 'ipc');
  const ipcPath = path.resolve(ipcBaseDir, folder);
  ensureWithinBase(ipcBaseDir, ipcPath);
  return ipcPath;
}
