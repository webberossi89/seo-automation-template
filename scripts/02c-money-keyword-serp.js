/**
 * scripts/02c-money-keyword-serp.js
 * Money-keyword SERP intelligence pass. Runs AFTER 02-pull-ahrefs.js and
 * BEFORE 04-analyze.js so that the analyzer can consume serp-intel.json and
 * emit tasks like "Create a Cocoa location page."
 *
 * Only fires on clients that have a `moneyKeywords` array defined on their
 * client config. Skipped silently otherwise (backwards compatible).
 *
 * Output: data/{clientId}/{month}/serp-intel.json
 *
 * Usage: node scripts/02c-money-keyword-serp.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { runSerpIntel } from '../lib/serp-intel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

async function run() {
  console.log(`\nMoney-keyword SERP intelligence ; ${monthLabel}\n`);

  const active = clients.filter((c) =>
    c.active !== false
    && c.mode !== 'manual'
    && (c.moneyKeywords?.length)
    && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID)
  );

  if (!active.length) {
    console.log('  No active clients with moneyKeywords configured. Skipping.');
    return;
  }

  for (const client of active) {
    try {
      console.log(`  → ${client.name} (${client.moneyKeywords.length} money keywords)`);
      const result = await runSerpIntel(client, { monthLabel });

      const outDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
      fs.mkdirSync(outDir, { recursive: true });
      const outPath = path.join(outDir, 'serp-intel.json');
      fs.writeFileSync(outPath, JSON.stringify(result, null, 2));

      const gapCount = (result.gaps || []).filter((g) => g.gap && g.gap.type !== 'none').length;
      console.log(`    ✓ ${client.name} ; ${gapCount} gap(s) flagged → ${outPath}`);
    } catch (err) {
      console.error(`    ✗ ${client.name}: ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
