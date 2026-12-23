import { spawn } from 'node:child_process';
import process from 'node:process';

const image = process.env.STELLAR_QUICKSTART_IMAGE ||
  'stellar/quickstart@sha256:ba6e77efbf5fff3496a3498d27ac0008a0bba62b8d6de49c7d9a2b0cc7a669e5';
const containerName = `quittance-stellar-${process.pid}`;
const horizonPort = process.env.STELLAR_HORIZON_PORT || '8000';
const horizonUrl = process.env.STELLAR_HORIZON_URL || `http://127.0.0.1:${horizonPort}`;
const friendbotUrl = process.env.STELLAR_FRIENDBOT_URL || `${horizonUrl.replace(/\/$/, '')}/friendbot`;
const passphrase = process.env.STELLAR_NETWORK_PASSPHRASE || 'Standalone Network ; February 2017';
const managedContainer = process.env.STELLAR_QUICKSTART_EXTERNAL !== 'true';
const startupTimeoutMs = Number(process.env.STELLAR_STARTUP_TIMEOUT_MS || 180_000);
const suiteTimeoutMs = Number(process.env.STELLAR_INTEGRATION_TIMEOUT_MS || 12 * 60_000);

function run(command, args, options = {}) {
  const { capture = false, ...spawnOptions } = options;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      ...spawnOptions,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function waitForHorizon() {
  const deadline = Date.now() + startupTimeoutMs;
  let lastError = 'no response yet';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${horizonUrl.replace(/\/$/, '')}/`, {
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        const info = await response.json();
        const historyReady = Number(info.history_latest_ledger ?? info.ingest_latest_ledger) > 0;
        const accountResponse = historyReady
          ? await fetch(`${horizonUrl.replace(/\/$/, '')}/accounts/GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI`, {
              signal: AbortSignal.timeout(3000),
            })
          : undefined;
        if (accountResponse?.ok) return;
        lastError = historyReady
          ? 'Horizon history is not ready to serve account requests'
          : 'Horizon has not ingested its initial ledger';
      } else {
        lastError = `Horizon returned HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Stellar Quickstart did not become ready within ${startupTimeoutMs}ms: ${lastError}`);
}

async function printContainerLogs() {
  const result = await run('docker', ['logs', containerName], { capture: true });
  if (result.stdout || result.stderr) {
    console.error('\n--- Stellar Quickstart logs ---\n', result.stdout, result.stderr);
  }
}

let testExitCode = 1;
let timedOut = false;
// Keep the event loop alive while awaiting Horizon: the fetch timeouts are
// unref'd, so without this Node can exit with an unsettled top-level await.
const keepAlive = setInterval(() => {}, 1000);
try {
  if (managedContainer) {
    const start = await run('docker', [
      'run', '--detach', '--rm', '--name', containerName,
      '--publish', `${horizonPort}:8000`,
      image, '--local', '--enable-soroban-rpc',
    ], { capture: true });
    if (start.code !== 0) {
      throw new Error(`Could not start Stellar Quickstart (${image}): ${start.stderr || start.stdout}`);
    }
  } else {
    console.log(`Using externally managed Stellar Quickstart at ${horizonUrl}`);
  }

  console.log(`Waiting up to ${startupTimeoutMs}ms for Horizon at ${horizonUrl}...`);
  await waitForHorizon();

  const child = spawn(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.integration.config.ts',
    ...process.argv.slice(2),
  ], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      STELLAR_NETWORK: 'LOCAL',
      STELLAR_NETWORK_PASSPHRASE: passphrase,
      STELLAR_HORIZON_URL: horizonUrl,
      STELLAR_FRIENDBOT_URL: friendbotUrl,
    },
  });

  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  }, suiteTimeoutMs);
  testExitCode = await new Promise((resolve) => {
    child.on('error', (error) => {
      console.error(`Could not start the integration suite: ${error.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
  clearTimeout(timeout);
  if (timedOut) {
    console.error(`Integration suite exceeded its ${suiteTimeoutMs}ms time limit.`);
    testExitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  testExitCode = 1;
} finally {
  clearInterval(keepAlive);
  if (managedContainer) {
    if (testExitCode !== 0) await printContainerLogs();
    await run('docker', ['rm', '--force', containerName], { capture: true });
  }
}

process.exitCode = testExitCode;
