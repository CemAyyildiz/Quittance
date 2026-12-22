'use client';

/**
 * Batch invoice creation from a CSV file (#1266): choose a file, map its
 * columns to invoice fields, preview rows with inline validation, fix or
 * exclude rows, then submit atomically. Submission goes through the
 * query-cache mutation, so dashboard list/stats invalidate on success.
 * The seller account comes from the wallet store selector (#1264) unless
 * the dashboard pins it via prop; switching accounts clears the flow.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Download, FileUp } from 'lucide-react';
import { useWalletAddress } from '@/lib/store';
import { useCreateInvoiceBatch } from '@/lib/queries/invoice-queries';
import type { BatchCreatedInvoice, BatchRowError } from '@/lib/queries/types';
import {
  BATCH_FIELDS,
  CsvParseError,
  MAX_BATCH_ROWS,
  MAX_CSV_BYTES,
  buildBatchResultCsv,
  guessColumnMapping,
  parseCsv,
  validateBatchRows,
  type BatchField,
  type ColumnMapping,
  type ParsedCsv,
} from '@/lib/csvParse';

interface BatchInvoiceUploadProps {
  sellerPublicKey?: string;
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** `File.text()` with a FileReader fallback for older browsers. */
function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read file'));
    reader.readAsText(file);
  });
}

function extractRowErrors(error: unknown): BatchRowError[] {
  const candidate =
    (error as { response?: { data?: { rowErrors?: unknown } } })?.response?.data?.rowErrors ??
    (error as { rowErrors?: unknown })?.rowErrors;
  return Array.isArray(candidate) ? (candidate as BatchRowError[]) : [];
}

function extractErrorMessage(error: unknown): string {
  const message =
    (error as { response?: { data?: { error?: string } } })?.response?.data?.error ??
    (error as { message?: string })?.message;
  return message || 'Batch submission failed';
}

