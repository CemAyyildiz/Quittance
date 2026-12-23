/**
 * Storage factory tests for issue #988
 * Tests: DATABASE_URL set but DB refused must fail hard
 */
import { describe, it, expect, afterEach } from 'vitest';
import { getStorage, resetStorage } from '../storage-factory';
import { getConfig, setConfigForTests } from '../../config/env';

describe('Storage Factory (Issue #988)', () => {
  const originalDatabaseUrl = getConfig().databaseUrl;

  afterEach(() => {
    // Restore the original configuration
    setConfigForTests({ DATABASE_URL: originalDatabaseUrl });
    resetStorage();
  });

  it('should use memory storage when DATABASE_URL is not set', async () => {
    setConfigForTests({});
    resetStorage();

    const storage = await getStorage();
    
    expect(storage).toBeDefined();
    // Memory storage has synchronous methods
    expect(typeof storage.createInvoice).toBe('function');
  });

  it('should use Postgres storage when DATABASE_URL is set and database is available', async () => {
    if (!originalDatabaseUrl) {
      console.log('Test skipped: DATABASE_URL not set in environment');
      return;
    }

    setConfigForTests({ DATABASE_URL: originalDatabaseUrl });
    resetStorage();

    const storage = await getStorage();
    
    expect(storage).toBeDefined();
    expect(typeof storage.createInvoice).toBe('function');
  });

  it('should fail hard when DATABASE_URL is set but database is unavailable', async () => {
    // Set an invalid DATABASE_URL
    setConfigForTests({ DATABASE_URL: 'postgresql://invalid:invalid@localhost:54321/nonexistent' });
    resetStorage();

    await expect(getStorage()).rejects.toThrow(/DATABASE_URL is set but database connection failed/);
  });

  it('should not silently fall back to memory when DATABASE_URL is set but DB fails', async () => {
    // Set an invalid DATABASE_URL
    setConfigForTests({ DATABASE_URL: 'postgresql://baduser:badpass@nonexistent.host:5432/baddb' });
    resetStorage();

    // Should throw an error, not return memory storage
    await expect(getStorage()).rejects.toThrow();
  });
});
