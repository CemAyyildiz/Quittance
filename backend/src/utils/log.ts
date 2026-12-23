type LogLevel = 'info' | 'warn' | 'error';

type LogContext = Record<string, unknown>;

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

const redactEmails = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  return value.replace(EMAIL_PATTERN, '[REDACTED]');
};

const sanitise = (ctx: LogContext): LogContext => {
  const sanitised: LogContext = {};
  for (const [key, value] of Object.entries(ctx)) {
    // Drop email fields entirely so a missing email does not change log shape.
    if (/email/i.test(key)) continue;
    if (/secret|password|token|key|auth/i.test(key)) {
      sanitised[key] = '[REDACTED]';
    } else {
      sanitised[key] = redactEmails(value);
    }
  }
  return sanitised;
};

/** Safe error fields for logs: message only, never the original payload. */
export const errorFields = (error: unknown): { error: string } => {
  if (error instanceof Error) {
    return { error: String(redactEmails(error.message)) };
  }
  return { error: String(redactEmails(String(error))) };
};

const log = (level: LogLevel, message: string, ctx?: LogContext): void => {
  const entry = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...(ctx ? sanitise(ctx) : {}),
  };
  const stream = level === 'error' ? process.stderr : process.stdout;
  stream.write(JSON.stringify(entry) + '\n');
};

export const info = (message: string, ctx?: LogContext): void => log('info', message, ctx);
export const warn = (message: string, ctx?: LogContext): void => log('warn', message, ctx);
export const error = (message: string, ctx?: LogContext): void => log('error', message, ctx);

export default { info, warn, error };
