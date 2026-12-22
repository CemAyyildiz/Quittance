import { Router, type Request, type Response } from 'express';
import { STELLAR_NETWORK } from '../config/stellar';
import { requireWalletSession } from '../middleware/wallet-session';
import type { AuthConfig } from '../services/wallet-session';
import { getStorage } from '../storage/storage-factory';
import { parsePaginationQuery } from '../utils/parse-pagination';
import { receiptVisibleToPayer, toPayerReceiptDTO } from '../utils/payer-receipt-dto';

export function createPayerReceiptsRouter(config: AuthConfig | undefined) {
  const router = Router();
  const requireSession = requireWalletSession(config);

  router.get('/', requireSession, async (req: Request, res: Response) => {
    try {
      const account = req.walletAccount!;
      const pagination = parsePaginationQuery(req.query);
      const storage = await getStorage();
      const result = await storage.getInvoicesByPayer(account, pagination);

      res.json({
        success: true,
        data: result.invoices.map((invoice) =>
          toPayerReceiptDTO(invoice, account, { network: STELLAR_NETWORK }),
        ),
        pagination: {
          limit: pagination.limit,
          offset: pagination.offset,
          total: result.total,
        },
      });
    } catch (error: any) {
      console.error('Payer receipts list error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to list receipts',
      });
    }
  });

  router.get('/:id', requireSession, async (req: Request, res: Response) => {
    try {
      const account = req.walletAccount!;
      const storage = await getStorage();
      const invoice = await storage.getInvoiceById(req.params.id);

      if (!invoice || !receiptVisibleToPayer(invoice, account)) {
        return res.status(404).json({
          success: false,
          error: 'Receipt not found',
        });
      }

      res.json({
        success: true,
        data: toPayerReceiptDTO(invoice, account, { network: STELLAR_NETWORK }),
      });
    } catch (error: any) {
      console.error('Payer receipt detail error:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to load receipt',
      });
    }
  });

  return router;
}
