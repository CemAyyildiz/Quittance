/**
 * Worker thread entry: renders one ProofModel per message (issue #1262).
 * Runs with V8 heap limits set by the pool, which terminates it on timeout.
 */
import { parentPort } from 'worker_threads';

import { renderProofPdf } from './proof-renderer';
import type { ProofModel } from './proof-model';

parentPort?.on('message', async (message: { id: number; model: ProofModel }) => {
  try {
    const pdf = await renderProofPdf(message.model);
    // Copy into a standalone buffer so it can be transferred, not cloned.
    const bytes = new Uint8Array(pdf.length);
    bytes.set(pdf);
    parentPort!.postMessage({ id: message.id, ok: true, pdf: bytes }, [bytes.buffer]);
  } catch (error) {
    parentPort!.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : 'Error',
    });
  }
});
