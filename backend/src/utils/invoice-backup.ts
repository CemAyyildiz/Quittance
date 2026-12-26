import { toInvoiceDTO } from './invoice-dto';
import { formatStroopsFixed, normalizeStroops } from './amount-compare';

type StoredInvoice = Parameters<typeof toInvoiceDTO>[0] & { lineItems?: unknown[] };

/** The import contract is a JSON array of invoice records, never a CSV wrapper. */
export function createInvoiceBackup(invoices: StoredInvoice[], sellerPublicKey: string, includeCustomerEmail = false) {
  return invoices.filter((invoice) => invoice.sellerPublicKey === sellerPublicKey).map((invoice) => {
    const record = toInvoiceDTO(invoice, { includePrivateContacts: true });
    const {
      customerEmail,
      sellerEmail: _sellerEmail,
      // Digests are derived from the invoice, never stored in a backup;
      // older backups carrying the legacy `proofDigest` field are accepted
      // on import and the field is ignored (see the import schema).
      receiptDigest: _receiptDigest,
      receiptFields: _receiptFields,
      deprecatedLegacyProofDigest: _digest,
      deprecatedLegacyProofCanonical: _canonical,
      ...fields
    } = record;
    return {
      ...fields,
      ...(includeCustomerEmail && customerEmail ? { customerEmail } : {}),
      // Keep legacy numeric line-item fixtures intact, but never leave a
      // bigint in a JSON response (issue #1213).
      ...(invoice.lineItems && invoice.lineItems.length > 0
        ? {
            lineItems: invoice.lineItems.map((line: any) => ({
              ...line,
              unitPrice:
                typeof line.unitPrice === 'bigint'
                  ? formatStroopsFixed(normalizeStroops(line.unitPrice))
                  : line.unitPrice,
            })),
          }
        : {}),
    };
  });
}
