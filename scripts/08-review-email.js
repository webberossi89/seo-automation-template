/**
 * scripts/08-review-email.js
 * Email the generated PDF to the operator (reviewRecipient) for approval before client delivery.
 *
 * Usage: node scripts/08-review-email.js [YYYY-MM]
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendForReview } from '../lib/mailer.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { clients } from '../config/clients.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();

const monthFormatted = new Date(`${monthLabel}-01`).toLocaleDateString('en-US', {
  month: 'long',
  year: 'numeric',
});

async function run() {
  console.log(`\nSending review emails ; ${monthFormatted}\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (!process.env.CLIENT_ID || c.id === process.env.CLIENT_ID));

  for (const client of active) {
    const pdfPath = path.join(
      __dirname, `../data/${client.id}/${monthLabel}/report.pdf`
    );

    if (!fs.existsSync(pdfPath)) {
      console.warn(`  ⚠ ${client.name}: no PDF found ; run script 07 first`);
      continue;
    }

    try {
      process.stdout.write(`  ${client.name}... `);
      await sendForReview(client, pdfPath, monthFormatted);
    } catch (err) {
      console.log(`✗`);
      console.error(`    ${err.message}`);
    }
  }

  console.log('\nDone.');
  console.log('\nReview PDFs sent. Once approved, run:');
  console.log(`  node scripts/09-deliver-report.js [client-id]   # single client`);
  console.log(`  node scripts/09-deliver-report.js               # all clients`);
}

run();
