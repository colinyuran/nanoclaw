// ============================================================================
// Container Runtime — 容器运行时抽象层
// ============================================================================
// 将所有与特定容器运行时（Docker / Apple Container）相关的逻辑封装在此文件中。
// 更换运行时只需修改此文件，其余代码通过此模块的导出函数与容器交互。
//
// 主要职责：
//   1. 定义容器运行时的二进制名称和网络配置
//   2. 检测宿主机平台并选择合适的配置参数
//   3. 提供容器生命周期管理工具函数
//   4. 启动时验证容器运行时可用性
//   5. 清理上次运行残留的孤儿容器
//
// 平台适配说明：
//   - macOS: Docker Desktop 运行在 VM 中，host.docker.internal 自动解析到宿主
//   - Linux: Docker 直接运行，需要 --add-host 显式添加 host.docker.internal
//   - WSL:   使用 Docker Desktop（与 macOS 相同的 VM 路由）
//
// 凭证代理绑定地址的选择：
//   - macOS/WSL: 127.0.0.1 — VM 会将 host.docker.internal 路由到 loopback
//   - Linux:     docker0 网桥 IP — 只有容器网络可以访问，增加安全性
// ============================================================================

// execSync: 同步执行 shell 命令（检查运行时状态、清理孤儿容器）
import { execSync } from 'child_process';
// fs: 检测 WSL 环境（/proc/sys/fs/binfmt_misc/WSLInterop）
import fs from 'fs';
// os: 检测平台类型和网络接口
import os from 'os';

import { logger } from './logger.js';

// ============================================================================
// 运行时常量
// ============================================================================

// 容器运行时的 CLI 命令名（docker / container 等）
export const CONTAINER_RUNTIME_BIN = 'docker';

// 容器内部用于访问宿主机的主机名
// Docker 的约定名称，在所有支持的平台上统一使用
export const CONTAINER_HOST_GATEWAY = 'host.docker.internal';

// ============================================================================
// PROXY_BIND_HOST — 凭证代理的绑定地址
// ============================================================================
// 凭证代理需要让容器能够访问到，但不应暴露给外部网络。
// 地址选择策略因平台而异（详见 detectProxyBindHost）。
// 可通过 CREDENTIAL_PROXY_HOST 环境变量覆盖。
// ============================================================================
export const PROXY_BIND_HOST =
  process.env.CREDENTIAL_PROXY_HOST || detectProxyBindHost();

