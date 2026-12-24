import { describe, it, expect, vi, afterEach } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import logger, { errorFields, redact, runWithLogContext, serializeError } from '../log';

const callLog = (level: 'info' | 'warn' | 'error', ...args: Parameters<typeof logger.info>): string => {
  const out =
    level === 'error'
      ? vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      : vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

  logger[level](...args);
  expect(out).toHaveBeenCalledOnce();

  const written = out.mock.calls[0][0] as string;
  out.mockRestore();
  return written;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('log secret sanitization', () => {
  it('redacts keys matching secret', () => {
    const line = callLog('info', 'msg', { secret: 'hunter2' });
    const parsed = JSON.parse(line);
    expect(parsed.secret).toBe('[REDACTED]');
  });

  it('redacts keys matching password', () => {
    const line = callLog('info', 'msg', { password: 'p@ss' });
    const parsed = JSON.parse(line);
    expect(parsed.password).toBe('[REDACTED]');
  });

  it('redacts keys matching token', () => {
    const line = callLog('info', 'msg', { accessToken: 'abc.def.ghi' });
    const parsed = JSON.parse(line);
    expect(parsed.accessToken).toBe('[REDACTED]');
  });

  it('redacts keys matching auth such as authorization', () => {
    const line = callLog('info', 'msg', { authorization: 'secret' });
    const parsed = JSON.parse(line);
    expect(parsed.authorization).toBe('[REDACTED]');
  });

  it('redacts keys matching key and auth', () => {
    const line = callLog('warn', 'msg', { apiKey: 'k', authHeader: 'Bearer x' });
    const parsed = JSON.parse(line);
    expect(parsed.apiKey).toBe('[REDACTED]');
    expect(parsed.authHeader).toBe('[REDACTED]');
  });

  it('redacts keys matching authorization', () => {
    const line = callLog('info', 'msg', { authorization: 'secret' });
    const parsed = JSON.parse(line);
    expect(parsed.authorization).toBe('[REDACTED]');
  });

  it('leaves normal keys untouched', () => {
    const context = { message: 'hello', count: 3, nested: { id: 'x' } };
    const line = callLog('info', 'msg', context);
    const parsed = JSON.parse(line);
    expect(parsed.message).toBe('hello');
    expect(parsed.count).toBe(3);
    expect(parsed.nested).toEqual({ id: 'x' });
  });

  it('redacts sensitive keys at any depth, including inside arrays', () => {
    // Behaviour change (#1278): nested objects used to be passed through
    // untouched; sensitive key names are now redacted at every level.
    const context = {
      password: 'top-secret',
      user: { password: 'secret-value', name: 'ada' },
      list: [{ apiKey: 'k1' }, { nested: { authorization: 'Bearer abc' } }],
    };
    const parsed = JSON.parse(callLog('info', 'msg', context));
    expect(parsed.password).toBe('[REDACTED]');
    expect(parsed.user).toEqual({ password: '[REDACTED]', name: 'ada' });
    expect(parsed.list[0].apiKey).toBe('[REDACTED]');
    expect(parsed.list[1].nested.authorization).toBe('[REDACTED]');
  });

  it('redacts sensitive keys only, leaving normal keys intact in the same entry', () => {
    const line = callLog('warn', 'syncing', { userId: 7, sessionToken: 'tok' });
    const parsed = JSON.parse(line);
    expect(parsed.userId).toBe(7);
    expect(parsed.sessionToken).toBe('[REDACTED]');
  });

  it('redacts any key containing the sensitive substring, regardless of position', () => {
    const line = callLog('info', 'msg', { monKey: 'bar' });
    const parsed = JSON.parse(line);
    // "monKey" contains "key" case-insensitively, so it is redacted per the regex.
    expect(parsed.monKey).toBe('[REDACTED]');
  });

  it('emits valid single-line JSON', () => {
    const line = callLog('error', 'exploded', { password: 'x', pid: 123 });
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toMatchObject({
      level: 'error',
      message: 'exploded',
      password: '[REDACTED]',
      pid: 123,
    });
    expect(() => JSON.parse(line)).not.toThrow();
    expect(line.split('\n')).toHaveLength(2);
  });

  it('includes level, message and timestamp in every entry', () => {
    const line = callLog('info', 'hello world');
    const parsed = JSON.parse(line);
    expect(parsed.level).toBe('info');
    expect(parsed.message).toBe('hello world');
    expect(typeof parsed.timestamp).toBe('string');
    expect(new Date(parsed.timestamp).getTime()).not.toBeNaN();
  });

  it('drops email keys so the log shape stays the same when email is absent', () => {
    const withEmail = JSON.parse(
      callLog('info', 'created', { invoiceId: 'inv_1', customerEmail: 'client@example.com' }),
    );
    const withoutEmail = JSON.parse(callLog('info', 'created', { invoiceId: 'inv_1' }));
    expect(withEmail).not.toHaveProperty('customerEmail');
    expect(JSON.stringify(withEmail)).not.toContain('client@example.com');
    expect(Object.keys(withEmail).filter((key) => key !== 'timestamp')).toEqual(
      Object.keys(withoutEmail).filter((key) => key !== 'timestamp'),
    );
  });

  it('writes to stderr for error level', () => {
    const spied = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    logger.error('bad', { token: 't' });
    expect(spied).toHaveBeenCalledOnce();
    spied.mockRestore();
  });
});
describe('log redaction of nested values and value shapes', () => {
  const SEED = Keypair.random().secret();

  it('redacts sensitive value shapes wherever they appear', () => {
    const parsed = JSON.parse(
      callLog('info', 'upstream said Bearer abc.def-ghi', {
        detail: {
          note: `seed ${SEED} leaked`,
          header: 'Bearer eyJhbGciOi.payload.sig',
          hook: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
          sig: 'sha256=' + 'a'.repeat(64),
          contact: 'reach me at ada@example.com please',
        },
      }),
    );
    const text = JSON.stringify(parsed);
    expect(text).not.toContain(SEED);
    expect(text).not.toContain('eyJhbGciOi');
    expect(text).not.toContain('whsec_');
    expect(text).not.toContain('a'.repeat(64));
    expect(text).not.toContain('ada@example.com');
    expect(parsed.message).toBe('upstream said Bearer [REDACTED]');
    expect(parsed.detail.note).toBe('seed [REDACTED] leaked');
  });

  it('leaves Stellar public keys (G...) alone', () => {
    const pub = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
    expect(redact({ seller: pub }).seller).toBe(pub);
  });

  it('drops nested email keys and redacts the configured webhook secret by value', () => {
    const previous = process.env.WEBHOOK_SECRET;
    process.env.WEBHOOK_SECRET = 'plain-shared-secret-123';
    try {
      const out = redact({ invoice: { customerEmail: 'x@y.io', note: 'url?s=plain-shared-secret-123' } });
      expect(out.invoice).toEqual({ note: 'url?s=[REDACTED]' });
    } finally {
      if (previous === undefined) delete process.env.WEBHOOK_SECRET;
      else process.env.WEBHOOK_SECRET = previous;
    }
  });

  it('survives cycles and very deep nesting', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { child: deep };
    const parsed = JSON.parse(callLog('info', 'msg', { a, deep }));
    expect(parsed.a.self).toBe('[Circular]');
    expect(JSON.stringify(parsed.deep)).toContain('[Truncated]');
  });

  it('logs a shared (non-cyclic) reference in full each time', () => {
    const shared = { id: 1 };
    expect(redact({ x: shared, y: shared })).toEqual({ x: { id: 1 }, y: { id: 1 } });
  });

  it('keeps one valid JSON line when values contain newlines', () => {
    const line = callLog('warn', 'line1\nline2', { text: 'a\nb\r\nc', list: ['x\ny'] });
    expect(line.split('\n')).toHaveLength(2);
    expect(JSON.parse(line).text).toBe('a\nb\r\nc');
  });
});

