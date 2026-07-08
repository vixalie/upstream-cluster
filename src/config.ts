// Upstream Cluster — 集中配置管理与校验
// 所有环境变量通过此模块读取，确保启动时校验合法性

import * as logger from './logger';

export type Config = {
  port: number;
  hostPort: number;
  dbPath: string;
  adminToken: string;
  adminPassword: string | undefined;
  healthCheckInterval: number;
  healthCheckTimeout: number;
  recoveryThreshold: number;
  startupCheckTimeout: number;
  failure404Threshold: number;
  degradeGraceMs: number;
  degradedRequestTimeout: number;
  // ponytail: 流式请求空闲超时（两个 chunk 之间的最大间隔）
  streamIdleTimeout: number;
  // ponytail: 流式请求总时长硬上限（包含首 token 等待）
  streamHardTimeout: number;
  // ponytail: 非流式请求总超时（原硬编码 60s）
  requestTimeout: number;
};

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < 0) {
    logger.error('config', `Invalid ${name}: must be a non-negative integer, got "${raw}"`);
    process.exit(1);
  }
  return val;
}

export function loadConfig(): Config {
  const adminToken = process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD;
  if (!adminToken) {
    logger.error('config', 'ADMIN_TOKEN or ADMIN_PASSWORD must be set');
    process.exit(1);
  }

  const port = readInt('PORT', 8000);
  // ponytail: 端口 < 1024 需要特权，不强制拒绝——用户可能用 root 或 setcap
  if (port > 65535) {
    logger.error('config', `PORT must be ≤ 65535, got ${port}`);
    process.exit(1);
  }

  // ponytail: HOST_PORT 仅供 docker-compose 端口映射使用，进程本身不读；保留 0 允许 Docker 自动分配
  const hostPort = readInt('HOST_PORT', 8000);
  if (hostPort > 65535) {
    logger.error('config', `HOST_PORT must be ≤ 65535, got ${hostPort}`);
    process.exit(1);
  }

  const dbPath = process.env.DB_PATH || './upstream.db';

  const healthCheckInterval = readInt('HEALTH_CHECK_INTERVAL', 15000);
  if (healthCheckInterval < 1000) {
    logger.error('config', `HEALTH_CHECK_INTERVAL must be ≥ 1000ms, got ${healthCheckInterval}`);
    process.exit(1);
  }

  const healthCheckTimeout = readInt('HEALTH_CHECK_TIMEOUT', 5000);
  if (healthCheckTimeout < 100) {
    logger.error('config', `HEALTH_CHECK_TIMEOUT must be ≥ 100ms, got ${healthCheckTimeout}`);
    process.exit(1);
  }
  if (healthCheckTimeout >= healthCheckInterval) {
    logger.error('config', `HEALTH_CHECK_TIMEOUT (${healthCheckTimeout}) must be less than HEALTH_CHECK_INTERVAL (${healthCheckInterval})`);
    process.exit(1);
  }

  const recoveryThreshold = readInt('RECOVERY_THRESHOLD', 3);
  if (recoveryThreshold < 1) {
    logger.error('config', `RECOVERY_THRESHOLD must be ≥ 1, got ${recoveryThreshold}`);
    process.exit(1);
  }

  const startupCheckTimeout = readInt('STARTUP_CHECK_TIMEOUT', 0);

  // ponytail: 404 连续阈值默认 3，0=禁用降级回到旧行为（立即标记 unhealthy）
  const failure404Threshold = readInt('FAILURE_404_THRESHOLD', 3);

  // ponytail: 降级宽限窗口默认 120s（2 分钟）——首次变 unhealthy 后窗口期内允许降级
  const degradeGraceMs = readInt('DEGRADE_GRACE_MS', 120_000);

  // ponytail: 降级请求总超时默认 5s——上游已不可靠，快速失败优于长等待
  const degradedRequestTimeout = readInt('DEGRADED_REQUEST_TIMEOUT', 5000);
  if (degradedRequestTimeout < 100) {
    logger.error('config', `DEGRADED_REQUEST_TIMEOUT must be ≥ 100ms, got ${degradedRequestTimeout}`);
    process.exit(1);
  }

  // ponytail: 流式空闲超时 10min（两个 chunk 之间的最大间隔）
  const streamIdleTimeout = readInt('STREAM_IDLE_TIMEOUT', 600_000);
  if (streamIdleTimeout < 1000) {
    logger.error('config', `STREAM_IDLE_TIMEOUT must be ≥ 1000ms, got ${streamIdleTimeout}`);
    process.exit(1);
  }

  // ponytail: 流式硬上限 30min（总时长）
  const streamHardTimeout = readInt('STREAM_HARD_TIMEOUT', 1_800_000);
  if (streamHardTimeout < streamIdleTimeout) {
    logger.error('config', `STREAM_HARD_TIMEOUT (${streamHardTimeout}) must be ≥ STREAM_IDLE_TIMEOUT (${streamIdleTimeout})`);
    process.exit(1);
  }

  // ponytail: 非流式请求总超时 60s（原硬编码值）
  const requestTimeout = readInt('REQUEST_TIMEOUT', 60_000);
  if (requestTimeout < 100) {
    logger.error('config', `REQUEST_TIMEOUT must be ≥ 100ms, got ${requestTimeout}`);
    process.exit(1);
  }

  return {
    port,
    hostPort,
    dbPath,
    adminToken,
    adminPassword: process.env.ADMIN_PASSWORD || undefined,
    healthCheckInterval,
    healthCheckTimeout,
    recoveryThreshold,
    startupCheckTimeout,
    failure404Threshold,
    degradeGraceMs,
    degradedRequestTimeout,
    streamIdleTimeout,
    streamHardTimeout,
    requestTimeout,
  };
}
