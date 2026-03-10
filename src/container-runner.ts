// ============================================================================
// Container Runner — 容器运行器
// ============================================================================
// 这个模块负责在隔离的 Linux 容器（Docker 或 Apple Container）中运行 Claude Agent。
// 它是 NanoClaw 安全模型的核心：所有 AI Agent 代码都在沙盒中执行，
// 无法直接访问宿主机的文件系统、网络或 API 密钥。
//
// 主要职责：
//   1. 构建容器的卷挂载配置（哪些目录需要映射到容器中）
//   2. 构建容器启动参数（环境变量、用户映射等）
//   3. 启动容器进程，通过 stdin/stdout 与 Agent 通信
//   4. 解析 Agent 的流式输出并回调给调用者
//   5. 管理超时、日志记录和错误处理
//
// 容器内的通信协议：
//   - 输入：通过 stdin 发送 JSON 格式的 ContainerInput
//   - 输出：Agent 通过 stdout 输出，使用哨兵标记包裹 JSON 结果
//           ---NANOCLAW_OUTPUT_START---
//           { "status": "success", "result": "回复内容", ... }
//           ---NANOCLAW_OUTPUT_END---
// ============================================================================

import { ChildProcess, exec, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

// --- 配置常量 ---
// CONTAINER_IMAGE: 容器镜像名（默认 "nanoclaw-agent:latest"）
// CONTAINER_MAX_OUTPUT_SIZE: stdout/stderr 最大捕获大小（默认 10MB，防止内存溢出）
// CONTAINER_TIMEOUT: 容器硬超时时间（默认 30 分钟）
// CREDENTIAL_PROXY_PORT: 凭证代理端口（容器通过它访问 API 密钥）
// DATA_DIR: 数据目录（存放会话、agent-runner 源码等）
// GROUPS_DIR: 群组目录（每个群组的工作空间）
// IDLE_TIMEOUT: 空闲超时（默认 30 分钟，Agent 无输出后关闭）
// TIMEZONE: 时区设置
import {
  CONTAINER_IMAGE,
  CONTAINER_MAX_OUTPUT_SIZE,
  CONTAINER_TIMEOUT,
  CREDENTIAL_PROXY_PORT,
  DATA_DIR,
  GROUPS_DIR,
  IDLE_TIMEOUT,
  TIMEZONE,
} from './config.js';

// resolveGroupFolderPath: 解析群组文件夹的绝对路径
// resolveGroupIpcPath: 解析群组 IPC 目录的绝对路径
import { resolveGroupFolderPath, resolveGroupIpcPath } from './group-folder.js';
import { logger } from './logger.js';

// --- 容器运行时抽象 ---
// CONTAINER_HOST_GATEWAY: 容器内访问宿主机的地址（Docker 用 "host-gateway"，Apple Container 用具体 IP）
// CONTAINER_RUNTIME_BIN: 容器运行时可执行文件路径（如 "docker" 或 "container"）
// hostGatewayArgs: 返回运行时特定的 host gateway 参数
// readonlyMountArgs: 返回只读挂载的参数（Docker 用 ":ro"，Apple Container 用不同语法）
// stopContainer: 返回停止容器的命令字符串
import {
  CONTAINER_HOST_GATEWAY,
  CONTAINER_RUNTIME_BIN,
  hostGatewayArgs,
  readonlyMountArgs,
  stopContainer,
} from './container-runtime.js';

// detectAuthMode: 检测当前使用的认证方式（API Key 模式或 OAuth 模式）
import { detectAuthMode } from './credential-proxy.js';

// validateAdditionalMounts: 验证额外挂载路径是否在安全白名单中
import { validateAdditionalMounts } from './mount-security.js';
import { RegisteredGroup } from './types.js';

// --- 哨兵标记 ---
// 用于在容器的 stdout 输出流中可靠地定位 JSON 结果。
// Agent 的输出混杂着调试日志，不能简单地按行解析 JSON。
// 通过这对标记可以准确提取结构化输出。
// 注意：这些标记必须与容器内的 agent-runner 保持一致。
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

// ============================================================================
// 类型定义
// ============================================================================

// ContainerInput: 通过 stdin 发送给容器的输入数据
export interface ContainerInput {
  prompt: string; // 格式化后的用户消息
  sessionId?: string; // Claude Agent 会话 ID（用于恢复多轮对话）
  groupFolder: string; // 群组文件夹名
  chatJid: string; // 群组/聊天的唯一标识
  isMain: boolean; // 是否是主控制群组（拥有更多权限）
  isScheduledTask?: boolean; // 是否是定时任务触发的
  assistantName?: string; // 助手名称
}

// ContainerOutput: 从容器 stdout 解析出的结构化输出
export interface ContainerOutput {
  status: 'success' | 'error'; // 执行状态
  result: string | null; // Agent 的回复文本（null 表示会话更新标记）
  newSessionId?: string; // 新的会话 ID（首次对话或会话重建时）
  error?: string; // 错误信息
}

// VolumeMount: 容器卷挂载配置
interface VolumeMount {
  hostPath: string; // 宿主机上的绝对路径
  containerPath: string; // 容器内的挂载路径
  readonly: boolean; // 是否只读挂载
}

// ============================================================================
// buildVolumeMounts() — 构建容器的卷挂载列表
// ============================================================================
// 这是 NanoClaw 安全隔离的核心。容器默认无法访问宿主机的任何文件，
// 只有通过这个函数显式声明的目录才会被挂载到容器中。
//
// 挂载策略因群组类型而异：
//
// 【主群组 (isMain=true)】— 控制群组，拥有最高权限
//   /workspace/project    <- 项目根目录（只读！防止 Agent 修改应用代码）
//   /workspace/project/.env <- 用 /dev/null 遮蔽，防止泄露 API 密钥
//   /workspace/group      <- 主群组自己的工作目录（可读写）
//
// 【普通群组 (isMain=false)】— 只能访问自己的数据
//   /workspace/group      <- 该群组自己的工作目录（可读写）
//   /workspace/global     <- 全局共享记忆目录（只读）
//
// 【所有群组共有的挂载】
//   /home/node/.claude     <- Claude Agent 的会话和技能目录（可读写）
//   /workspace/ipc         <- IPC 通信目录（可读写）
//   /app/src               <- agent-runner 源码（可读写，允许自定义）
//   /workspace/extra/*     <- 额外自定义挂载（受白名单保护）
function buildVolumeMounts(
  group: RegisteredGroup,
  isMain: boolean,
): VolumeMount[] {
  const mounts: VolumeMount[] = [];
  const projectRoot = process.cwd();
  const groupDir = resolveGroupFolderPath(group.folder);

  if (isMain) {
    // --- 主群组：挂载项目根目录（只读）---
    // 主群组可以看到整个项目代码，但只能读不能写。
    // 如果允许写入，Agent 可以修改 src/ 或 dist/ 中的代码，
    // 下次重启时这些修改会在沙盒外执行，完全绕过安全模型。
    mounts.push({
      hostPath: projectRoot,
      containerPath: '/workspace/project',
      readonly: true,
    });

    // --- 遮蔽 .env 文件 ---
    // 用 /dev/null 覆盖挂载 .env 文件，确保 Agent 无法读取其中的 API 密钥。
    // 凭证通过凭证代理注入，而非直接暴露给容器。
    const envFile = path.join(projectRoot, '.env');
    if (fs.existsSync(envFile)) {
      mounts.push({
        hostPath: '/dev/null',
        containerPath: '/workspace/project/.env',
        readonly: true,
      });
    }

    // 主群组也挂载自己的群组目录作为工作目录
    mounts.push({
      hostPath: groupDir,
      containerPath: '/workspace/group',
      readonly: false,
    });
  } else {
    // --- 普通群组：只能访问自己的文件夹 ---
    mounts.push({
      hostPath: groupDir,
      containerPath: '/workspace/group',
      readonly: false,
    });

    // --- 全局共享记忆目录（只读）---
    // groups/global/ 目录用于存放所有群组共享的记忆和配置。
    // 普通群组只能读取，不能修改。
    const globalDir = path.join(GROUPS_DIR, 'global');
    if (fs.existsSync(globalDir)) {
      mounts.push({
        hostPath: globalDir,
        containerPath: '/workspace/global',
        readonly: true,
      });
    }
  }

  // --- Claude Agent 会话目录 ---
  // 每个群组有独立的 .claude/ 目录，存放：
  //   - settings.json: Agent 的配置（如实验性功能开关）
  //   - skills/: 从 container/skills/ 同步过来的技能文件
  //   - 会话数据等
  // 群组之间完全隔离，防止跨群组的会话数据泄露。
  const groupSessionsDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    '.claude',
  );
  fs.mkdirSync(groupSessionsDir, { recursive: true });

  // 如果 settings.json 不存在，则创建默认配置
  const settingsFile = path.join(groupSessionsDir, 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          env: {
            // 启用 Agent Swarm（多 Agent 协作）
            CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
            // 允许从额外挂载目录加载 CLAUDE.md 记忆文件
            CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
            // 启用 Claude 的自动记忆功能（在会话间持久化用户偏好）
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
          },
        },
        null,
        2,
      ) + '\n',
    );
  }

  // --- 同步技能文件 ---
  // 将 container/skills/ 目录下的技能复制到每个群组的 .claude/skills/ 中。
  // 这些技能文件定义了容器内 Agent 可以使用的额外能力。
  const skillsSrc = path.join(process.cwd(), 'container', 'skills');
  const skillsDst = path.join(groupSessionsDir, 'skills');
  if (fs.existsSync(skillsSrc)) {
    for (const skillDir of fs.readdirSync(skillsSrc)) {
      const srcDir = path.join(skillsSrc, skillDir);
      if (!fs.statSync(srcDir).isDirectory()) continue;
      const dstDir = path.join(skillsDst, skillDir);
      fs.cpSync(srcDir, dstDir, { recursive: true });
    }
  }
  mounts.push({
    hostPath: groupSessionsDir,
    containerPath: '/home/node/.claude',
    readonly: false,
  });

  // --- IPC (进程间通信) 目录 ---
  // 每个群组有独立的 IPC 命名空间，防止跨群组的权限提升攻击。
  // 子目录结构：
  //   messages/  - Agent 请求发送消息到聊天
  //   tasks/     - Agent 请求创建/管理定时任务
  //   input/     - 从宿主机向 Agent 传递的输入文件
  const groupIpcDir = resolveGroupIpcPath(group.folder);
  fs.mkdirSync(path.join(groupIpcDir, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'input'), { recursive: true });
  mounts.push({
    hostPath: groupIpcDir,
    containerPath: '/workspace/ipc',
    readonly: false,
  });

  // --- Agent Runner 源码 ---
  // agent-runner 是容器内实际运行 Claude Agent SDK 的 TypeScript 程序。
  // 首次运行时从 container/agent-runner/src/ 复制到每个群组的独立目录。
  // 这样每个群组可以自定义 agent-runner（如添加工具、修改行为），
  // 而不会影响其他群组。容器启动时通过 entrypoint.sh 重新编译。
  const agentRunnerSrc = path.join(
    projectRoot,
    'container',
    'agent-runner',
    'src',
  );
  const groupAgentRunnerDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    'agent-runner-src',
  );
  if (!fs.existsSync(groupAgentRunnerDir) && fs.existsSync(agentRunnerSrc)) {
    fs.cpSync(agentRunnerSrc, groupAgentRunnerDir, { recursive: true });
  }
  mounts.push({
    hostPath: groupAgentRunnerDir,
    containerPath: '/app/src',
    readonly: false,
  });

  // --- 额外自定义挂载 ---
  // 群组的 containerConfig.additionalMounts 中可以声明额外的挂载路径。
  // 这些路径必须通过 mount-allowlist.json（存储在 ~/.config/nanoclaw/ 中，
  // 容器无法访问该文件）的验证，才会被实际挂载。
  // 这是防止 Agent 通过修改配置来访问任意宿主机目录的安全措施。
  if (group.containerConfig?.additionalMounts) {
    const validatedMounts = validateAdditionalMounts(
      group.containerConfig.additionalMounts,
      group.name,
      isMain,
    );
    mounts.push(...validatedMounts);
  }

  return mounts;
}