describe('log error serialisation', () => {
  it('reduces errors to name, message, code and stack only', () => {
    const err = Object.assign(new Error('request failed'), {
      code: 'ECONNRESET',
      config: { headers: { Authorization: 'Bearer live-token' }, data: '{"secret":1}' },
      response: { status: 500 },
    });
    const parsed = JSON.parse(callLog('error', 'boom', { err }));
    expect(Object.keys(parsed.err).sort()).toEqual(['code', 'message', 'name', 'stack']);
    expect(parsed.err).toMatchObject({ name: 'Error', message: 'request failed', code: 'ECONNRESET' });
    expect(JSON.stringify(parsed)).not.toContain('live-token');
  });

  it('serialises non-Error throwables and keeps errorFields backward compatible', () => {
    expect(serializeError('nope')).toEqual({ name: 'NonError', message: 'nope' });
    expect(errorFields(new Error('bad ada@example.com'))).toEqual({ error: 'bad [REDACTED]' });
  });
});

describe('log levels and context', () => {
  const previous = process.env.LOG_LEVEL;
  afterEach(() => {
    if (previous === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previous;
  });

  it('honours LOG_LEVEL', () => {
    process.env.LOG_LEVEL = 'warn';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    logger.info('hidden');
    logger.debug('hidden');
    expect(out).not.toHaveBeenCalled();
    logger.warn('shown');
    expect(out).toHaveBeenCalledOnce();
  });

  it('emits debug only when LOG_LEVEL=debug', () => {
    process.env.LOG_LEVEL = 'debug';
    expect(JSON.parse(callLog('info', 'x')).level).toBe('info');
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    logger.debug('dbg');
    expect(JSON.parse(String(out.mock.calls[0][0])).level).toBe('debug');
  });

  it('carries async context and child fields through awaits', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const child = logger.child({ component: 'test' });
    await runWithLogContext({ requestId: 'req-42' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      child.info('after await', { step: 2 });
    });
    logger.info('outside');
    const [inside, outside] = out.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(inside).toMatchObject({ requestId: 'req-42', component: 'test', step: 2 });
    expect(outside.requestId).toBeUndefined();
  });
});
