/**
 * scripts/run-client.js
 * Run the full pipeline for a single client. Useful when onboarding a new client
 * mid-month or re-running a specific client without touching the others.
 *
 * Usage:
 *   node scripts/run-client.js <client-id> [YYYY-MM]
 *
 * Examples:
 *   node scripts/run-client.js acme-plumbing
 *   node scripts/run-client.js acme-plumbing 2026-03
 *
 * On Railway: set CLIENT_ID env var and trigger a manual deploy instead.
 */

import 'dotenv/config';
import { execSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { getCurrentMonthLabel } from '../lib/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const clientId = process.argv[2];
const monthLabel = process.argv[3] || getCurrentMonthLabel();

if (!clientId) {
  console.error('Usage: node scripts/run-client.js <client-id> [YYYY-MM]');
  process.exit(1);
}

console.log(`\nRunning pipeline for client: ${clientId} (${monthLabel})\n`);

try {
  execSync(`node scripts/orchestrator.js ${monthLabel}`, {
    stdio: 'inherit',
    cwd: ROOT,
    env: { ...process.env, CLIENT_ID: clientId },
  });
} catch {
  process.exit(1);
}