// ============================================================================
// buildContainerArgs() — 构建容器启动的命令行参数
// ============================================================================
// 生成传递给 `docker run` 或 `container run` 的完整参数列表。
// 参数包括：
//   - 容器运行模式（交互式 -i、自动删除 --rm）
//   - 环境变量（时区、凭证代理地址、认证占位符）
//   - 用户映射（确保容器内的文件权限与宿主机一致）
//   - 卷挂载（从 buildVolumeMounts 构建的挂载列表）
//   - 容器镜像名
function buildContainerArgs(
  mounts: VolumeMount[],
  containerName: string,
): string[] {
  // -i: 交互模式（保持 stdin 打开，用于向 Agent 发送提示）
  // --rm: 容器退出后自动删除（不留残余容器）
  // --name: 容器命名，用于后续管理（如超时停止）
  const args: string[] = ['run', '-i', '--rm', '--name', containerName];

  // 传递宿主机时区，确保容器内的时间显示与用户一致
  args.push('-e', `TZ=${TIMEZONE}`);

  // --- 凭证代理配置 ---
  // 容器内的 Claude Agent SDK 认为它在直接调用 Anthropic API，
  // 实际上所有请求都被路由到宿主机上的凭证代理。
  // 凭证代理会注入真实的 API 密钥后转发请求。
  // CONTAINER_HOST_GATEWAY 是容器内访问宿主机的特殊地址。
  args.push(
    '-e',
    `ANTHROPIC_BASE_URL=http://${CONTAINER_HOST_GATEWAY}:${CREDENTIAL_PROXY_PORT}`,
  );

  // --- 认证模式 ---
  // 检测宿主机使用的是 API Key 模式还是 OAuth 模式，
  // 然后在容器内设置对应的占位符值。
  // 容器内的 SDK 会带着这个占位符发请求，凭证代理会替换为真实密钥。
  const authMode = detectAuthMode();
  if (authMode === 'api-key') {
    args.push('-e', 'ANTHROPIC_API_KEY=placeholder');
  } else {
    args.push('-e', 'CLAUDE_CODE_OAUTH_TOKEN=placeholder');
  }

  // 添加运行时特定的 host gateway 参数
  // Docker: --add-host=host.docker.internal:host-gateway
  // Apple Container: 使用具体 IP
  args.push(...hostGatewayArgs());

  // --- 用户 ID 映射 ---
  // 将容器进程的 UID/GID 设置为宿主机当前用户的 UID/GID。
  // 这样容器创建的文件在宿主机上也有正确的所有者，
  // bind-mount 的文件也能被正确读写。
  // 跳过的情况：root (uid=0)、已经是 node 用户 (uid=1000)、或 Windows 环境
  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  if (hostUid != null && hostUid !== 0 && hostUid !== 1000) {
    args.push('--user', `${hostUid}:${hostGid}`);
    args.push('-e', 'HOME=/home/node');
  }

  // --- 添加卷挂载参数 ---
  // 只读挂载使用运行时特定的语法（Docker 用 ":ro"）
  // 可读写挂载使用标准 -v 参数
  for (const mount of mounts) {
    if (mount.readonly) {
      args.push(...readonlyMountArgs(mount.hostPath, mount.containerPath));
    } else {
      args.push('-v', `${mount.hostPath}:${mount.containerPath}`);
    }
  }

  // 最后添加容器镜像名
  args.push(CONTAINER_IMAGE);

  return args;
}

