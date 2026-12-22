import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { en, type MessageKey } from '../i18n/en';
import { formatMessage, localeDir, pseudoLocalize, resolveLocale } from '../i18n/format';

describe('message catalog', () => {
  it('formats placeholders, plurals and select branches', () => {
    expect(formatMessage('common.copied', { label: 'Address' })).toBe('Address copied');
    expect(formatMessage('history.exported', { format: 'CSV', count: 1 })).toContain('1 row included');
    expect(formatMessage('history.exported', { format: 'CSV', count: 3 })).toContain('3 rows included');
    expect(formatMessage('history.filtersLoadedOnly', { loaded: 1, filtered: 2 }))
      .toBe('Filters cover the 1 loaded row. Exports include all 2 filtered rows.');
    expect(() => formatMessage('common.copied', {})).toThrow(/Missing value/);
  });

  it('pseudo-locales accent, lengthen and bracket; RTL resolves dir', () => {
    const pseudo = formatMessage('pay.title', {}, 'en-XA');
    expect(pseudo.startsWith('⟦')).toBe(true);
    expect(pseudo).not.toContain('Complete Payment');
    expect(resolveLocale('pseudo')).toBe('en-XA');
    expect(resolveLocale('pseudo-rtl')).toBe('ar-XB');
    expect(resolveLocale('en')).toBe('en');
    expect(localeDir('ar-XB')).toBe('rtl');
    expect(pseudoLocalize('Pay')).toContain('⟦');
  });

  it('every catalog message parses with dummy values', () => {
    for (const key of Object.keys(en) as MessageKey[]) {
      const names = [...en[key].matchAll(/\{(\w+)(?:,|\})/g)].map((m) => m[1]);
      const values = Object.fromEntries(names.map((name) => [name, 2]));
      expect(() => formatMessage(key, values)).not.toThrow();
    }
  });

  it('no unused or missing keys across migrated surfaces', () => {
    const roots = ['app', 'components', 'lib'].map((dir) => join(process.cwd(), dir));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          if (entry !== '__tests__' && entry !== '__demos__') walk(path);
        } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\./.test(entry)) files.push(path);
      }
    };
    roots.forEach(walk);
    const source = files
      .filter((file) => !file.includes(join('lib', 'i18n')))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const used = new Set<string>();
    for (const match of source.matchAll(/['"`]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+)['"`]/g)) {
      if (match[1] in en) used.add(match[1]);
    }
    const catalog = new Set(Object.keys(en));
    expect([...used].filter((key) => !catalog.has(key))).toEqual([]);
    expect([...catalog].filter((key) => !used.has(key))).toEqual([]);
  });

  it('app and components have no inline JSX copy literals', () => {
    const roots = ['app', 'components'].map((dir) => join(process.cwd(), dir));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          if (entry !== '__tests__' && entry !== '__demos__') walk(path);
        } else if (/\.tsx$/.test(entry) && !/\.test\./.test(entry)) files.push(path);
      }
    };
    roots.forEach(walk);
    const offenders: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/>\s*([A-Z][A-Za-z][^<{?();=]*[A-Za-z])\s*</g)) {
        const text = m[1].trim();
        // Ignore TypeScript generics/code the naive JSX scan can match
        // (e.g. querySelectorAll<HTMLElement>(...)).
        if (!/[()?:=]/.test(text)) offenders.push(`${file}: ${text}`);
      }
      for (const m of source.matchAll(/\b(?:aria-label|placeholder|title|alt)="[A-Za-z][^"]*"/g)) {
        offenders.push(`${file}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import I18nProvider, { useI18n } from '../i18n/I18nProvider';

function PayHeadings() {
  const { t, dir } = useI18n();
  return React.createElement('div', { dir }, React.createElement('h1', null, t('pay.title')), React.createElement('p', null, t('pay.subtitle')));
}

describe('pseudo-locale rendering', () => {
  it('renders bracketed pseudo copy and applies rtl dir', async () => {
    window.history.replaceState({}, '', '/?lang=pseudo-rtl');
    render(React.createElement(I18nProvider, null, React.createElement(PayHeadings)));
    await waitFor(() => expect(document.documentElement.dir).toBe('rtl'));
    expect(screen.getByRole('heading').textContent).toContain('⟦');
    expect(screen.getByRole('heading').textContent).not.toContain('Complete Payment');
    window.history.replaceState({}, '', '/');
  });
});
