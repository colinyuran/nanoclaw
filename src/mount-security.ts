// ============================================================================
// mount-security.ts — 容器挂载安全验证模块
// ============================================================================
// 本文件实现了 NanoClaw 的容器挂载安全策略。
// 当群组配置了额外挂载（additionalMounts）时，本模块会逐一验证每个挂载请求，
// 确保只有白名单内的目录才能被挂载到容器中。
//
// 安全架构：
//   - 安全允许列表存储在 ~/.config/nanoclaw/mount-allowlist.json
//   - 该文件位于项目根目录之外，且不会被挂载到任何容器
//   - 因此容器内的 Agent 无法读取或篡改安全策略
//   - 如果允许列表不存在，所有额外挂载都会被拒绝（默认安全）
//
// 验证流程（每个挂载请求）：
//   1. 检查允许列表是否存在
//   2. 验证容器内路径合法性（无路径遍历）
//   3. 展开和解析宿主机路径（处理 ~ 和符号链接）
//   4. 检查是否匹配禁止模式（如 .ssh, .env 等敏感目录）
//   5. 检查是否在允许的根目录下
//   6. 根据权限策略决定是否允许读写
//
// 使用者：container-runner.ts 中的 buildVolumeMounts() 函数
// ============================================================================

// Node.js 标准库
import fs from 'fs';
import os from 'os';
import path from 'path';

// pino 日志库——这里单独创建实例（未复用 logger.ts 的全局实例）
import pino from 'pino';

// 从配置模块导入允许列表文件路径
import { MOUNT_ALLOWLIST_PATH } from './config.js';

// 从类型定义导入相关接口
import { AdditionalMount, AllowedRoot, MountAllowlist } from './types.js';

// 本模块的日志实例
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: { target: 'pino-pretty', options: { colorize: true } },
});

// ============================================================================
// 第一部分：缓存和默认值
// ============================================================================

// 允许列表的内存缓存——整个进程生命周期内只加载一次
// 只有重启进程才会重新加载（避免频繁的文件 IO）
let cachedAllowlist: MountAllowlist | null = null;

// 记录加载失败的原因——避免重复尝试加载和刷屏日志
let allowlistLoadError: string | null = null;

/**
 * 默认禁止挂载的路径模式列表
 * 这些是常见的敏感目录/文件，即使用户在允许列表中没有配置，也会自动阻止。
 * 用户配置的 blockedPatterns 会与这些默认值合并（并集）。
 */
const DEFAULT_BLOCKED_PATTERNS = [
  '.ssh', // SSH 密钥和配置
  '.gnupg', // GPG 密钥
  '.gpg', // GPG 文件
  '.aws', // AWS 凭证
  '.azure', // Azure 凭证
  '.gcloud', // Google Cloud 凭证
  '.kube', // Kubernetes 配置
  '.docker', // Docker 配置（包含 registry 凭证）
  'credentials', // 通用凭证文件
  '.env', // 环境变量文件（含密钥）
  '.netrc', // 网络凭证
  '.npmrc', // npm token
  '.pypirc', // PyPI 上传凭证
  'id_rsa', // RSA 私钥
  'id_ed25519', // Ed25519 私钥
  'private_key', // 通用私钥
  '.secret', // 通用秘密文件
];

// ============================================================================
// 第二部分：允许列表加载
// ============================================================================

/**
 * loadMountAllowlist — 从外部配置位置加载挂载允许列表
 *
 * @returns 允许列表对象，如果文件不存在或格式无效则返回 null
 *
 * 特点：
 *   - 结果在进程生命周期内缓存（只读一次文件）
 *   - 加载失败时只记录一次警告（不重复刷屏）
 *   - 用户配置的 blockedPatterns 会与 DEFAULT_BLOCKED_PATTERNS 合并
 *   - 严格验证 JSON 结构（allowedRoots 必须是数组等）
 */
