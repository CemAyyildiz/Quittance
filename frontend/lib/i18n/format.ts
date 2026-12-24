import { en, type MessageDescriptor, type MessageKey, type MessageValues } from './en';

export type Locale = 'en' | 'en-XA' | 'ar-XB';

const ACCENTS: Record<string, string> = {
  a: 'à', e: 'é', i: 'ï', o: 'ö', u: 'ü', A: 'À', E: 'É', I: 'Ï', O: 'Ö', U: 'Ü',
  c: 'ç', n: 'ñ', s: 'š', y: 'ÿ',
};

/** Pseudo-localise literal text: accented, lengthened, bracketed. */
export function pseudoLocalize(text: string): string {
  const accented = [...text].map((ch) => ACCENTS[ch] ?? ch).join('');
  const pad = '·'.repeat(Math.ceil(text.length * 0.4));
  return `⟦${accented}${pad}⟧`;
}

function isPseudo(locale: Locale): boolean {
  return locale === 'en-XA' || locale === 'ar-XB';
}

export function localeDir(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar-XB' ? 'rtl' : 'ltr';
}

export function resolveLocale(param: string | null | undefined): Locale {
  if (param === 'pseudo' || param === 'en-XA') return 'en-XA';
  if (param === 'pseudo-rtl' || param === 'ar-XB') return 'ar-XB';
  return 'en';
}

/**
 * ICU-subset formatter: {name}, {count, plural, =0{…} one{…} other{…}}
 * with `#` for the formatted count, and {value, select, A{…} other{…}}.
 * Plural categories come from Intl.PluralRules; numbers from Intl.
 */
export function formatMessage(
  key: MessageKey,
  values: MessageValues = {},
  locale: Locale = 'en',
): string {
  const template = en[key];
  const rendered = renderTemplate(template, values, locale === 'ar-XB' ? 'ar' : 'en');
  return isPseudo(locale) ? pseudoLocalize(rendered) : rendered;
}

export function formatDescriptor(descriptor: MessageDescriptor, locale: Locale = 'en'): string {
  return formatMessage(descriptor.key, descriptor.values ?? {}, locale);
}

function renderTemplate(template: string, values: MessageValues, intlLocale: string): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf('{', i);
    if (open === -1) {
      out += template.slice(i);
      break;
    }
    out += template.slice(i, open);
    const close = matchingBrace(template, open);
    if (close === -1) throw new Error(`Unbalanced braces in message: ${template}`);
    out += renderPlaceholder(template.slice(open + 1, close), values, intlLocale);
    i = close + 1;
  }
  return out;
}

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') depth -= 1;
    if (text[i] === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function renderPlaceholder(inner: string, values: MessageValues, intlLocale: string): string {
  const parts = splitTopLevel(inner).map((part) => part.trim());
  const [name, kind] = parts;
  if (!(name in values)) throw new Error(`Missing value for {${name}}`);
  const value = values[name];
  if (!kind) return String(value);
  if (kind !== 'plural' && kind !== 'select') throw new Error(`Unsupported format type: ${kind}`);

  const branches = parseBranches(parts.slice(2).join(','));
  if (!branches.other) throw new Error(`Message for {${name}} needs an "other" branch`);
  let branch: string | undefined;
  if (kind === 'plural') {
    const count = Number(value);
    branch = branches[`=${count}`]
      ?? branches[new Intl.PluralRules(intlLocale).select(count)]
      ?? branches.other;
    const formatted = new Intl.NumberFormat(intlLocale).format(count);
    return renderTemplate(branch.replace(/#/g, formatted), values, intlLocale);
  }
  branch = branches[String(value)] ?? branches.other;
  return renderTemplate(branch, values, intlLocale);
}

function parseBranches(text: string): Record<string, string> {
  const branches: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    const open = text.indexOf('{', i);
    if (open === -1) break;
    const name = text.slice(i, open).trim();
    const close = matchingBrace(text, open);
    if (close === -1) throw new Error(`Unbalanced branch in message: ${text}`);
    branches[name] = text.slice(open + 1, close);
    i = close + 1;
  }
  return branches;
}

export function formatNumber(value: number, locale: Locale = 'en'): string {
  return new Intl.NumberFormat(locale === 'ar-XB' ? 'ar' : 'en').format(value);
}

export function formatDateIntl(value: Date | string, locale: Locale = 'en'): string {
  return new Intl.DateTimeFormat(locale === 'ar-XB' ? 'ar' : 'en', {
    dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date(value));
}

let activeLocale: Locale = 'en';
export function setActiveLocale(locale: Locale) { activeLocale = locale; }
export function getActiveLocale(): Locale { return activeLocale; }
/** Translate with the active locale (set by I18nProvider; English default). */
export function t(key: MessageKey, values: MessageValues = {}): string {
  return formatMessage(key, values, activeLocale);
}
export function formatList(items: string[], locale: Locale = activeLocale): string {
  return new Intl.ListFormat(locale === 'ar-XB' ? 'ar' : 'en').format(items);
}
export function formatRelative(value: number, unit: Intl.RelativeTimeFormatUnit, locale: Locale = activeLocale): string {
  return new Intl.RelativeTimeFormat(locale === 'ar-XB' ? 'ar' : 'en', { numeric: 'auto' }).format(value, unit);
}
