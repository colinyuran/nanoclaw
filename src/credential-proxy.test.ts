// ============================================================================
// credential-proxy.test.ts — 凭证代理服务器的单元测试
// ============================================================================
// 测试 credential-proxy.ts 中的 HTTP 反向代理功能。
// 使用真实的 HTTP 服务器（upstream 模拟服务器 + proxy 服务器）进行集成测试。
// 主要验证：
//   - API Key 模式：代理注入真实的 x-api-key 头
//   - OAuth 模式：代理替换 Authorization 头
//   - Hop-by-hop 头的正确剥离
//   - 上游不可达时返回 502 错误
// ============================================================================

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';

// 模拟 .env 文件读取——通过 mockEnv 对象控制返回值
const mockEnv: Record<string, string> = {};
vi.mock('./env.js', () => ({
  readEnvFile: vi.fn(() => ({ ...mockEnv })),
}));

// 模拟 logger——避免测试输出中出现日志
vi.mock('./logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() },
}));

import { startCredentialProxy } from './credential-proxy.js';

/**
 * makeRequest — 发送 HTTP 请求的辅助函数
 * 返回状态码、响应体和响应头
 */
function makeRequest(
  port: number,
  options: http.RequestOptions,
  body = '',
): Promise<{
  statusCode: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { ...options, hostname: '127.0.0.1', port },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode!,
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('credential-proxy', () => {
  let proxyServer: http.Server;
  let upstreamServer: http.Server; // 模拟 Anthropic API 的上游服务器
  let proxyPort: number;
  let upstreamPort: number;
  let lastUpstreamHeaders: http.IncomingHttpHeaders; // 记录上游收到的请求头

  beforeEach(async () => {
    lastUpstreamHeaders = {};

    // 创建上游模拟服务器——简单返回 200 OK
    upstreamServer = http.createServer((req, res) => {
      lastUpstreamHeaders = { ...req.headers }; // 保存收到的请求头供断言使用
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      upstreamServer.listen(0, '127.0.0.1', resolve),
    );
    upstreamPort = (upstreamServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    // 清理：关闭代理和上游服务器，重置模拟环境变量
    await new Promise<void>((r) => proxyServer?.close(() => r()));
    await new Promise<void>((r) => upstreamServer?.close(() => r()));
    for (const key of Object.keys(mockEnv)) delete mockEnv[key];
  });

  /**
   * startProxy — 使用指定的环境变量启动凭证代理
   * 自动将 ANTHROPIC_BASE_URL 指向本地上游模拟服务器
   */
  async function startProxy(env: Record<string, string>): Promise<number> {
    Object.assign(mockEnv, env, {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    });
    proxyServer = await startCredentialProxy(0); // 端口 0 = 随机分配
    return (proxyServer.address() as AddressInfo).port;
  }

  // 测试 API Key 模式：代理应注入真实的 x-api-key 并替换容器发送的占位符
  it('API-key mode injects x-api-key and strips placeholder', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'placeholder', // 容器发送的占位符
        },
      },
      '{}',
    );

    // 上游应收到真实的 API Key
    expect(lastUpstreamHeaders['x-api-key']).toBe('sk-ant-real-key');
  });

  // 测试 OAuth 模式：代理应替换 Authorization 头中的占位符 token
  it('OAuth mode replaces Authorization when container sends one', async () => {
    proxyPort = await startProxy({
      CLAUDE_CODE_OAUTH_TOKEN: 'real-oauth-token',
    });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/api/oauth/claude_cli/create_api_key',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer placeholder', // 容器发送的占位符
        },
      },
      '{}',
    );

    // 上游应收到真实的 OAuth token
    expect(lastUpstreamHeaders['authorization']).toBe(
      'Bearer real-oauth-token',
    );
  });

  // 测试 OAuth 模式：当容器不发送 Authorization 头时，代理不应注入
  // 这对应 key exchange 之后的正常 API 调用——容器已获得临时 API key
  it('OAuth mode does not inject Authorization when container omits it', async () => {
    proxyPort = await startProxy({
      CLAUDE_CODE_OAUTH_TOKEN: 'real-oauth-token',
    });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'temp-key-from-exchange', // 交换获得的临时 key
        },
      },
      '{}',
    );

    // 临时 key 应原样转发，不注入 Authorization
    expect(lastUpstreamHeaders['x-api-key']).toBe('temp-key-from-exchange');
    expect(lastUpstreamHeaders['authorization']).toBeUndefined();
  });

  // 测试 hop-by-hop 头剥离——connection, keep-alive, transfer-encoding 不应转发
  it('strips hop-by-hop headers', async () => {
    proxyPort = await startProxy({ ANTHROPIC_API_KEY: 'sk-ant-real-key' });

    await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          connection: 'keep-alive',
          'keep-alive': 'timeout=5',
          'transfer-encoding': 'chunked',
        },
      },
      '{}',
    );

    // 代理应剥离客户端的 hop-by-hop 头
    // Node.js HTTP 客户端可能重新添加自己的 Connection 头（HTTP/1.1 标准行为）
    expect(lastUpstreamHeaders['keep-alive']).toBeUndefined();
    expect(lastUpstreamHeaders['transfer-encoding']).toBeUndefined();
  });

  // 测试上游不可达——应返回 502 Bad Gateway
  it('returns 502 when upstream is unreachable', async () => {
    Object.assign(mockEnv, {
      ANTHROPIC_API_KEY: 'sk-ant-real-key',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:59999', // 不存在的端口
    });
    proxyServer = await startCredentialProxy(0);
    proxyPort = (proxyServer.address() as AddressInfo).port;

    const res = await makeRequest(
      proxyPort,
      {
        method: 'POST',
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
      },
      '{}',
    );

    expect(res.statusCode).toBe(502);
    expect(res.body).toBe('Bad Gateway');
  });
});
