/**
 * Stop the server cleanly on SIGTERM / SIGINT.
 *
 * `docker stop` and systemd send SIGTERM. Without a handler Node would exit
 * with the sweep and payment-monitor timers mid-pass; here they are stopped
 * first, the listener stops accepting connections, in-flight requests finish,
 * and the process exits 0. A timeout forces exit 1 if a connection never ends.
 */
export interface ClosableServer {
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?: () => void;
}

export interface ShutdownProcess {
  on(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
  exit(code?: number): unknown;
}

export interface ShutdownOptions {
  server: ClosableServer;
  /** Functions returned by the background starters (they clear their timers). */
  stoppers: Array<() => void>;
  timeoutMs?: number;
  proc?: ShutdownProcess;
  log?: (message: string) => void;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** Registers the handlers and returns the shutdown function (used by tests). */
export function installGracefulShutdown(options: ShutdownOptions): (signal: string) => void {
  const {
    server,
    stoppers,
    timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    proc = process,
    log = (message) => console.log(message),
  } = options;
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received, shutting down`);

    for (const stop of stoppers) {
      try {
        stop();
      } catch (error) {
        console.error('Failed to stop a background job:', error);
      }
    }

    const force = setTimeout(() => {
      log('Shutdown timed out, forcing exit');
      proc.exit(1);
    }, timeoutMs);
    force.unref?.();

    server.close((error) => {
      clearTimeout(force);
      proc.exit(error ? 1 : 0);
    });
    server.closeIdleConnections?.();
  };

  proc.on('SIGTERM', () => shutdown('SIGTERM'));
  proc.on('SIGINT', () => shutdown('SIGINT'));
  return shutdown;
}
