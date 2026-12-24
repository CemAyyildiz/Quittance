/** Normalize one decimal separator to a canonical dot-decimal string. */
export function parseAmount(input: string): string | undefined {
  const trimmed = input?.trim();
  if (!trimmed || (trimmed.match(/[.,]/g) ?? []).length > 1) return undefined;
  const normalized = trimmed.replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return undefined;
  if (normalized.split('.')[1]?.length > 7) return undefined;
  if (!Number.isFinite(Number(normalized))) return undefined;

  const [whole, fraction = ''] = normalized.split('.');
  const stroops = BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0'));
  return stroops <= 9_223_372_036_854_775_807n ? normalized : undefined;
}
