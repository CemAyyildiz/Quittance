/**
 * Bounded proof rendering (issue #1262).
 *
 * Renders run in worker threads with V8 heap limits, at most `size` at a
 * time, with a short queue behind them. A render that runs past `timeoutMs`
 * has its worker terminated, and a render that exhausts its heap kills only
 * its worker. When every worker is busy and the queue is full, `render`
 * rejects at once with RenderSaturatedError, which the route turns into 503
 * with Retry-After.
 *
 * `workers: false` renders on the main thread with the same concurrency and
 * queue limits; a timeout then rejects the request but cannot stop the work.
 */
import path from 'path';
import { Worker } from 'worker_threads';

import { renderProofPdf } from './proof-renderer';
import type { ProofModel } from './proof-model';

export interface ProofRenderPoolOptions {
  size: number;
  maxQueue: number;
  timeoutMs: number;
  maxHeapMb: number;
  workers: boolean;
  retryAfterSeconds: number;
}

export class RenderSaturatedError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super('Proof rendering is saturated');
    this.name = 'RenderSaturatedError';
  }
}

export class RenderTimeoutError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super('Proof rendering timed out');
    this.name = 'RenderTimeoutError';
  }
}

export class RenderFailedError extends Error {
  constructor(message: string, public readonly causeName?: string) {
    super(message);
    this.name = 'RenderFailedError';
  }
}

interface Job {
  model: ProofModel;
  resolve: (pdf: Buffer) => void;
  reject: (error: Error) => void;
}

interface Slot {
  worker: Worker;
  pending?: {
    id: number;
    settle: (result: { pdf?: Buffer; error?: Error }) => void;
  };
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function defaultPoolOptions(): ProofRenderPoolOptions {
  return {
    size: envNumber('PROOF_PDF_CONCURRENCY', 2),
    maxQueue: envNumber('PROOF_PDF_QUEUE', 8),
    timeoutMs: envNumber('PROOF_PDF_TIMEOUT_MS', 10_000),
    maxHeapMb: envNumber('PROOF_PDF_MAX_HEAP_MB', 128),
    workers: process.env.PROOF_PDF_WORKERS !== 'false',
    retryAfterSeconds: envNumber('PROOF_PDF_RETRY_AFTER_SECONDS', 5),
  };
}

function workerEntry(): { source: string; eval: boolean } {
  // Compiled to dist/, the worker is plain JavaScript. Running from src/
  // (tsx, vitest), loader flags do not reach worker threads, so a bootstrap
  // registers tsx's CommonJS hook before loading the TypeScript entry.
  if (path.extname(__filename) !== '.ts') {
    return { source: path.join(__dirname, 'proof-render-worker.js'), eval: false };
  }
  const entry = path.join(__dirname, 'proof-render-worker.ts');
  return {
    source: `require('tsx/cjs/api').register(); require(${JSON.stringify(entry)});`,
    eval: true,
  };
}

export class ProofRenderPool {
  private readonly options: ProofRenderPoolOptions;
  private active = 0;
  private queue: Job[] = [];
  private idle: Slot[] = [];
  private slots = new Set<Slot>();
  private nextId = 1;
  private closed = false;

  constructor(options: Partial<ProofRenderPoolOptions> = {}) {
    this.options = { ...defaultPoolOptions(), ...options };
  }

  get stats() {
    return { active: this.active, queued: this.queue.length, workers: this.slots.size };
  }

  render(model: ProofModel): Promise<Buffer> {
    if (this.closed) return Promise.reject(new RenderFailedError('Renderer is closed'));
    if (this.active >= this.options.size && this.queue.length >= this.options.maxQueue) {
      return Promise.reject(new RenderSaturatedError(this.options.retryAfterSeconds));
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.queue.push({ model, resolve, reject });
      this.pump();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const pending = this.queue.splice(0);
    for (const job of pending) job.reject(new RenderFailedError('Renderer is closed'));
    await Promise.all([...this.slots].map((slot) => slot.worker.terminate()));
    this.slots.clear();
    this.idle = [];
  }

  private pump() {
    while (this.active < this.options.size && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.active += 1;
      // Free the slot before settling, so a caller that renders again as
      // soon as its promise resolves finds it free.
      const release = () => {
        this.active -= 1;
        this.pump();
      };
      this.run(job.model).then(
        (pdf) => {
          release();
          job.resolve(pdf);
        },
        (error: Error) => {
          release();
          job.reject(error);
        },
      );
    }
  }

  private run(model: ProofModel): Promise<Buffer> {
    return this.options.workers ? this.runInWorker(model) : this.runInline(model);
  }

  private runInline(model: ProofModel): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new RenderTimeoutError(this.options.retryAfterSeconds)), this.options.timeoutMs);
      renderProofPdf(model).then(
        (pdf) => {
          clearTimeout(timer);
          resolve(pdf);
        },
        (error: Error) => {
          clearTimeout(timer);
          reject(new RenderFailedError(error.message, error.name));
        },
      );
    });
  }

  private spawn(): Slot {
    const entry = workerEntry();
    const worker = new Worker(entry.source, {
      eval: entry.eval,
      resourceLimits: {
        maxOldGenerationSizeMb: this.options.maxHeapMb,
        maxYoungGenerationSizeMb: Math.max(8, Math.floor(this.options.maxHeapMb / 8)),
      },
    });
    const slot: Slot = { worker };
    worker.on('message', (message: { id: number; ok: boolean; pdf?: Uint8Array; error?: string; name?: string }) => {
      if (!slot.pending || slot.pending.id !== message.id) return;
      if (message.ok && message.pdf) {
        const pdf = Buffer.from(message.pdf.buffer, message.pdf.byteOffset, message.pdf.byteLength);
        slot.pending.settle({ pdf });
      } else {
        slot.pending.settle({ error: new RenderFailedError(message.error ?? 'Render failed', message.name) });
      }
    });
    const fail = (error: Error) => {
      this.retire(slot);
      slot.pending?.settle({ error });
    };
    worker.on('error', (error) => fail(new RenderFailedError(error.message, (error as NodeJS.ErrnoException).code)));
    worker.on('exit', (code) => fail(new RenderFailedError(`Render worker exited with code ${code}`)));
    this.slots.add(slot);
    return slot;
  }

  private retire(slot: Slot) {
    this.slots.delete(slot);
    this.idle = this.idle.filter((candidate) => candidate !== slot);
  }

  private runInWorker(model: ProofModel): Promise<Buffer> {
    const slot = this.idle.pop() ?? this.spawn();
    slot.worker.ref();
    const id = this.nextId++;
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        // The only way to stop a runaway render: drop its worker.
        this.retire(slot);
        settle({ error: new RenderTimeoutError(this.options.retryAfterSeconds) });
        void slot.worker.terminate();
      }, this.options.timeoutMs);

      const settle = (result: { pdf?: Buffer; error?: Error }) => {
        if (!slot.pending || slot.pending.id !== id) return;
        clearTimeout(timer);
        slot.pending = undefined;
        if (this.slots.has(slot) && !this.closed) {
          slot.worker.unref();
          this.idle.push(slot);
        }
        if (result.pdf) resolve(result.pdf);
        else reject(result.error ?? new RenderFailedError('Render failed'));
      };

      slot.pending = { id, settle };
      slot.worker.postMessage({ id, model });
    });
  }
}