export function loadMountAllowlist(): MountAllowlist | null {
  // 已经加载成功过——直接返回缓存
  if (cachedAllowlist !== null) {
    return cachedAllowlist;
  }

  // 之前加载失败过——不再重试，直接返回 null
  if (allowlistLoadError !== null) {
    return null;
  }

  try {
    // 检查文件是否存在
    if (!fs.existsSync(MOUNT_ALLOWLIST_PATH)) {
      allowlistLoadError = `Mount allowlist not found at ${MOUNT_ALLOWLIST_PATH}`;
      logger.warn(
        { path: MOUNT_ALLOWLIST_PATH },
        'Mount allowlist not found - additional mounts will be BLOCKED. ' +
          'Create the file to enable additional mounts.',
      );
      return null;
    }

    // 读取并解析 JSON 文件
    const content = fs.readFileSync(MOUNT_ALLOWLIST_PATH, 'utf-8');
    const allowlist = JSON.parse(content) as MountAllowlist;

    // 验证 JSON 结构——必须包含正确类型的字段
    if (!Array.isArray(allowlist.allowedRoots)) {
      throw new Error('allowedRoots must be an array');
    }

    if (!Array.isArray(allowlist.blockedPatterns)) {
      throw new Error('blockedPatterns must be an array');
    }

    if (typeof allowlist.nonMainReadOnly !== 'boolean') {
      throw new Error('nonMainReadOnly must be a boolean');
    }

    // 合并默认禁止模式和用户自定义模式（使用 Set 去重）
    const mergedBlockedPatterns = [
      ...new Set([...DEFAULT_BLOCKED_PATTERNS, ...allowlist.blockedPatterns]),
    ];
    allowlist.blockedPatterns = mergedBlockedPatterns;

    // 缓存加载结果
    cachedAllowlist = allowlist;
    logger.info(
      {
        path: MOUNT_ALLOWLIST_PATH,
        allowedRoots: allowlist.allowedRoots.length,
        blockedPatterns: allowlist.blockedPatterns.length,
      },
      'Mount allowlist loaded successfully',
    );

    return cachedAllowlist;
  } catch (err) {
    // 加载失败——记录错误并缓存失败状态
    allowlistLoadError = err instanceof Error ? err.message : String(err);
    logger.error(
      {
        path: MOUNT_ALLOWLIST_PATH,
        error: allowlistLoadError,
      },
      'Failed to load mount allowlist - additional mounts will be BLOCKED',
    );
    return null;
  }
}

// ============================================================================
// 第三部分：路径处理工具函数
// ============================================================================

/**
 * expandPath — 展开路径中的 ~ 为用户 home 目录，并解析为绝对路径
 *
 * @param p - 原始路径（可能包含 ~）
 * @returns 展开后的绝对路径
 *
 * 示例：
 *   "~/projects" → "/home/user/projects"
 *   "~" → "/home/user"
 *   "relative/path" → "/current/working/dir/relative/path"
 */
function expandPath(p: string): string {
  const homeDir = process.env.HOME || os.homedir();
  if (p.startsWith('~/')) {
    return path.join(homeDir, p.slice(2));
  }
  if (p === '~') {
    return homeDir;
  }
  return path.resolve(p);
}

/**
 * getRealPath — 获取路径的真实路径（解析符号链接）
 *
 * @param p - 输入路径
 * @returns 解析符号链接后的真实路径，如果路径不存在则返回 null
 *
 * 安全用途：解析符号链接可以防止通过 symlink 绕过路径限制。
 * 例如：/allowed/dir/symlink → /forbidden/dir/ 这种情况可以被检测到。
 */
function getRealPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// ============================================================================
// 第四部分：安全检查函数
// ============================================================================

/**
 * matchesBlockedPattern — 检查路径是否匹配任何禁止模式
 *
 * @param realPath - 要检查的真实路径
 * @param blockedPatterns - 禁止模式列表
 * @returns 匹配到的模式字符串，如果没有匹配则返回 null
 *
 * 匹配策略：
 *   1. 将路径拆分为各级目录名，逐个检查是否匹配
 *   2. 同时检查完整路径字符串是否包含禁止模式
 *   这种双重检查确保了即使模式出现在路径的任何位置都能被捕获。
 */
function matchesBlockedPattern(
  realPath: string,
  blockedPatterns: string[],
): string | null {
  // 将完整路径拆分为各级目录名
  const pathParts = realPath.split(path.sep);

  for (const pattern of blockedPatterns) {
    // 检查每个路径组件是否与模式完全匹配或包含模式
    for (const part of pathParts) {
      if (part === pattern || part.includes(pattern)) {
        return pattern;
      }
    }

    // 也检查完整路径是否包含模式（处理模式跨目录级别的情况）
    if (realPath.includes(pattern)) {
      return pattern;
    }
  }

  return null;
}

/**
 * findAllowedRoot — 查找路径是否在某个允许的根目录下
 *
 * @param realPath - 要检查的真实路径
 * @param allowedRoots - 允许的根目录列表
 * @returns 匹配的 AllowedRoot 对象，如果没有匹配则返回 null
 *
 * 逻辑：
 *   - 遍历所有允许的根目录
 *   - 展开和解析每个根目录路径
 *   - 使用 path.relative() 计算相对路径
 *   - 如果相对路径不以 ".." 开头且不是绝对路径，说明在根目录内
 */
