import { describe, expect, it, vi } from 'vitest';
import { installGracefulShutdown } from './graceful-shutdown';

function setup(closeError?: Error) {
  const handlers: Record<string, () => void> = {};
  const proc = {
    on: vi.fn((signal: string, listener: () => void) => {
      handlers[signal] = listener;
    }),
    exit: vi.fn(),
  };
  let closeCallback: ((error?: Error) => void) | undefined;
  const server = {
    close: vi.fn((callback?: (error?: Error) => void) => {
      closeCallback = callback;
    }),
    closeIdleConnections: vi.fn(),
  };
  const stoppers = [vi.fn(), vi.fn()];
  const log = vi.fn();
  const shutdown = installGracefulShutdown({
    server,
    stoppers,
    proc: proc as never,
    log,
    timeoutMs: 50,
  });
  return {
    handlers,
    proc,
    server,
    stoppers,
    log,
    shutdown,
    finish: () => closeCallback?.(closeError),
  };
}

describe('installGracefulShutdown', () => {
  it('registers SIGTERM and SIGINT handlers', () => {
    const { proc } = setup();
    expect(proc.on).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
    expect(proc.on).toHaveBeenCalledWith('SIGINT', expect.any(Function));
  });

  it('stops the background jobs, closes the server and exits 0', () => {
    const { handlers, stoppers, server, proc, finish } = setup();
    handlers.SIGTERM();
    for (const stop of stoppers) expect(stop).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();
    finish();
    expect(proc.exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when closing the server fails', () => {
    const { handlers, proc, finish } = setup(new Error('boom'));
    handlers.SIGINT();
    finish();
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('runs once however many signals arrive', () => {
    const { handlers, stoppers, server } = setup();
    handlers.SIGTERM();
    handlers.SIGTERM();
    handlers.SIGINT();
    expect(server.close).toHaveBeenCalledTimes(1);
    for (const stop of stoppers) expect(stop).toHaveBeenCalledTimes(1);
  });

  it('still closes the server when a stopper throws', () => {
    const { handlers, stoppers, server } = setup();
    stoppers[0].mockImplementation(() => {
      throw new Error('stuck');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    handlers.SIGTERM();
    expect(stoppers[1]).toHaveBeenCalled();
    expect(server.close).toHaveBeenCalled();
    error.mockRestore();
  });

  it('forces exit 1 when connections never drain', async () => {
    const { handlers, proc } = setup();
    handlers.SIGTERM();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(proc.exit).toHaveBeenCalledWith(1);
  });
});
