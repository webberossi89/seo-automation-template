/**
 * scripts/01b-fetch-gbp.js
 * Pull Google Business Profile data (reviews, rating) for all active clients.
 * Saves to data/{id}/{month}/gbp.json.
 *
 * Run after completing OAuth setup (00-auth-gbp.js).
 * Clients without gbp.locationName configured are skipped.
 *
 * Usage: node scripts/01b-fetch-gbp.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pullGBPData } from '../lib/gbp.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

async function run() {
  console.log(`\nPulling GBP data ; ${monthLabel}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));
  const configured = active.filter((c) => c.gbp?.locationName);

  if (!configured.length) {
    console.log('  No clients have gbp.locationName configured ; skipping.');
    console.log('  Run 00-auth-gbp.js to set up, then add gbp config to clients.js.\n');
    return;
  }

  for (const client of configured) {
    try {
      process.stdout.write(`  ${client.name}... `);
      const data = await pullGBPData(client);

      if (!data) {
        console.log('skipped (missing config or env vars)');
        continue;
      }

      const outDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'gbp.json'), JSON.stringify(data, null, 2));

      console.log(`✓  (${data.rating}★, ${data.totalReviews} reviews, ${data.replyRate ?? '?'}% reply rate)`);
    } catch (err) {
      console.log('✗');
      console.error(`    ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run().catch((err) => { console.error(err); process.exit(1); });
