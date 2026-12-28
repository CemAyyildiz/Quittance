/**
 * Lays out a ProofModel as a PDF with pdfkit (issue #1262).
 *
 * pdfkit is pure JavaScript (no native build). The output is deterministic:
 * metadata dates come from the invoice, the file ID is derived from that
 * metadata, fonts are subset with stable names, and nothing reads the clock
 * or a random source. Text is real text in an embedded font (DejaVu Sans),
 * so it can be selected and extracted, and non-Latin names render.
 */
import { readFileSync } from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

import { formatUtc, type ProofModel } from './proof-model';

export const MAX_PROOF_PAGES = 40;

const FONT_REGULAR = 'DejaVuSans';
const FONT_BOLD = 'DejaVuSans-Bold';

let fonts: { regular: Buffer; bold: Buffer } | undefined;

/** backend/assets/fonts, from src/pdf (tsx, vitest) or dist/pdf (node). */
export function fontDirectory(): string {
  return process.env.PROOF_PDF_FONT_DIR || path.resolve(__dirname, '..', '..', 'assets', 'fonts');
}

function loadFonts() {
  if (!fonts) {
    const dir = fontDirectory();
    fonts = {
      regular: readFileSync(path.join(dir, `${FONT_REGULAR}.ttf`)),
      bold: readFileSync(path.join(dir, `${FONT_BOLD}.ttf`)),
    };
  }
  return fonts;
}

const COLOR = {
  text: '#111827',
  muted: '#6b7280',
  rule: '#e5e7eb',
  accent: '#0e7490',
  paid: '#065f46',
  refunded: '#9a3412',
  link: '#0369a1',
};

const MARGIN = 50;
const FOOTER = 36;
const LABEL_WIDTH = 140;

export class ProofTooLargeError extends Error {
  constructor() {
    super(`Proof document exceeds ${MAX_PROOF_PAGES} pages`);
    this.name = 'ProofTooLargeError';
  }
}

export function renderProofPdf(model: ProofModel): Promise<Buffer> {
  const { regular, bold } = loadFonts();
  const created = new Date(model.createdAt);
  const modified = new Date(model.modifiedAt);

  const doc = new PDFDocument({
    size: 'A4',
    // The bottom margin leaves room for the footer, so text that flows onto
    // a new page by itself never runs into it.
    margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: MARGIN + FOOTER },
    bufferPages: true,
    compress: true,
    pdfVersion: '1.7',
    lang: 'en',
    displayTitle: true,
    info: {
      Title: model.title,
      Author: model.sellerName ?? 'Quittance',
      Subject: `Stellar payment proof for invoice ${model.invoiceId}`,
      Keywords: `quittance, stellar, ${model.digest.hex}`,
      Creator: 'Quittance',
      Producer: 'Quittance',
      CreationDate: created,
      ModDate: modified,
    },
  });

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  doc.registerFont(FONT_REGULAR, regular);
  doc.registerFont(FONT_BOLD, bold);

  let pages = 1;
  doc.on('pageAdded', () => {
    pages += 1;
    if (pages > MAX_PROOF_PAGES) throw new ProofTooLargeError();
    doc.x = MARGIN;
    doc.y = MARGIN;
  });

  try {
    layout(doc, model);
    footers(doc, model);
    doc.end();
  } catch (error) {
    doc.removeAllListeners('data');
    return Promise.reject(error);
  }
  return done;
}

type Doc = PDFKit.PDFDocument;

function contentWidth(doc: Doc) {
  return doc.page.width - MARGIN * 2;
}

function bottom(doc: Doc) {
  return doc.page.height - doc.page.margins.bottom;
}

/** Start a new page unless `height` fits below the cursor. */
function ensure(doc: Doc, height: number) {
  if (doc.y + height > bottom(doc)) doc.addPage();
}

function heading(doc: Doc, text: string) {
  ensure(doc, 48);
  doc.moveDown(0.8);
  doc.font(FONT_BOLD).fontSize(11).fillColor(COLOR.accent).text(text, MARGIN, doc.y);
  const y = doc.y + 3;
  doc.moveTo(MARGIN, y).lineTo(MARGIN + contentWidth(doc), y).lineWidth(0.5).strokeColor(COLOR.rule).stroke();
  doc.y = y + 6;
}