// ============================================================================
// runContainerAgent() — 启动容器并运行 Claude Agent
// ============================================================================
// 这是对外暴露的核心函数，由 index.ts 的 runAgent() 调用。
//
// 完整流程：
//   1. 创建群组目录（如果不存在）
//   2. 构建卷挂载和容器参数
//   3. 使用 spawn() 启动容器进程（docker run / container run）
//   4. 通过 stdin 发送 JSON 格式的输入（ContainerInput）
//   5. 监听 stdout，使用哨兵标记解析 Agent 的流式输出
//   6. 每收到一个完整的输出就调用 onOutput 回调（流式发送给用户）
//   7. 容器退出时，根据退出码和输出情况返回最终结果
//
// 超时机制（双层保护）：
//   - 硬超时：timeoutMs（默认 max(CONTAINER_TIMEOUT, IDLE_TIMEOUT + 30s)）
//     超时后先尝试优雅停止（docker stop），失败则强制杀死（SIGKILL）
//   - 软超时：由 index.ts 的 IDLE_TIMEOUT 控制，通过 queue.closeStdin() 关闭 stdin
//
// 参数：
//   group: 目标群组信息
//   input: 发送给容器的输入数据
//   onProcess: 容器进程创建后的回调（用于注册到队列管理器）
//   onOutput: 流式输出回调（可选，用于实时向用户发送 Agent 回复）
//
// 返回值：ContainerOutput，包含最终状态和可能的会话 ID
export async function runContainerAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  onProcess: (proc: ChildProcess, containerName: string) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<ContainerOutput> {
  const startTime = Date.now();

  // 确保群组目录存在
  const groupDir = resolveGroupFolderPath(group.folder);
  fs.mkdirSync(groupDir, { recursive: true });

  // 构建挂载配置和容器启动参数
  const mounts = buildVolumeMounts(group, input.isMain);
  // 容器名格式：nanoclaw-{群组文件夹名}-{时间戳}，确保唯一性
  const safeName = group.folder.replace(/[^a-zA-Z0-9-]/g, '-');
  const containerName = `nanoclaw-${safeName}-${Date.now()}`;
  const containerArgs = buildContainerArgs(mounts, containerName);

  logger.debug(
    {
      group: group.name,
      containerName,
      mounts: mounts.map(
        (m) =>
          `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
      ),
      containerArgs: containerArgs.join(' '),
    },
    'Container mount configuration',
  );

  logger.info(
    {
      group: group.name,
      containerName,
      mountCount: mounts.length,
      isMain: input.isMain,
    },
    'Spawning container agent',
  );

  // 确保日志目录存在
  const logsDir = path.join(groupDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  return new Promise((resolve) => {
    // --- 启动容器进程 ---
    // stdio: ['pipe', 'pipe', 'pipe'] 表示 stdin/stdout/stderr 都通过管道连接
    const container = spawn(CONTAINER_RUNTIME_BIN, containerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // 通知调用者容器进程已创建，以便注册到队列管理器
    // 队列管理器可以通过这个引用向容器的 stdin 发送新消息或关闭 stdin
    onProcess(container, containerName);

    // 累积的 stdout/stderr 内容（用于日志记录和非流式模式的输出解析）
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // --- 发送输入到容器 ---
    // 将 ContainerInput 序列化为 JSON 写入 stdin。
    // 注意：这里先 write 再 end，因为后续可能通过管道模式追加新消息
    // （但在当前实现中，stdin 在写入后立即关闭）
    container.stdin.write(JSON.stringify(input));
    container.stdin.end();

    // --- 流式输出解析 ---
    // parseBuffer: 缓冲区，用于处理跨 chunk 的哨兵标记
    // newSessionId: 跟踪 Agent 返回的新会话 ID
    // outputChain: Promise 链，确保 onOutput 回调按顺序执行
    let parseBuffer = '';
    let newSessionId: string | undefined;
    let outputChain = Promise.resolve();

    // --- stdout 数据处理 ---
    container.stdout.on('data', (data) => {
      const chunk = data.toString();

      // 累积 stdout 内容用于日志记录（受大小限制保护，防止内存溢出）
      if (!stdoutTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
          logger.warn(
            { group: group.name, size: stdout.length },
            'Container stdout truncated due to size limit',
          );
        } else {
          stdout += chunk;
        }
      }

      // --- 流式解析哨兵标记对 ---
      // 在 stdout 数据流中查找 OUTPUT_START_MARKER...OUTPUT_END_MARKER 对，
      // 提取中间的 JSON 内容并调用 onOutput 回调。
      // 使用 while 循环处理一个 chunk 中可能包含多个输出对的情况。
      if (onOutput) {
        parseBuffer += chunk;
        let startIdx: number;
        while ((startIdx = parseBuffer.indexOf(OUTPUT_START_MARKER)) !== -1) {
          const endIdx = parseBuffer.indexOf(OUTPUT_END_MARKER, startIdx);
          if (endIdx === -1) break; // 标记对不完整，等待更多数据

          // 提取标记之间的 JSON 字符串
          const jsonStr = parseBuffer
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
          // 移除已处理的部分，保留剩余数据继续解析
          parseBuffer = parseBuffer.slice(endIdx + OUTPUT_END_MARKER.length);

          try {
            const parsed: ContainerOutput = JSON.parse(jsonStr);
            // 追踪会话 ID 更新
            if (parsed.newSessionId) {
              newSessionId = parsed.newSessionId;
            }
            hadStreamingOutput = true;
            // 有活动输出 — 重置硬超时计时器
            resetTimeout();
            // 通过 Promise 链确保回调按顺序执行（即使是异步的）
            // 包括 result 为 null 的标记（会话更新），这样空闲计时器也能正确启动
            outputChain = outputChain.then(() => onOutput(parsed));
          } catch (err) {
            logger.warn(
              { group: group.name, error: err },
              'Failed to parse streamed output chunk',
            );
          }
        }
      }
    });

    // --- stderr 数据处理 ---
    // stderr 主要是 Claude Agent SDK 的调试日志。
    // 重要：stderr 输出不会重置超时计时器！
    // 因为 SDK 会持续写入调试日志，如果重置超时，容器就永远不会超时。
    container.stderr.on('data', (data) => {
      const chunk = data.toString();
      const lines = chunk.trim().split('\n');
      for (const line of lines) {
        if (line) logger.debug({ container: group.folder }, line);
      }
      if (stderrTruncated) return;
      const remaining = CONTAINER_MAX_OUTPUT_SIZE - stderr.length;
      if (chunk.length > remaining) {
        stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
        logger.warn(
          { group: group.name, size: stderr.length },
          'Container stderr truncated due to size limit',
        );
      } else {
        stderr += chunk;
      }
    });

    // --- 超时管理 ---
    let timedOut = false;
    let hadStreamingOutput = false;
    const configTimeout = group.containerConfig?.timeout || CONTAINER_TIMEOUT;
    // 硬超时必须至少是 IDLE_TIMEOUT + 30s，
    // 这样软超时（关闭 stdin）有足够时间让 Agent 优雅退出，
    // 而不是被硬超时直接杀死。
    const timeoutMs = Math.max(configTimeout, IDLE_TIMEOUT + 30_000);

    // 超时处理：先尝试 docker stop（优雅停止，15 秒等待），失败则 SIGKILL
    const killOnTimeout = () => {
      timedOut = true;
      logger.error(
        { group: group.name, containerName },
        'Container timeout, stopping gracefully',
      );
      exec(stopContainer(containerName), { timeout: 15000 }, (err) => {
        if (err) {
          logger.warn(
            { group: group.name, containerName, err },
            'Graceful stop failed, force killing',
          );
          container.kill('SIGKILL');
        }
      });
    };

    let timeout = setTimeout(killOnTimeout, timeoutMs);

    // 每次收到有效输出时重置超时计时器，防止长时间运行的 Agent 被误杀
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(killOnTimeout, timeoutMs);
    };

    // --- 容器退出处理 ---
    container.on('close', (code) => {
      clearTimeout(timeout);
      const duration = Date.now() - startTime;

      // === 超时退出的处理 ===
      if (timedOut) {
        // 记录超时日志文件
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const timeoutLog = path.join(logsDir, `container-${ts}.log`);
        fs.writeFileSync(
          timeoutLog,
          [
            `=== Container Run Log (TIMEOUT) ===`,
            `Timestamp: ${new Date().toISOString()}`,
            `Group: ${group.name}`,
            `Container: ${containerName}`,
            `Duration: ${duration}ms`,
            `Exit Code: ${code}`,
            `Had Streaming Output: ${hadStreamingOutput}`,
          ].join('\n'),
        );

        // 如果在超时之前已经有输出发送给用户，则视为"空闲清理"而非失败。
        // 这种情况通常是 Agent 已完成回复，容器在空闲期被回收。
        if (hadStreamingOutput) {
          logger.info(
            { group: group.name, containerName, duration, code },
            'Container timed out after output (idle cleanup)',
          );
          outputChain.then(() => {
            resolve({
              status: 'success',
              result: null,
              newSessionId,
            });
          });
          return;
        }

        // 超时且无任何输出 — 真正的超时错误
        logger.error(
          { group: group.name, containerName, duration, code },
          'Container timed out with no output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container timed out after ${configTimeout}ms`,
        });
        return;
      }

      // === 正常退出的日志记录 ===
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const logFile = path.join(logsDir, `container-${timestamp}.log`);
      const isVerbose =
        process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';

      // 构建日志内容（verbose 模式记录完整输入输出，普通模式只记录摘要）
      const logLines = [
        `=== Container Run Log ===`,
        `Timestamp: ${new Date().toISOString()}`,
        `Group: ${group.name}`,
        `IsMain: ${input.isMain}`,
        `Duration: ${duration}ms`,
        `Exit Code: ${code}`,
        `Stdout Truncated: ${stdoutTruncated}`,
        `Stderr Truncated: ${stderrTruncated}`,
        ``,
      ];

      const isError = code !== 0;

      if (isVerbose || isError) {
        // 详细模式或出错时：记录完整的输入、参数、挂载、输出
        logLines.push(
          `=== Input ===`,
          JSON.stringify(input, null, 2),
          ``,
          `=== Container Args ===`,
          containerArgs.join(' '),
          ``,
          `=== Mounts ===`,
          mounts
            .map(
              (m) =>
                `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
            )
            .join('\n'),
          ``,
          `=== Stderr${stderrTruncated ? ' (TRUNCATED)' : ''} ===`,
          stderr,
          ``,
          `=== Stdout${stdoutTruncated ? ' (TRUNCATED)' : ''} ===`,
          stdout,
        );
      } else {
        // 简洁模式：只记录摘要信息
        logLines.push(
          `=== Input Summary ===`,
          `Prompt length: ${input.prompt.length} chars`,
          `Session ID: ${input.sessionId || 'new'}`,
          ``,
          `=== Mounts ===`,
          mounts
            .map((m) => `${m.containerPath}${m.readonly ? ' (ro)' : ''}`)
            .join('\n'),
          ``,
        );
      }

      fs.writeFileSync(logFile, logLines.join('\n'));
      logger.debug({ logFile, verbose: isVerbose }, 'Container log written');

      // === 非零退出码 — 容器执行出错 ===
      if (code !== 0) {
        logger.error(
          {
            group: group.name,
            code,
            duration,
            stderr,
            stdout,
            logFile,
          },
          'Container exited with error',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container exited with code ${code}: ${stderr.slice(-200)}`,
        });
        return;
      }

      // === 流式模式的正常完成 ===
      // 所有输出已经通过 onOutput 回调实时发送给了用户，
      // 这里只需等待输出链完成后返回成功标记。
      if (onOutput) {
        outputChain.then(() => {
          logger.info(
            { group: group.name, duration, newSessionId },
            'Container completed (streaming mode)',
          );
          resolve({
            status: 'success',
            result: null,
            newSessionId,
          });
        });
        return;
      }

      // === 非流式模式（Legacy）的输出解析 ===
      // 从累积的 stdout 中提取最后一个哨兵标记对中的 JSON。
      // 这是为了兼容没有 onOutput 回调的旧调用方式。
      try {
        const startIdx = stdout.indexOf(OUTPUT_START_MARKER);
        const endIdx = stdout.indexOf(OUTPUT_END_MARKER);

        let jsonLine: string;
        if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
          jsonLine = stdout
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
        } else {
          // 后备方案：取最后一行非空内容（向后兼容）
          const lines = stdout.trim().split('\n');
          jsonLine = lines[lines.length - 1];
        }

        const output: ContainerOutput = JSON.parse(jsonLine);

        logger.info(
          {
            group: group.name,
            duration,
            status: output.status,
            hasResult: !!output.result,
          },
          'Container completed',
        );

        resolve(output);
      } catch (err) {
        logger.error(
          {
            group: group.name,
            stdout,
            stderr,
            error: err,
          },
          'Failed to parse container output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Failed to parse container output: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    // --- 容器启动错误处理 ---
    // 如果 spawn 本身失败（如找不到 docker 命令），会触发此事件
    container.on('error', (err) => {
      clearTimeout(timeout);
      logger.error(
        { group: group.name, containerName, error: err },
        'Container spawn error',
      );
      resolve({
        status: 'error',
        result: null,
        error: `Container spawn error: ${err.message}`,
      });
    });
  });
}