function findAllowedRoot(
  realPath: string,
  allowedRoots: AllowedRoot[],
): AllowedRoot | null {
  for (const root of allowedRoots) {
    const expandedRoot = expandPath(root.path);
    const realRoot = getRealPath(expandedRoot);

    if (realRoot === null) {
      // 允许的根目录不存在，跳过（可能是尚未创建的目录）
      continue;
    }

    // 计算 realPath 相对于 realRoot 的路径
    const relative = path.relative(realRoot, realPath);
    // 如果不以 ".." 开头且不是绝对路径，说明 realPath 在 realRoot 内部
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      return root;
    }
  }

  return null;
}

/**
 * isValidContainerPath — 验证容器内挂载路径是否合法
 * 防止通过 containerPath 参数进行路径遍历攻击。
 *
 * @param containerPath - 容器内的相对路径（将被加上 /workspace/extra/ 前缀）
 * @returns true 如果路径合法
 *
 * 规则：
 *   - 不能包含 ".."（防止路径遍历）
 *   - 不能以 "/" 开头（必须是相对路径）
 *   - 不能为空
 */
function isValidContainerPath(containerPath: string): boolean {
  if (containerPath.includes('..')) {
    return false;
  }

  if (containerPath.startsWith('/')) {
    return false;
  }

  if (!containerPath || containerPath.trim() === '') {
    return false;
  }

  return true;
}

// ============================================================================
// 第五部分：挂载验证结果类型
// ============================================================================

/**
 * MountValidationResult — 单个挂载验证的结果
 *   - allowed: 是否允许此挂载
 *   - reason: 允许/拒绝的原因说明
 *   - realHostPath: 解析后的宿主机真实路径（仅当 allowed=true）
 *   - resolvedContainerPath: 解析后的容器内路径（仅当 allowed=true）
 *   - effectiveReadonly: 最终生效的只读状态（可能被安全策略强制为只读）
 */
export interface MountValidationResult {
  allowed: boolean;
  reason: string;
  realHostPath?: string;
  resolvedContainerPath?: string;
  effectiveReadonly?: boolean;
}

// ============================================================================
// 第六部分：核心验证函数
// ============================================================================

/**
 * validateMount — 验证单个额外挂载是否被允许
 * 这是本模块的核心函数，执行完整的安全验证流程。
 *
 * @param mount - 要验证的挂载配置
 * @param isMain - 是否为主控群组（主群组权限更高）
 * @returns 验证结果对象
 *
 * 验证流程：
 *   1. 检查允许列表是否已加载（未加载则全部拒绝）
 *   2. 验证容器内路径合法性
 *   3. 展开和解析宿主机路径（处理 ~ 和 symlink）
 *   4. 检查是否匹配禁止模式
 *   5. 检查是否在允许的根目录下
 *   6. 根据权限策略决定读写权限：
 *      - 默认只读
 *      - 如果请求读写：检查群组权限（非主群组可能被强制只读）
 *      - 如果请求读写：检查根目录是否允许读写
 */
export function validateMount(
  mount: AdditionalMount,
  isMain: boolean,
): MountValidationResult {
  // 步骤 1：检查允许列表
  const allowlist = loadMountAllowlist();

  if (allowlist === null) {
    // 无允许列表——安全默认：拒绝所有额外挂载
    return {
      allowed: false,
      reason: `No mount allowlist configured at ${MOUNT_ALLOWLIST_PATH}`,
    };
  }

  // 步骤 2：解析容器内路径（如果未指定，使用 hostPath 的 basename）
  const containerPath = mount.containerPath || path.basename(mount.hostPath);

  // 验证容器路径是否合法（廉价检查，优先执行）
  if (!isValidContainerPath(containerPath)) {
    return {
      allowed: false,
      reason: `Invalid container path: "${containerPath}" - must be relative, non-empty, and not contain ".."`,
    };
  }

  // 步骤 3：展开和解析宿主机路径
  const expandedPath = expandPath(mount.hostPath);
  const realPath = getRealPath(expandedPath);

  if (realPath === null) {
    // 宿主机路径不存在
    return {
      allowed: false,
      reason: `Host path does not exist: "${mount.hostPath}" (expanded: "${expandedPath}")`,
    };
  }

  // 步骤 4：检查禁止模式
  const blockedMatch = matchesBlockedPattern(
    realPath,
    allowlist.blockedPatterns,
  );
  if (blockedMatch !== null) {
    return {
      allowed: false,
      reason: `Path matches blocked pattern "${blockedMatch}": "${realPath}"`,
    };
  }

  // 步骤 5：检查是否在允许的根目录下
  const allowedRoot = findAllowedRoot(realPath, allowlist.allowedRoots);
  if (allowedRoot === null) {
    return {
      allowed: false,
      reason: `Path "${realPath}" is not under any allowed root. Allowed roots: ${allowlist.allowedRoots
        .map((r) => expandPath(r.path))
        .join(', ')}`,
    };
  }

  // 步骤 6：确定最终的读写权限
  const requestedReadWrite = mount.readonly === false; // 用户是否请求了读写权限
  let effectiveReadonly = true; // 默认只读（安全默认值）

  if (requestedReadWrite) {
    if (!isMain && allowlist.nonMainReadOnly) {
      // 非主群组被强制只读（安全策略）
      effectiveReadonly = true;
      logger.info(
        {
          mount: mount.hostPath,
        },
        'Mount forced to read-only for non-main group',
      );
    } else if (!allowedRoot.allowReadWrite) {
      // 该根目录不允许读写
      effectiveReadonly = true;
      logger.info(
        {
          mount: mount.hostPath,
          root: allowedRoot.path,
        },
        'Mount forced to read-only - root does not allow read-write',
      );
    } else {
      // 满足所有条件——允许读写
      effectiveReadonly = false;
    }
  }

  // 验证通过——返回成功结果
  return {
    allowed: true,
    reason: `Allowed under root "${allowedRoot.path}"${allowedRoot.description ? ` (${allowedRoot.description})` : ''}`,
    realHostPath: realPath,
    resolvedContainerPath: containerPath,
    effectiveReadonly,
  };
}

