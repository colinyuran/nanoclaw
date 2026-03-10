// ============================================================================
// Credential Proxy — 容器凭证注入代理
// ============================================================================
// 容器 Agent 不能直接访问 API 密钥（安全隔离原则）。
// 代替方案：在宿主机上运行一个 HTTP 代理，容器的 API 请求经过代理，
// 代理在转发时注入真实的凭证。
//
// 这样做的好处：
//   1. 容器内没有任何密钥文件（.env 被 /dev/null 遮蔽）
//   2. 密钥只存在于宿主进程的内存中
//   3. 容器只知道代理地址（http://host.docker.internal:PORT）
//   4. 即使容器被攻破，也无法获取 API 密钥
//
// 支持两种认证模式：
//   API Key 模式:
//     代理在每个请求上注入 x-api-key 头。简单直接。
//
//   OAuth 模式:
//     容器内的 Claude CLI 先用占位符 token 调用密钥交换 API
//     (/api/oauth/claude_cli/create_api_key) 获取临时 API key。
//     代理在交换请求中注入真实的 OAuth token；
//     后续请求使用临时 API key，无需代理再次注入。
//
// 请求流程: 容器 → 代理(注入凭证) → Anthropic API → 代理 → 容器
// ============================================================================

// createServer: 创建 HTTP 服务器（代理本身）
import { createServer, Server } from 'http';
// httpsRequest: 向上游 Anthropic API 发起 HTTPS 请求
import { request as httpsRequest } from 'https';
// httpRequest: 向上游发起 HTTP 请求（当 ANTHROPIC_BASE_URL 是 http 时）
import { request as httpRequest, RequestOptions } from 'http';

// readEnvFile: 从 .env 文件读取环境变量（密钥）
import { readEnvFile } from './env.js';
import { logger } from './logger.js';

// AuthMode — 认证模式类型
export type AuthMode = 'api-key' | 'oauth';

// ProxyConfig — 代理配置
export interface ProxyConfig {
  authMode: AuthMode;
}

// ============================================================================
// startCredentialProxy — 启动凭证代理服务器
// ============================================================================
// 参数:
//   port - 监听端口（由 config.ts 中的 CREDENTIAL_PROXY_PORT 指定）
//   host - 绑定地址（由 container-runtime.ts 的 PROXY_BIND_HOST 确定）
//
// 流程:
//   1. 从 .env 读取凭证（API key 或 OAuth token）
//   2. 根据有无 ANTHROPIC_API_KEY 自动选择认证模式
//   3. 创建 HTTP 服务器，对每个请求：
//      a. 接收完整请求体
//      b. 构建上游请求头（注入凭证、清理 hop-by-hop 头）
//      c. 转发到 Anthropic API
//      d. 将响应流式传回容器
//   4. 返回 Server 实例（用于关闭清理）
// ============================================================================
export function startCredentialProxy(
  port: number,
  host = '127.0.0.1',
): Promise<Server> {
  // 从 .env 文件读取所有可能需要的凭证
  const secrets = readEnvFile([
    'ANTHROPIC_API_KEY', // API Key 模式的密钥
    'CLAUDE_CODE_OAUTH_TOKEN', // OAuth 模式的 token（优先）
    'ANTHROPIC_AUTH_TOKEN', // OAuth 模式的 token（备选）
    'ANTHROPIC_BASE_URL', // 自定义 API 端点（默认 https://api.anthropic.com）
  ]);

  // 自动检测认证模式：有 API key 则用 api-key 模式，否则用 oauth 模式
  const authMode: AuthMode = secrets.ANTHROPIC_API_KEY ? 'api-key' : 'oauth';
  // OAuth token 优先使用 CLAUDE_CODE_OAUTH_TOKEN，备选 ANTHROPIC_AUTH_TOKEN
  const oauthToken =
    secrets.CLAUDE_CODE_OAUTH_TOKEN || secrets.ANTHROPIC_AUTH_TOKEN;

  // 上游 API 地址（默认 Anthropic 官方 API）
  const upstreamUrl = new URL(
    secrets.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  );
  // 根据上游协议选择 http 或 https 请求函数
  const isHttps = upstreamUrl.protocol === 'https:';
  const makeRequest = isHttps ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      // 收集完整的请求体（因为需要修改头部后一次性转发）
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);

        // 构建上游请求头：复制原始头，修改 host 和 content-length
        const headers: Record<string, string | number | string[] | undefined> =
          {
            ...(req.headers as Record<string, string>),
            host: upstreamUrl.host, // 替换为上游主机名
            'content-length': body.length, // 重新计算内容长度
          };

        // 清理 hop-by-hop 头（HTTP 代理规范要求）
        // 这些头只对单跳连接有意义，不应转发到上游
        delete headers['connection'];
        delete headers['keep-alive'];
        delete headers['transfer-encoding'];

        if (authMode === 'api-key') {
          // API Key 模式：替换/注入 x-api-key 头
          delete headers['x-api-key']; // 移除容器可能发的假 key
          headers['x-api-key'] = secrets.ANTHROPIC_API_KEY; // 注入真实 key
        } else {
          // OAuth 模式：仅在容器发送 Authorization 头时替换
          // 密钥交换请求和认证探测会带 Authorization 头 → 注入真实 OAuth token
          // 后续正常 API 请求只带 x-api-key（临时 key）→ 直接通过，无需注入
          if (headers['authorization']) {
            delete headers['authorization']; // 移除占位符 token
            if (oauthToken) {
              headers['authorization'] = `Bearer ${oauthToken}`; // 注入真实 token
            }
          }
        }

        // 向上游 Anthropic API 发起请求
        const upstream = makeRequest(
          {
            hostname: upstreamUrl.hostname,
            port: upstreamUrl.port || (isHttps ? 443 : 80),
            path: req.url, // 保持原始路径
            method: req.method, // 保持原始方法
            headers, // 使用注入凭证后的头
          } as RequestOptions,
          (upRes) => {
            // 将上游响应流式转发回容器
            res.writeHead(upRes.statusCode!, upRes.headers);
            upRes.pipe(res);
          },
        );

        // 上游连接错误处理
        upstream.on('error', (err) => {
          logger.error(
            { err, url: req.url },
            'Credential proxy upstream error',
          );
          if (!res.headersSent) {
            res.writeHead(502); // 502 Bad Gateway
            res.end('Bad Gateway');
          }
        });

        // 发送请求体并结束请求
        upstream.write(body);
        upstream.end();
      });
    });

    // 启动服务器监听
    server.listen(port, host, () => {
      logger.info({ port, host, authMode }, 'Credential proxy started');
      resolve(server);
    });

    server.on('error', reject);
  });
}

// ============================================================================
// detectAuthMode — 检测宿主机配置的认证模式
// ============================================================================
// 简单逻辑：有 ANTHROPIC_API_KEY → api-key 模式；否则 → oauth 模式
// 用于 container-runner.ts 构建容器参数时决定注入哪些环境变量
// ============================================================================
export function detectAuthMode(): AuthMode {
  const secrets = readEnvFile(['ANTHROPIC_API_KEY']);
  return secrets.ANTHROPIC_API_KEY ? 'api-key' : 'oauth';
}