// ============================================================================
// detectProxyBindHost — 自动检测凭证代理的最佳绑定地址
// ============================================================================
// 策略：
//   macOS:        127.0.0.1 — Docker Desktop VM 将 host.docker.internal
//                 路由到宿主的 loopback
//   WSL:          127.0.0.1 — 使用 Docker Desktop，与 macOS 相同的路由机制
//                 （通过 /proc 文件检测 WSL，因为 WSL_DISTRO_NAME 在 systemd 下不可用）
//   Linux(裸机):  docker0 网桥的 IPv4 地址 — 只有容器网络可达，比 0.0.0.0 更安全
//                 找不到 docker0 时退回 0.0.0.0
// ============================================================================
function detectProxyBindHost(): string {
  // macOS: Docker Desktop VM 直接将 host.docker.internal 映射到 127.0.0.1
  if (os.platform() === 'darwin') return '127.0.0.1';

  // WSL: 使用 Docker Desktop（与 macOS 相同的路由机制）
  // 通过 /proc 文件系统检测 WSL（而非环境变量，因为 systemd 下不一定有 WSL_DISTRO_NAME）
  if (fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop')) return '127.0.0.1';

  // 裸机 Linux: 绑定到 docker0 网桥 IP（比 0.0.0.0 安全，只有容器网络可访问）
  const ifaces = os.networkInterfaces();
  const docker0 = ifaces['docker0'];
  if (docker0) {
    const ipv4 = docker0.find((a) => a.family === 'IPv4');
    if (ipv4) return ipv4.address;
  }
  // 找不到 docker0 网桥，退回到所有接口
  return '0.0.0.0';
}

// ============================================================================
// hostGatewayArgs — 生成容器访问宿主机所需的 CLI 参数
// ============================================================================
// Linux 上 host.docker.internal 不是内置的，需要显式添加：
//   --add-host=host.docker.internal:host-gateway
// macOS 和 WSL 上 Docker Desktop 已内置，无需额外参数。
// ============================================================================
export function hostGatewayArgs(): string[] {
  if (os.platform() === 'linux') {
    return ['--add-host=host.docker.internal:host-gateway'];
  }
  return [];
}

// ============================================================================
// readonlyMountArgs — 生成只读绑定挂载的 CLI 参数
// ============================================================================
// 返回 ['-v', 'hostPath:containerPath:ro']
// :ro 后缀确保容器无法修改宿主机文件
// ============================================================================
export function readonlyMountArgs(
  hostPath: string,
  containerPath: string,
): string[] {
  return ['-v', `${hostPath}:${containerPath}:ro`];
}

// ============================================================================
// stopContainer — 生成停止容器的 shell 命令
// ============================================================================
export function stopContainer(name: string): string {
  return `${CONTAINER_RUNTIME_BIN} stop ${name}`;
}

// ============================================================================
// ensureContainerRuntimeRunning — 验证容器运行时是否可用
// ============================================================================
// 在 main() 启动时调用。执行 `docker info` 测试运行时连通性。
// 如果失败，输出错误指引并抛出异常（NanoClaw 无法在没有容器运行时的情况下工作）。
// ============================================================================
export function ensureContainerRuntimeRunning(): void {
  try {
    // 执行 docker info 测试运行时是否可用（10 秒超时）
    execSync(`${CONTAINER_RUNTIME_BIN} info`, {
      stdio: 'pipe',
      timeout: 10000,
    });
    logger.debug('Container runtime already running');
  } catch (err) {
    // 运行时不可用：输出错误指引
    logger.error({ err }, 'Failed to reach container runtime');
    console.error(
      '\n╔════════════════════════════════════════════════════════════════╗',
    );
    console.error(
      '║  FATAL: Container runtime failed to start                      ║',
    );
    console.error(
      '║                                                                ║',
    );
    console.error(
      '║  Agents cannot run without a container runtime. To fix:        ║',
    );
    console.error(
      '║  1. Ensure Docker is installed and running                     ║',
    );
    console.error(
      '║  2. Run: docker info                                           ║',
    );
    console.error(
      '║  3. Restart NanoClaw                                           ║',
    );
    console.error(
      '╚════════════════════════════════════════════════════════════════╝\n',
    );
    throw new Error('Container runtime is required but failed to start');
  }
}

// ============================================================================
// cleanupOrphans — 清理上次运行残留的孤儿容器
// ============================================================================
// 在 main() 启动时调用。列出所有名称以 "nanoclaw-" 开头的运行中容器，
// 逐个执行 docker stop 停止它们。
// 孤儿容器通常由以下原因产生：
//   - 进程被 SIGKILL 强杀（没来得及清理容器）
//   - 容器的 --rm 标志因某种原因未生效
//   - 上次运行时发生未捕获的异常
// ============================================================================
export function cleanupOrphans(): void {
  try {
    // 列出所有以 nanoclaw- 开头的运行中容器
    const output = execSync(
      `${CONTAINER_RUNTIME_BIN} ps --filter name=nanoclaw- --format '{{.Names}}'`,
      { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' },
    );
    const orphans = output.trim().split('\n').filter(Boolean);
    // 逐个停止孤儿容器
    for (const name of orphans) {
      try {
        execSync(stopContainer(name), { stdio: 'pipe' });
      } catch {
        /* 容器可能已经停止 */
      }
    }
    if (orphans.length > 0) {
      logger.info(
        { count: orphans.length, names: orphans },
        'Stopped orphaned containers',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to clean up orphaned containers');
  }
}
