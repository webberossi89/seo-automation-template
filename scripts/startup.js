/**
 * scripts/startup.js
 * Railway entry point.
 *
 * 1. Writes GSC service account JSON keys from env vars to disk (Railway can't commit key files).
 * 2. Starts the Discord bot (persistent process that handles commands + scheduled jobs).
 *
 * Local development: run `node bot/index.js` directly.
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// ── Write GSC service account keys from env vars ────────────────────────────

const keyDir = path.join(ROOT, 'keys');
fs.mkdirSync(keyDir, { recursive: true });

// Primary key (GSC_KEY_JSON ; original default key)
const gscKeyJson = process.env.GSC_KEY_JSON;
if (gscKeyJson) {
  try {
    const parsed = JSON.parse(gscKeyJson);
    const keyPath = path.join(keyDir, 'gsc-service-account.json');
    fs.writeFileSync(keyPath, JSON.stringify(parsed, null, 2));
    console.log('✓ GSC service account key written from GSC_KEY_JSON');
  } catch (err) {
    console.error(`✗ Failed to write GSC key: ${err.message}`);
    process.exit(1);
  }
}

// Additional per-client keys: GSC_KEY_JSON_<CLIENT_ID_UPPERCASED>
// e.g. GSC_KEY_JSON_EXAMPLECLIENT → keys/example-client-key.json
for (const [envKey, envVal] of Object.entries(process.env)) {
  if (envKey.startsWith('GSC_KEY_JSON_') && envVal) {
    const suffix = envKey.replace('GSC_KEY_JSON_', '').toLowerCase();
    try {
      const parsed = JSON.parse(envVal);
      const keyPath = path.join(keyDir, `${suffix}-key.json`);
      fs.writeFileSync(keyPath, JSON.stringify(parsed, null, 2));
      console.log(`✓ GSC key written for ${suffix}`);
    } catch (err) {
      console.error(`✗ Failed to write GSC key for ${suffix}: ${err.message}`);
    }
  }
}

// Verify at least one key exists
const hasKeys = fs.readdirSync(keyDir).some((f) => f.endsWith('.json'));
if (!hasKeys) {
  console.error('✗ No GSC service account keys found.');
  console.error('  On Railway: set GSC_KEY_JSON (and optionally GSC_KEY_JSON_<CLIENT_ID>)');
  console.error('  Locally: ensure key files exist in seo-system/keys/');
  process.exit(1);
}

// ── Validate env + client config ────────────────────────────────────────────

const { runValidation } = await import('../lib/validate.js');
const { clients } = await import('../config/clients.js');
if (!runValidation('bot', clients)) {
  console.error('✗ Pre-flight checks failed. Fix errors above.\n');
  process.exit(1);
}

// ── Start the Discord bot ───────────────────────────────────────────────────

console.log('Starting SEO Discord bot...\n');
await import('../bot/index.js');