// ============================================================================
// 第七部分：批量验证函数
// ============================================================================

/**
 * validateAdditionalMounts — 批量验证群组的所有额外挂载
 *
 * @param mounts - 要验证的挂载配置数组
 * @param groupName - 群组名称（用于日志记录）
 * @param isMain - 是否为主控群组
 * @returns 验证通过的挂载数组（已解析为最终路径和权限）
 *
 * 逻辑：
 *   - 逐一调用 validateMount() 验证每个挂载
 *   - 通过的挂载加入结果数组，路径已解析为最终形式
 *   - 被拒绝的挂载记录 warn 日志但不中断处理
 *   - 返回的 containerPath 已加上 /workspace/extra/ 前缀
 */
export function validateAdditionalMounts(
  mounts: AdditionalMount[],
  groupName: string,
  isMain: boolean,
): Array<{
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}> {
  const validatedMounts: Array<{
    hostPath: string;
    containerPath: string;
    readonly: boolean;
  }> = [];

  for (const mount of mounts) {
    const result = validateMount(mount, isMain);

    if (result.allowed) {
      // 验证通过——添加到结果列表
      validatedMounts.push({
        hostPath: result.realHostPath!,
        containerPath: `/workspace/extra/${result.resolvedContainerPath}`,
        readonly: result.effectiveReadonly!,
      });

      logger.debug(
        {
          group: groupName,
          hostPath: result.realHostPath,
          containerPath: result.resolvedContainerPath,
          readonly: result.effectiveReadonly,
          reason: result.reason,
        },
        'Mount validated successfully',
      );
    } else {
      // 验证失败——记录警告，但继续处理其他挂载
      logger.warn(
        {
          group: groupName,
          requestedPath: mount.hostPath,
          containerPath: mount.containerPath,
          reason: result.reason,
        },
        'Additional mount REJECTED',
      );
    }
  }

  return validatedMounts;
}

// ============================================================================
// 第八部分：模板生成工具
// ============================================================================

/**
 * generateAllowlistTemplate — 生成允许列表模板文件内容
 * 为用户提供一个示例配置，方便快速上手。
 *
 * @returns JSON 格式的模板字符串（格式化缩进）
 *
 * 模板包含：
 *   - 3 个示例允许根目录（projects 读写、repos 读写、Documents 只读）
 *   - 3 个额外的禁止模式（password、secret、token）
 *   - nonMainReadOnly 设为 true（非主群组强制只读）
 */
export function generateAllowlistTemplate(): string {
  const template: MountAllowlist = {
    allowedRoots: [
      {
        path: '~/projects',
        allowReadWrite: true,
        description: 'Development projects',
      },
      {
        path: '~/repos',
        allowReadWrite: true,
        description: 'Git repositories',
      },
      {
        path: '~/Documents/work',
        allowReadWrite: false,
        description: 'Work documents (read-only)',
      },
    ],
    blockedPatterns: [
      // 默认模式之外的额外禁止模式
      'password',
      'secret',
      'token',
    ],
    nonMainReadOnly: true,
  };

  return JSON.stringify(template, null, 2);
}
