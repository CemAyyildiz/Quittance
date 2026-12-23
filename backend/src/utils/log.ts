type LogLevel = 'info' | 'warn' | 'error';

type LogContext = Record<string, unknown>;

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const SECRET_VALUE_PATTERN = /([a-z][a-z0-9+.-]*:\/\/[^:\s]+:)[^@\s]+@/gi;

/** Remove email addresses and credentials embedded in URLs from text. */
export const stripSensitiveText = (value: string): string =>
  value.replace(EMAIL_PATTERN, '[EMAIL]').replace(SECRET_VALUE_PATTERN, '$1[REDACTED]@');

const sanitise = (ctx: LogContext): LogContext => {
  const sanitised: LogContext = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (/secret|password|token|key|auth/i.test(key)) {
      sanitised[key] = '[REDACTED]';
    } else if (typeof value === 'string') {
      sanitised[key] = stripSensitiveText(value);
    } else {
      sanitised[key] = value;
    }
  }
  return sanitised;
};

/**
 * Convert an unknown thrown value into safe log fields.
 * Emails and credentials are stripped before the fields reach the logger.
 */
export const errorFields = (
  error: unknown,
  context: LogContext = {},
): LogContext => {
  if (error instanceof Error) {
    return {
      ...context,
      errorName: error.name,
      errorMessage: stripSensitiveText(error.message),
      errorStack: error.stack ? stripSensitiveText(error.stack) : undefined,
    };
  }
  const text =
    typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
  return {
    ...context,
    errorName: 'NonError',
    errorMessage: stripSensitiveText(text),
  };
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

export default { info, warn, error, errorFields, stripSensitiveText };