// ============================================================================
// writeTasksSnapshot() — 将定时任务列表写入快照文件
// ============================================================================
// 在每次启动容器前调用。将当前定时任务信息写入群组的 IPC 目录，
// 容器内的 Agent 可以读取这个文件来了解有哪些定时任务。
// 权限控制：主群组可以看到所有群组的任务，普通群组只能看到自己的。
export function writeTasksSnapshot(
  groupFolder: string,
  isMain: boolean,
  tasks: Array<{
    id: string;
    groupFolder: string;
    prompt: string;
    schedule_type: string;
    schedule_value: string;
    status: string;
    next_run: string | null;
  }>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // 主群组看到所有任务，普通群组只看到属于自己的任务
  const filteredTasks = isMain
    ? tasks
    : tasks.filter((t) => t.groupFolder === groupFolder);

  const tasksFile = path.join(groupIpcDir, 'current_tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(filteredTasks, null, 2));
}

// AvailableGroup: 可用群组信息（供 Agent 查看和激活）
export interface AvailableGroup {
  jid: string; // 群组唯一标识
  name: string; // 群组显示名称
  lastActivity: string; // 最后活动时间
  isRegistered: boolean; // 是否已注册
}

// ============================================================================
// writeGroupsSnapshot() — 将可用群组列表写入快照文件
// ============================================================================
// 在每次启动容器前调用。将可用群组信息写入 IPC 目录。
// 只有主群组的 Agent 可以看到所有群组（用于激活新群组），
// 普通群组看不到任何其他群组信息（无法进行跨群组操作）。
/**
 * Write available groups snapshot for the container to read.
 * Only main group can see all available groups (for activation).
 * Non-main groups only see their own registration status.
 */
export function writeGroupsSnapshot(
  groupFolder: string,
  isMain: boolean,
  groups: AvailableGroup[],
  registeredJids: Set<string>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // 主群组看到所有群组；普通群组看到空列表（无法激活其他群组）
  const visibleGroups = isMain ? groups : [];

  const groupsFile = path.join(groupIpcDir, 'available_groups.json');
  fs.writeFileSync(
    groupsFile,
    JSON.stringify(
      {
        groups: visibleGroups,
        lastSync: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
