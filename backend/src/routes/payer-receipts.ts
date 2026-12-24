import { Router, type NextFunction, type Request, type Response } from 'express';
import { STELLAR_NETWORK } from '../config/stellar';
import { requirePayerSession } from '../middleware/payer-session';
import type { AuthConfig } from '../services/auth.service';
import { getStorage } from '../storage/storage-factory';
import { parsePaginationQuery } from '../utils/parse-pagination';
import { receiptVisibleToPayer, toPayerReceiptDTO } from '../utils/payer-receipt-dto';
import { registerMountedRoute } from './define-route';
import { getPayerReceipt, listPayerReceipts } from './definitions/payer';

const MOUNT = '/api/payer/receipts';

type AsyncHandler = (req: Request, res: Response) => Promise<unknown>;
const handle = (fn: AsyncHandler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

export function createPayerReceiptsRouter(config: AuthConfig | undefined) {
  const router = Router();
  const requireSession = requirePayerSession(config);
  const dtoOptions = { network: STELLAR_NETWORK };

  registerMountedRoute(router, MOUNT, listPayerReceipts, requireSession, handle(async (req, res) => {
    const account = req.payerAccount!;
    const pagination = parsePaginationQuery(req.query);
    const storage = await getStorage();
    const result = await storage.getInvoicesByPayer(account, pagination);
    res.json({
      success: true,
      data: result.invoices.map((invoice) => toPayerReceiptDTO(invoice, account, dtoOptions)),
      pagination: { limit: pagination.limit, offset: pagination.offset, total: result.total },
    });
  }));

  registerMountedRoute(router, MOUNT, getPayerReceipt, requireSession, handle(async (req, res) => {
    const account = req.payerAccount!;
    const storage = await getStorage();
    const invoice = await storage.getInvoiceById(String(req.params.id));
    if (!invoice || !receiptVisibleToPayer(invoice, account)) {
      return res.status(404).json({ success: false, code: 'RECEIPT_NOT_FOUND', error: 'Receipt not found' });
    }
    return res.json({ success: true, data: toPayerReceiptDTO(invoice, account, dtoOptions) });
  }));

  return router;
}
