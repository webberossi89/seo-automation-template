/**
 * scripts/09-deliver-report.js
 * Deliver the approved PDF report to clients.
 * Run this after reviewing the report from script 08.
 *
 * Usage:
 *   node scripts/09-deliver-report.js                   # all active clients
 *   node scripts/09-deliver-report.js example-client # single client by ID
 *   node scripts/09-deliver-report.js --month 2026-02   # specific month
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { deliverToClient } from '../lib/mailer.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Parse args
const args = process.argv.slice(2);
const monthIdx = args.indexOf('--month');
const monthLabel = monthIdx !== -1 ? args[monthIdx + 1] : getCurrentMonthLabel();
const clientIdArg = args.find((a) => !a.startsWith('--') && a !== args[monthIdx + 1]);

const monthFormatted = new Date(`${monthLabel}-01`).toLocaleDateString('en-US', {
  month: 'long',
  year: 'numeric',
});

async function run() {
  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual');
  const targets = clientIdArg
    ? active.filter((c) => c.id === clientIdArg)
    : active;

  if (!targets.length) {
    console.error(`No active client found${clientIdArg ? ` matching "${clientIdArg}"` : ''}`);
    process.exit(1);
  }

  console.log(`\nDelivering reports ; ${monthFormatted}\n`);

  for (const client of targets) {
    const pdfPath = path.join(
      __dirname, `../data/${client.id}/${monthLabel}/report.pdf`
    );

    if (!fs.existsSync(pdfPath)) {
      console.warn(`  ⚠ ${client.name}: PDF not found at ${pdfPath}`);
      continue;
    }

    try {
      process.stdout.write(`  ${client.name} → ${client.reportRecipients.join(', ')}... `);
      await deliverToClient(client, pdfPath, monthFormatted);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }
  }

  console.log('\nDone.');
}

run();
