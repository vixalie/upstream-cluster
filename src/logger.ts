// Upstream Cluster — 结构化 JSON 日志
// 所有模块统一使用此 logger，替代散落 console.log/console.error/console.warn

export type LogLevel = 'info' | 'warn' | 'error';

export type LogEntry = {
  time: string;
  level: LogLevel;
  module: string;
  msg: string;
  [key: string]: unknown;
};

function writeEntry(level: LogLevel, module: string, msg: string, extra?: Record<string, unknown>): void {
  const entry: LogEntry = {
    time: new Date().toISOString(),
    level,
    module,
    msg,
    ...extra,
  };
  const output = JSON.stringify(entry);
  if (level === 'error') {
    console.error(output);
  } else {
    console.log(output);
  }
}

export function info(module: string, msg: string, extra?: Record<string, unknown>): void {
  writeEntry('info', module, msg, extra);
}

export function warn(module: string, msg: string, extra?: Record<string, unknown>): void {
  writeEntry('warn', module, msg, extra);
}

export function error(module: string, msg: string, extra?: Record<string, unknown>): void {
  writeEntry('error', module, msg, extra);
}
