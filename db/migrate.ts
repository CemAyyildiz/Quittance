import { Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { databaseSslOptions, getConfig } from '../backend/src/config/env';

const config = getConfig();

const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: databaseSslOptions(config),
});

async function migrate() {
  console.log('🚀 Starting database migration...\n');

  try {
    // Read schema file
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');

    // Execute schema
    await pool.query(schema);

    // Apply incremental migrations in filename order (idempotent SQL).
    const migrationsDir = path.join(__dirname, 'migrations');
    if (fs.existsSync(migrationsDir)) {
      const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();
      for (const file of files) {
        await pool.query(fs.readFileSync(path.join(migrationsDir, file), 'utf-8'));
        console.log(`  - migration ${file}`);
      }
    }

    console.log('✅ Database migration completed successfully!\n');
    console.log('📋 Created tables:');
    console.log('  - users');
    console.log('  - invoices');
    console.log('  - transactions');
    console.log('  - payment_events');
    console.log('  - webhook_outbox');
    console.log('  - webhook_attempts');
    console.log('  - webhook_destinations');
    console.log('\n📊 Created views:');
    console.log('  - invoice_stats\n');

  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  } finally {
    await pool.end();
  }
}

// Run migration
migrate()
  .then(() => {
    console.log('✨ All done!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Migration error:', error);
    process.exit(1);
  });

