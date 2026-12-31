/** Production entry point. Route registration and the Express app live in app's factory. */
import app, { invoiceEventHub } from './app';
import { getConfig } from './config/env';
import { pool } from './config/database';
import invoiceService from './services/invoice.service';
import stellarService from './services/stellar.service';
import invoiceEvents from './events/invoice-event-bus';
import { startPgInvoiceEventFanout } from './events/pg-invoice-event-fanout';
import { getSessionStore } from './storage/session-store';
import { getEmailOutbox } from './email';
import { createContractEventIndexerJob, createExpirySweepJob, createPaymentMonitorJob, createSessionSweepJob, createTtlKeeperJob } from './jobs/mvp-jobs';
import { startServer } from './lifecycle/server-lifecycle';
import logger, { errorFields } from './utils/log';
import sorobanRpcService from './services/soroban-rpc.service';
import { startWebhookOutboxWorker, stopWebhookOutboxWorker } from './services/webhook.service';
import ttlKeeper from './services/ttl-keeper.service';
import { ContractEventIndexer } from './services/contract-event-indexer';
import { SorobanRpcClient } from './services/soroban-rpc-client';

const config = getConfig();

if (!config.testMode && config.nodeEnv !== 'test') {
  void sorobanRpcService.assertMatchesHorizonNetwork().then(() => {
  const stopFanout = config.databaseUrl
    ? startPgInvoiceEventFanout({
        bus: invoiceEvents,
        connectionString: config.databaseUrl,
        ssl: config.nodeEnv === 'production' ? { rejectUnauthorized: false } : false,
        notify: (sql, params) => pool.query(sql, params),
        loadInvoice: (id) => invoiceService.getInvoiceById(id),
      })
    : async () => undefined;

  getEmailOutbox().start(config.email.workerIntervalMs);
  startWebhookOutboxWorker();
  const stopHorizonFreshnessTracker = stellarService.startHorizonFreshnessTracker();
  const anchorIndexer = new ContractEventIndexer(new SorobanRpcClient(), {
    contractId: config.anchorContractId,
  });
  const anchorIndexerJob = createContractEventIndexerJob(anchorIndexer);
  startServer(app, {
    port: config.port,
    jobs: [
      createExpirySweepJob(invoiceService, undefined, () => stellarService.checkHorizonHealth()),
      createPaymentMonitorJob(invoiceService, stellarService),
      createSessionSweepJob(getSessionStore),
      createTtlKeeperJob(ttlKeeper, config.keeperIntervalMs),
      ...(anchorIndexerJob ? [anchorIndexerJob] : []),
    ],
    onListening: (port) => logger.info('Quittance backend listening', {
      port,
      api: `http://localhost:${port}/api`,
      health: `http://localhost:${port}/api/health`,
      storage: config.databaseUrl ? 'postgres' : 'memory',
      frontend: config.frontendUrl,
    }),
    preDrainHooks: [() => invoiceEventHub.closeAll()],
    shutdownHooks: [() => stopHorizonFreshnessTracker(), () => getEmailOutbox().stop(), () => stopFanout(), () => stopWebhookOutboxWorker()],
  });
  }).catch((error: unknown) => {
    logger.error('Soroban RPC startup network validation failed', errorFields(error));
    process.exitCode = 1;
  });
}
