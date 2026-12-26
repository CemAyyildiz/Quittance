export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }

  const str = String(value);

  if (
    str.includes(',') ||
    str.includes('"') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvEscape).join(',');
}

/**
 * Neutralise spreadsheet formula injection (#1266): a cell whose first
 * non-space character is `=`, `+`, `-` or `@` can execute as a formula
 * when the downloaded CSV is opened in a spreadsheet. Prefixing a single
 * quote makes the cell inert text. Apply before `csvEscape`/`csvRow`.
 */
export function neutraliseFormulaCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  return /^\s*[=+\-@]/.test(str) ? `'${str}` : str;
}

export function csvSafeRow(values: unknown[]): string {
  return values.map((value) => csvEscape(neutraliseFormulaCell(value))).join(',');
}