interface Row {
  label: string;
  value: string;
  link?: string;
  mono?: boolean;
}

function rows(doc: Doc, items: Array<Row | false | undefined>, width = contentWidth(doc)) {
  const valueWidth = width - LABEL_WIDTH;
  for (const item of items) {
    if (!item || !item.value) continue;
    const size = item.mono ? 8.5 : 9.5;
    doc.font(FONT_REGULAR).fontSize(size);
    const height = Math.max(doc.heightOfString(item.value, { width: valueWidth }), 12);
    ensure(doc, height + 4);
    const y = doc.y;
    doc.font(FONT_REGULAR).fontSize(8.5).fillColor(COLOR.muted).text(item.label, MARGIN, y, { width: LABEL_WIDTH - 8 });
    doc
      .font(FONT_REGULAR)
      .fontSize(size)
      .fillColor(item.link ? COLOR.link : COLOR.text)
      .text(item.value, MARGIN + LABEL_WIDTH, y, {
        width: valueWidth,
        ...(item.link ? { link: item.link, underline: false } : {}),
      });
    doc.y = Math.max(doc.y, y + 12) + 4;
  }
}

function paragraph(doc: Doc, text: string) {
  ensure(doc, 14);
  // pdfkit continues a long text on the next page by itself.
  doc.font(FONT_REGULAR).fontSize(9.5).fillColor(COLOR.text).text(text, MARGIN, doc.y, { width: contentWidth(doc) });
}

interface Column {
  header: string;
  width: number;
  align?: 'left' | 'right';
  mono?: boolean;
}

function table(doc: Doc, columns: Column[], data: string[][]) {
  const total = columns.reduce((sum, column) => sum + column.width, 0);
  const scale = contentWidth(doc) / total;
  const widths = columns.map((column) => column.width * scale);

  const drawHeader = () => {
    const y = doc.y;
    doc.font(FONT_BOLD).fontSize(8).fillColor(COLOR.muted);
    let x = MARGIN;
    columns.forEach((column, index) => {
      doc.text(column.header.toUpperCase(), x + 2, y, { width: widths[index] - 4, align: column.align ?? 'left' });
      x += widths[index];
    });
    doc.y = y + 14;
    doc.moveTo(MARGIN, doc.y - 3).lineTo(MARGIN + contentWidth(doc), doc.y - 3).lineWidth(0.5).strokeColor(COLOR.rule).stroke();
  };

  ensure(doc, 40);
  drawHeader();
  for (const row of data) {
    const heights = row.map((cell, index) => {
      doc.font(FONT_REGULAR).fontSize(columns[index].mono ? 7.5 : 8.5);
      return doc.heightOfString(cell || ' ', { width: widths[index] - 4 });
    });
    const height = Math.max(...heights, 10) + 6;
    if (doc.y + height > bottom(doc)) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    let x = MARGIN;
    row.forEach((cell, index) => {
      doc
        .font(FONT_REGULAR)
        .fontSize(columns[index].mono ? 7.5 : 8.5)
        .fillColor(COLOR.text)
        .text(cell, x + 2, y + 2, { width: widths[index] - 4, align: columns[index].align ?? 'left' });
      x += widths[index];
    });
    doc.y = y + height;
    doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + contentWidth(doc), doc.y).lineWidth(0.25).strokeColor(COLOR.rule).stroke();
  }
  doc.x = MARGIN;
}

function qr(doc: Doc, text: string, x: number, y: number, size: number) {
  const code = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const count = code.modules.size;
  const quiet = 2;
  const cell = size / (count + quiet * 2);
  doc.rect(x, y, size, size).fill('#ffffff');
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (code.modules.get(row, col)) {
        doc.rect(x + (col + quiet) * cell, y + (row + quiet) * cell, cell, cell);
      }
    }
  }
  doc.fill('#000000');
}