export default function BatchInvoiceUpload({ sellerPublicKey: sellerProp }: BatchInvoiceUploadProps) {
  const storeWalletAddress = useWalletAddress();
  const sellerPublicKey = sellerProp ?? storeWalletAddress ?? undefined;
  const createBatch = useCreateInvoiceBatch();
  const fileInput = useRef<HTMLInputElement>(null);

  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [fileName, setFileName] = useState('');
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  const [rows, setRows] = useState<string[][]>([]);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [parseError, setParseError] = useState('');
  const [serverErrors, setServerErrors] = useState<Map<number, string>>(new Map());
  const [created, setCreated] = useState<BatchCreatedInvoice[] | null>(null);
  // One idempotency key per exact submitted content: a retry after a
  // network failure replays instead of duplicating, while any edit to
  // the rows/mapping/exclusions mints a fresh key.
  const submitKey = useRef<{ fingerprint: string; key: string } | null>(null);

  // An account switch must not leave the previous seller's rows on screen.
  useEffect(() => {
    setParsed(null);
    setFileName('');
    setMapping(null);
    setRows([]);
    setExcluded(new Set());
    setParseError('');
    setServerErrors(new Map());
    setCreated(null);
    submitKey.current = null;
    if (fileInput.current) fileInput.current.value = '';
  }, [sellerPublicKey]);

  const validations = useMemo(
    () =>
      parsed && mapping && sellerPublicKey
        ? validateBatchRows(rows, mapping, sellerPublicKey)
        : [],
    [parsed, mapping, rows, sellerPublicKey],
  );
  const included = validations.filter((row) => !excluded.has(row.index));
  const includedErrors = included.filter((row) => Object.keys(row.errors).length > 0);
  const canSubmit =
    Boolean(sellerPublicKey) &&
    included.length > 0 &&
    includedErrors.length === 0 &&
    !createBatch.isPending;

  const handleFile = async (file?: File) => {
    if (!file) return;
    setParseError('');
    setCreated(null);
    setServerErrors(new Map());
    // Size cap first: a huge file is rejected before it is read/parsed.
    if (file.size > MAX_CSV_BYTES) {
      setParsed(null);
      setParseError(
        `CSV file is too large (maximum ${Math.floor(MAX_CSV_BYTES / 1024)} KB, ${MAX_BATCH_ROWS} rows per batch).`,
      );
      return;
    }
    try {
      const text = await readFileText(file);
      const result = parseCsv(text);
      setParsed(result);
      setFileName(file.name);
      setRows(result.rows.map((row) => [...row]));
      setMapping(guessColumnMapping(result.headers));
      setExcluded(new Set());
    } catch (error) {
      setParsed(null);
      setMapping(null);
      setRows([]);
      setParseError(
        error instanceof CsvParseError ? error.message : 'Could not parse that CSV file.',
      );
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const updateCell = (rowIndex: number, column: number, value: string) => {
    setRows((current) =>
      current.map((row, index) =>
        index === rowIndex ? row.map((cell, col) => (col === column ? value : cell)) : row,
      ),
    );
    setServerErrors((current) => {
      if (!current.has(rowIndex)) return current;
      const next = new Map(current);
      next.delete(rowIndex);
      return next;
    });
  };

  const toggleExcluded = (rowIndex: number) => {
    setExcluded((current) => {
      const next = new Set(current);
      if (next.has(rowIndex)) next.delete(rowIndex);
      else next.add(rowIndex);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (!sellerPublicKey || !canSubmit) return;
    const inputs = included.map((row) => row.input!);
    const fingerprint = JSON.stringify(inputs);
    if (submitKey.current?.fingerprint !== fingerprint) {
      submitKey.current = { fingerprint, key: newIdempotencyKey() };
    }
    try {
      const result = await createBatch.mutateAsync({
        sellerPublicKey,
        invoices: inputs,
        idempotencyKey: submitKey.current.key,
      });
      setCreated(result.invoices);
      setServerErrors(new Map());
      toast.success(`Created ${result.count} invoices`);
    } catch (error) {
      // Server row indexes refer to the submitted (included) rows; map
      // them back to preview rows so the seller can fix/exclude them.
      const rowErrors = extractRowErrors(error);
      if (rowErrors.length > 0) {
        const mapped = new Map<number, string>();
        for (const rowError of rowErrors) {
          const previewIndex = included[rowError.index]?.index;
          if (previewIndex !== undefined) {
            mapped.set(
              previewIndex,
              Object.entries(rowError.fields)
                .map(([field, messages]) => `${field}: ${messages.join(' ')}`)
                .join('; '),
            );
          }
        }
        setServerErrors(mapped);
      }
      toast.error(extractErrorMessage(error));
    }
  };

  const handleDownload = () => {
    if (!created) return;
    const blob = new Blob([buildBatchResultCsv(created)], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'quittance-batch-invoices.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const mappedFields = BATCH_FIELDS.filter(
    ({ field }) => mapping !== null && mapping[field] >= 0,
  );

  return (
    <section className="card mb-6" aria-label="Create invoices from CSV">
      <h3 className="text-lg font-semibold text-gray-900 mb-2">
        Create invoices from CSV
      </h3>
      <p className="text-sm text-gray-600 mb-4">
        Upload a CSV with one invoice per row (up to {MAX_BATCH_ROWS}). Map the
        columns, fix or exclude any invalid rows, then submit — the batch is
        created all at once or not at all.
      </p>

      <input
        ref={fileInput}
        type="file"
        accept=".csv,text/csv"
        aria-label="Choose CSV file"
        className="sr-only"
        onChange={(event) => void handleFile(event.target.files?.[0])}
      />
      <button
        type="button"
        className="btn btn-outline inline-flex items-center gap-2"
        onClick={() => fileInput.current?.click()}
      >
        <FileUp className="w-5 h-5" aria-hidden="true" />
        Choose CSV file
      </button>
      {fileName && <span className="ml-3 text-sm text-gray-600">{fileName}</span>}

      {parseError && (
        <p role="alert" className="text-sm text-red-600 mt-3">
          {parseError}
        </p>
      )}

      {parsed && mapping && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 mt-6">
            {BATCH_FIELDS.map(({ field, label, required }) => (
              <label key={field} className="text-sm font-medium text-gray-700">
                {label}
                {required ? ' *' : ''}
                <select
                  aria-label={`Column for ${label}`}
                  className="input mt-1 w-full"
                  value={mapping[field]}
                  onChange={(event) =>
                    setMapping((current) =>
                      current
                        ? { ...current, [field]: Number(event.target.value) }
                        : current,
                    )
                  }
                >
                  <option value={-1}>Not mapped</option>
                  {parsed.headers.map((header, column) => (
                    <option key={column} value={column}>
                      {header}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>

          {mapping.amount < 0 && (
            <p role="alert" className="text-sm text-red-600 mt-3">
              Map a column to Amount before submitting.
            </p>
          )}

          <div className="overflow-x-auto mt-6">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className="text-left p-2">Include</th>
                  <th className="text-left p-2">Row</th>
                  {mappedFields.map(({ field, label }) => (
                    <th key={field} className="text-left p-2">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rowIndex) => {
                  const validation = validations[rowIndex];
                  const isExcluded = excluded.has(rowIndex);
                  const serverError = serverErrors.get(rowIndex);
                  return (
                    <tr key={rowIndex} className={isExcluded ? 'opacity-50' : ''}>
                      <td className="p-2 align-top">
                        <input
                          type="checkbox"
                          aria-label={`Include row ${rowIndex + 1}`}
                          checked={!isExcluded}
                          onChange={() => toggleExcluded(rowIndex)}
                        />
                      </td>
                      <td className="p-2 align-top">{rowIndex + 1}</td>
                      {mappedFields.map(({ field, label }) => {
                        const column = mapping[field as BatchField];
                        const fieldError = validation?.errors[field as BatchField];
                        return (
                          <td key={field} className="p-2 align-top">
                            <input
                              aria-label={`Row ${rowIndex + 1} ${label}`}
                              aria-invalid={Boolean(fieldError)}
                              className={`input w-full ${fieldError ? 'border-red-500' : ''}`}
                              value={row[column] ?? ''}
                              disabled={isExcluded}
                              onChange={(event) =>
                                updateCell(rowIndex, column, event.target.value)
                              }
                            />
                            {fieldError && !isExcluded && (
                              <p role="alert" className="text-xs text-red-600 mt-1">
                                {fieldError}
                              </p>
                            )}
                          </td>
                        );
                      })}
                      {serverError && (
                        <td className="p-2 align-top">
                          <p role="alert" className="text-xs text-red-600">
                            {serverError}
                          </p>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center gap-3 mt-4">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
            >
              {createBatch.isPending
                ? 'Creating…'
                : `Create ${included.length} invoice${included.length === 1 ? '' : 's'}`}
            </button>
            {includedErrors.length > 0 && (
              <span className="text-sm text-red-600">
                {includedErrors.length} included row
                {includedErrors.length === 1 ? ' has' : 's have'} errors — fix or
                exclude them.
              </span>
            )}
          </div>
        </>
      )}

      {created && (
        <div className="mt-6">
          <p className="text-sm text-gray-700 mb-3" role="status">
            Created {created.length} invoice{created.length === 1 ? '' : 's'}.
          </p>
          <ul className="text-sm mb-4 space-y-1">
            {created.map(({ invoice, paymentUrl }) => (
              <li key={invoice.id}>
                {invoice.customerName || invoice.memo}:{' '}
                <a href={paymentUrl} className="underline">
                  {paymentUrl}
                </a>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="btn btn-outline inline-flex items-center gap-2"
            onClick={handleDownload}
          >
            <Download className="w-5 h-5" aria-hidden="true" />
            Download created invoices CSV
          </button>
        </div>
      )}
    </section>
  );
}
