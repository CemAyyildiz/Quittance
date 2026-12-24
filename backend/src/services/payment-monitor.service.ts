import stellarService, { PaymentRecord } from './stellar.service';
import invoiceService from './invoice.service';
import { SELLER_PUBLIC_KEY } from '../config/stellar';
import { pool } from '../config/database';
import logger from '../utils/log';
import { formatStroopsDecimal, normalizeStroops } from '../utils/amount-compare';

const log = logger.child({ component: 'payment-monitor' });

class PaymentMonitorService {
  private closeHandler: (() => void) | null = null;
  private isRunning: boolean = false;

  /**
   * Start monitoring payments for the seller account
   */
  start() {
    if (this.isRunning) {
      log.warn('Payment monitor is already running');
      return;
    }

    log.info('Starting payment monitor');
    this.isRunning = true;

    // Start streaming payments
    this.closeHandler = stellarService.streamPayments(
      SELLER_PUBLIC_KEY,
      this.handlePayment.bind(this),
      this.handleError.bind(this)
    );

    // Start periodic check for expired invoices
    this.startExpirationCheck();

    log.info('Payment monitor started');
  }

  /**
   * Stop monitoring
   */
  stop() {
    if (!this.isRunning) {
      log.warn('Payment monitor is not running');
      return;
    }

    log.info('Stopping payment monitor');
    
    if (this.closeHandler) {
      this.closeHandler();
      this.closeHandler = null;
    }

    this.isRunning = false;
    log.info('Payment monitor stopped');
  }

  /**
   * Handle incoming payment
   */
  private async handlePayment(payment: PaymentRecord) {
    try {
      log.debug('Processing payment', { txHash: payment.txHash });

      // Check if payment has a memo
      if (!payment.memo) {
        log.info('Payment without memo, skipping', { txHash: payment.txHash });
        return;
      }

      // Find invoice by memo
      const invoice = await invoiceService.getInvoiceByMemo(payment.memo);

      if (!invoice) {
        log.info('No invoice found for memo', { memo: payment.memo });
        return;
      }

      // Check if invoice is already paid
      if (invoice.status === 'PAID') {
        log.info('Invoice already paid', { invoiceId: invoice.id });
        return;
      }

      // Check if invoice is expired
      if (invoice.status === 'EXPIRED') {
        log.info('Invoice is expired', { invoiceId: invoice.id });
        return;
      }

      // Verify payment amount
      const expectedStroops = normalizeStroops(invoice.amount);
      const receivedStroops = normalizeStroops(payment.amount);
      const expectedAmount = formatStroopsDecimal(expectedStroops);
      const receivedAmount = formatStroopsDecimal(receivedStroops);

      if (expectedStroops !== receivedStroops) {
        log.warn('Amount mismatch', {
          expected: expectedAmount,
          received: receivedAmount,
          invoiceId: invoice.id,
        });

        // Log the partial payment attempt
        await invoiceService.logPaymentEvent(invoice.id, 'PARTIAL_PAYMENT', {
          txHash: payment.txHash,
          expectedAmount,
          receivedAmount,
          payerPublicKey: payment.from,
        });

        return;
      }

      // Verify asset
      if (payment.assetCode !== invoice.assetCode) {
        log.warn('Asset mismatch', {
          expected: invoice.assetCode,
          received: payment.assetCode,
          invoiceId: invoice.id,
        });
        return;
      }

      // Save transaction to database
      await this.saveTransaction(payment, invoice.id);

      // Mark invoice as paid
      await invoiceService.markAsPaid(invoice.id, payment.txHash, payment.from);

      log.info('Payment processed', {
        invoiceId: invoice.id,
        txHash: payment.txHash,
        amount: payment.amount,
      });

      // TODO: Send notification to customer/seller
      // await this.sendPaymentNotification(invoice, payment);

    } catch (error: any) {
      log.error('Error processing payment', { err: error });
    }
  }

  /**
   * Save transaction to database
   */
  private async saveTransaction(payment: PaymentRecord, invoiceId: string) {
    const query = `
      INSERT INTO transactions (
        invoice_id, from_address, to_address, amount, asset_code, asset_issuer,
        tx_hash, memo, ledger, processed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
      ON CONFLICT (tx_hash) DO NOTHING
    `;

    const values = [
      invoiceId,
      payment.from,
      payment.to,
      normalizeStroops(payment.amount).toString(),
      payment.assetCode,
      payment.assetIssuer || null,
      payment.txHash,
      payment.memo || null,
      payment.ledger,
    ];

    await pool.query(query, values);
    log.debug('Transaction saved to database');
  }

  /**
   * Handle stream errors
   */
  private handleError(error: Error) {
    log.error('Payment stream error', { err: error });
    
    // Attempt to restart after delay
    setTimeout(() => {
      if (this.isRunning) {
        log.info('Attempting to restart payment stream');
        this.stop();
        this.start();
      }
    }, 5000);
  }

  /**
   * Start periodic check for expired invoices
   */
  private startExpirationCheck() {
    setInterval(async () => {
      try {
        await invoiceService.markExpiredInvoices();
      } catch (error) {
        log.error('Error checking expired invoices', { err: error });
      }
    }, 60000); // Check every minute
  }

  /**
   * Manual sync - fetch recent payments and process them
   */
  async manualSync(limit: number = 50) {
    log.info('Starting manual payment sync');

    try {
      const payments = await stellarService.getRecentPayments(SELLER_PUBLIC_KEY, limit);
      
      for (const payment of payments) {
        await this.handlePayment(payment);
      }

      log.info('Manual sync completed', { processed: payments.length });
    } catch (error) {
      log.error('Manual sync error', { err: error });
      throw error;
    }
  }
}

export default new PaymentMonitorService();

