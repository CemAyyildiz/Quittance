import { Router, type Request, type Response } from 'express';
import { registerRoute } from './define-route';
import { system } from './definitions';
import { invoiceVerifyRateLimit } from '../middleware/rate-limit-stub';
import type { PaymentRecord } from '../services/stellar.service';
interface StellarReader {
  loadAccount(publicKey: string): Promise<{ sequence: string; subentry_count: number }>;
  getBalance(publicKey: string): Promise<Array<{ assetCode: string; balance: string}>>;
  getRecentPayments(publicKey: string, limit?: number): Promise<PaymentRecord[]>;
  getTransaction(hash: string): Promise<{ transaction: Record<string, unknown>; operations: Array<Record<string, unknown>> }>;
}

/** Live, validated, rate-limited Horizon read routes used by the frontend. */
export function createStellarReadRouter(stellar: StellarReader): Router {
  const router = Router();
  registerRoute(router, system.getStellarAccount, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
    const publicKey = String(req.query.publicKey);
    try {
      const account = await stellar.loadAccount(publicKey);
      const balances = await stellar.getBalance(publicKey);
      res.json({ success: true, data: { publicKey, balances, sequence: account.sequence, subentryCount: account.subentry_count } });
    } catch (error) {
      const notFound = /not found|not_found|404/i.test(error instanceof Error ? error.message : String(error));
      res.status(notFound ? 404 : 502).json({
        success: false,
        code: notFound ? 'STELLAR_ACCOUNT_NOT_FOUND' : 'HORIZON_UNAVAILABLE',
        error: notFound ? 'Stellar account was not found' : 'Horizon could not load the Stellar account',
      });
    }
  });

  registerRoute(router, system.getStellarPayments, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
    try {
      const payments = await stellar.getRecentPayments(String(req.query.publicKey), Number(req.query.limit));
      res.json({ success: true, data: payments });
    } catch {
      res.status(502).json({ success: false, code: 'HORIZON_UNAVAILABLE', error: 'Horizon could not load account payments' });
    }
  });

  registerRoute(router, system.getStellarTransaction, invoiceVerifyRateLimit(), async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await stellar.getTransaction(req.params.hash) });
    } catch {
      res.status(502).json({ success: false, code: 'HORIZON_UNAVAILABLE', error: 'Horizon could not load the transaction' });
    }
  });
  return router;
}