function layout(doc: Doc, m: ProofModel) {
  const width = contentWidth(doc);
  const asset = m.assetIssuer ? `${m.assetCode}:${m.assetIssuer}` : `${m.assetCode}${m.assetCode === 'XLM' ? ' (native)' : ''}`;
  const refundedStatus = m.status === 'REFUNDED' || m.status === 'PARTIALLY_REFUNDED';
  const statusColor = refundedStatus ? COLOR.refunded : COLOR.paid;

  // Header
  doc.font(FONT_BOLD).fontSize(20).fillColor(COLOR.accent).text('Quittance', MARGIN, MARGIN);
  doc.font(FONT_BOLD).fontSize(16).fillColor(COLOR.text).text('Payment proof', MARGIN, MARGIN + 2, { width, align: 'right' });
  doc
    .font(FONT_BOLD)
    .fontSize(9)
    .fillColor(statusColor)
    .text(`${m.status} · Stellar ${m.network}`, MARGIN, MARGIN + 24, { width, align: 'right' });
  doc.y = MARGIN + 48;
  doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + width, doc.y).lineWidth(1.5).strokeColor(COLOR.accent).stroke();
  doc.y += 14;

  // Amount
  const amountTop = doc.y;
  doc.font(FONT_REGULAR).fontSize(9).fillColor(COLOR.muted).text(
    m.status === 'REFUNDED'
      ? 'Amount paid (refunded)'
      : m.status === 'PARTIALLY_REFUNDED'
        ? 'Amount paid (partially refunded)'
        : 'Amount paid',
    MARGIN,
    amountTop,
  );
  doc.font(FONT_BOLD).fontSize(24).fillColor(COLOR.text).text(`${m.amount} ${m.assetCode}`, MARGIN, amountTop + 12, { width: width - 120 });
  doc.font(FONT_REGULAR).fontSize(9).fillColor(COLOR.muted).text(`Paid at ${formatUtc(m.paidAt)}`, MARGIN, doc.y + 2);

  // QR code for the verification link, top right.
  const qrSize = 96;
  qr(doc, m.verifyUrl, MARGIN + width - qrSize, amountTop - 6, qrSize);
  doc.font(FONT_REGULAR).fontSize(7).fillColor(COLOR.muted).text('Scan to verify', MARGIN + width - qrSize, amountTop + qrSize - 4, { width: qrSize, align: 'center' });
  doc.y = Math.max(doc.y, amountTop + qrSize + 8);

  heading(doc, 'Proof fields');
  rows(doc, [
    { label: 'Invoice ID', value: m.invoiceId, mono: true },
    m.invoiceNumber ? { label: 'Invoice number', value: m.invoiceNumber } : false,
    { label: 'Amount', value: `${m.amount} ${m.assetCode}` },
    { label: 'Asset', value: asset, mono: Boolean(m.assetIssuer) },
    { label: 'Memo', value: m.memo, mono: true },
    { label: 'Destination (seller)', value: m.destination, mono: true },
    m.destinationMuxed ? { label: 'Destination (muxed)', value: m.destinationMuxed, mono: true } : false,
    { label: 'Payer', value: m.payerPublicKey, mono: true },
    { label: 'Transaction hash', value: m.paymentTxHash, mono: true },
    m.ledger !== undefined ? { label: 'Ledger', value: String(m.ledger) } : false,
    { label: 'Network', value: m.network },
    { label: 'Paid at', value: formatUtc(m.paidAt) },
  ]);

  if (m.escrow) {
    heading(doc, 'Escrow');
    rows(doc, [
      { label: 'Escrow contract', value: m.escrow.contractId, mono: true },
      m.escrow.tokenContractAddress
        ? { label: 'Token contract', value: m.escrow.tokenContractAddress, mono: true }
        : false,
      m.escrow.fundingTxHash
        ? { label: 'Funding transaction', value: m.escrow.fundingTxHash, mono: true }
        : false,
      m.escrow.releaseTxHash
        ? { label: 'Release transaction', value: m.escrow.releaseTxHash, mono: true }
        : false,
    ]);
  }

  heading(doc, 'Receipt digest');
  rows(doc, [
    { label: 'Scheme', value: m.digest.scheme },
    { label: 'SHA-256', value: m.digest.hex, mono: true },
    m.anchor ? { label: 'Anchored on chain', value: m.anchor.txHash, mono: true, link: m.anchor.explorerUrl } : { label: 'Anchored on chain', value: 'Not anchored' },
  ]);

  heading(doc, 'Verification');
  rows(doc, [
    { label: 'Verify', value: m.verifyUrl, link: m.verifyUrl },
    { label: 'Explorer', value: m.explorerUrl, link: m.explorerUrl },
  ]);

  if (m.sellerName || m.sellerEmail || m.customerName || m.customerEmail) {
    heading(doc, 'Parties (as entered by the seller)');
    rows(doc, [
      m.sellerName ? { label: 'Seller', value: m.sellerName } : false,
      m.sellerEmail ? { label: 'Seller email', value: m.sellerEmail } : false,
      m.customerName ? { label: 'Customer', value: m.customerName } : false,
      m.customerEmail ? { label: 'Customer email', value: m.customerEmail } : false,
    ]);
  }

  if (m.description) {
    heading(doc, 'Description');
    paragraph(doc, m.description);
  }

  if (m.lineItems.length > 0) {
    heading(doc, 'Line items');
    table(
      doc,
      [
        { header: 'Item', width: 50 },
        { header: 'Qty', width: 10, align: 'right' },
        { header: 'Unit price', width: 20, align: 'right' },
        { header: 'Total', width: 20, align: 'right' },
      ],
      m.lineItems.map((line) => [line.label, line.quantity, line.unitPrice, line.total]),
    );
  }

  if (m.payments.length > 0) {
    heading(doc, m.payments.length > 1 ? `Payments (${m.payments.length})` : 'Payment');
    table(
      doc,
      [
        { header: 'Paid at', width: 22 },
        { header: 'Amount', width: 14, align: 'right' },
        { header: 'Ledger', width: 10, align: 'right' },
        { header: 'Transaction', width: 54, mono: true },
      ],
      m.payments.map((payment) => [
        formatUtc(payment.paidAt),
        `${payment.amount} ${m.assetCode}`,
        String(payment.ledger),
        payment.txHash,
      ]),
    );
  }

  if (m.refunds && m.refunds.length > 0) {
    heading(doc, m.refunds.length > 1 ? `Refunds (${m.refunds.length})` : 'Refund');
    for (const refund of m.refunds) {
      rows(doc, [
        { label: 'Refund transaction', value: refund.txHash, mono: true, link: refund.explorerUrl },
        { label: 'Refund amount', value: `${refund.amount} ${m.assetCode}` },
        refund.ledger !== undefined ? { label: 'Ledger', value: String(refund.ledger) } : false,
        refund.refundedAt ? { label: 'Refunded at', value: formatUtc(refund.refundedAt) } : false,
      ]);
    }
  } else if (m.refund) {
    heading(doc, 'Refund');
    rows(doc, [
      { label: 'Refund transaction', value: m.refund.txHash, mono: true, link: m.refund.explorerUrl },
      m.refund.ledger !== undefined ? { label: 'Ledger', value: String(m.refund.ledger) } : false,
      m.refund.refundedAt ? { label: 'Refunded at', value: formatUtc(m.refund.refundedAt) } : false,
    ]);
  }

  ensure(doc, 40);
  doc.moveDown(1);
  doc
    .font(FONT_REGULAR)
    .fontSize(7.5)
    .fillColor(COLOR.muted)
    .text(
      'This proof restates a payment verified on the Stellar network. The payer is identified only by their ' +
        'Stellar account. Recompute the receipt digest from the fields above, or open the explorer link, to check it.',
      MARGIN,
      doc.y,
      { width },
    );
}

function footers(doc: Doc, m: ProofModel) {
  const range = doc.bufferedPageRange();
  for (let index = range.start; index < range.start + range.count; index += 1) {
    doc.switchToPage(index);
    const y = doc.page.height - MARGIN - 10;
    // Writing below the bottom margin must not trigger a page break.
    const margins = doc.page.margins;
    doc.page.margins = { ...margins, bottom: 0 };
    doc
      .font(FONT_REGULAR)
      .fontSize(7)
      .fillColor(COLOR.muted)
      .text(`Quittance payment proof · ${m.invoiceId} · digest ${m.digest.hex.slice(0, 16)}…`, MARGIN, y, {
        width: contentWidth(doc) - 60,
        lineBreak: false,
      })
      .text(`Page ${index + 1} of ${range.count}`, MARGIN, y, { width: contentWidth(doc), align: 'right', lineBreak: false });
    doc.page.margins = margins;
  }
}
