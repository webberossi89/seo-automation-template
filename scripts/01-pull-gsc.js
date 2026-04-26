/**
 * scripts/01-pull-gsc.js
 * Pull GSC data for the reporting month vs a same-length prior window
 * for all active clients. Saves to data/{id}/{month}/gsc.json.
 *
 * Usage: node scripts/01-pull-gsc.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pullGSCData } from '../lib/gsc.js';
import { getReportingRanges, getCurrentMonthLabel } from '../lib/utils.js';
import { saveRankSnapshot } from '../lib/history.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();
const ranges = getReportingRanges(monthLabel);

async function run() {
  console.log(`\nPulling GSC data ; ${monthLabel}`);
  console.log(`Current window:  ${ranges.current.startDate} → ${ranges.current.endDate}`);
  console.log(`Previous window: ${ranges.previous.startDate} → ${ranges.previous.endDate}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    try {
      process.stdout.write(`  ${client.name}... `);
      const data = await pullGSCData(client, ranges);

      const outDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'gsc.json'), JSON.stringify(data, null, 2));
      saveRankSnapshot(client.id, monthLabel, data);

      console.log(`✓  (${data.current.summary.clicks} clicks, ${data.quickWins.length} quick wins)`);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
