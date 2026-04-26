/**
 * scripts/00-add-client.js
 * Interactive onboarding script ; add a new client to the system.
 *
 * Usage: node scripts/00-add-client.js
 *
 * Prompts for all required client fields, creates the data/assets folder structure,
 * initializes tasks.json, and prints the config entry to paste into config/clients.js.
 */

import readline from 'readline';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data');
const ASSETS_DIR = path.join(__dirname, '../assets');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

async function run() {
  console.log('\n=== Add New SEO Client ===\n');

  const id = await ask('Client ID (slug, e.g. acme-plumbing): ');
  const name = await ask('Client display name: ');
  const domain = await ask('Domain (e.g. acmeplumbing.com): ');
  const gscProperty = await ask('GSC property (e.g. sc-domain:acmeplumbing.com): ');
  const serviceAccountKey = await ask('Service account key path (default: ./keys/gsc-service-account.json): ') || './keys/gsc-service-account.json';
  const competitors = await ask('Competitor domains (comma-separated, or leave blank): ');
  const primaryColor = await ask('Primary brand color (hex, e.g. #000000): ') || '#000000';
  const accentColor = await ask('Accent brand color (hex, e.g. #FF0000): ') || '#FF0000';
  const reportRecipients = await ask('Client report email(s) (comma-separated): ');
  const reviewRecipient = await ask('Review recipient email (default: you@your-agency.com): ') || 'you@your-agency.com';
  const businessDescription = await ask('Business description (2-3 sentences: what they do, who they serve, core services/USP): ');
  console.log('Target keywords ; enter the keywords you want this site to rank for.');
  console.log('  Claude will supplement these monthly from competitor gaps and GSC data.');
  const targetKeywords = await ask('Target keywords (comma-separated, or leave blank): ');
  const ahrefsTargetCountry = await ask('Ahrefs target country (2-letter code, default: us): ') || 'us';
  const locationCode = await ask('DataForSEO location code (default 2840 = USA): ') || '2840';

  rl.close();

  // Create folder structure
  const dataDir = path.join(DATA_DIR, id);
  const assetsDir = path.join(ASSETS_DIR, id);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  console.log(`\n✓ Created data/${id}/`);
  console.log(`✓ Created assets/${id}/`);

  // Initialize tasks.json
  const tasksPath = path.join(dataDir, 'tasks.json');
  if (!fs.existsSync(tasksPath)) {
    fs.writeFileSync(tasksPath, JSON.stringify({ clientId: id, months: {} }, null, 2));
    console.log(`✓ Initialized data/${id}/tasks.json`);
  }

  // Print config entry
  const competitorsArr = competitors
    ? competitors.split(',').map((s) => `"${s.trim()}"`)
    : [];
  const recipientsArr = reportRecipients
    ? reportRecipients.split(',').map((s) => `"${s.trim()}"`)
    : [];
  const targetKwArr = targetKeywords
    ? targetKeywords.split(',').map((s) => `'${s.trim()}'`)
    : [];

  const configEntry = `  {
    id: '${id}',
    name: '${name}',
    domain: '${domain}',
    gscProperty: '${gscProperty}',
    serviceAccountKey: '${serviceAccountKey}',
    competitors: [${competitorsArr.join(', ')}],
    branding: {
      logo: './assets/${id}/logo.png',
      primaryColor: '${primaryColor}',
      accentColor: '${accentColor}',
    },
    reportRecipients: [${recipientsArr.join(', ')}],
    reviewRecipient: '${reviewRecipient}',
    businessDescription: '${businessDescription.replace(/'/g, "\\'")}',
    targetKeywords: [${targetKwArr.join(', ')}],
    ahrefsTargetCountry: '${ahrefsTargetCountry}',
    locationCode: ${locationCode},
    active: true,
  },`;

  console.log('\n=== Add this entry to config/clients.js ===\n');
  console.log(configEntry);
  console.log('\n=== Next steps ===');
  console.log(`1. Paste the above into config/clients.js (inside the clients array)`);
  console.log(`2. Add client logo → assets/${id}/logo.png`);
  console.log(`3. Add GSC service account key to keys/ if not already there`);
  console.log(`4. Run node scripts/orchestrator.js to generate the first report`);
}

run().catch((err) => {
  console.error(err);
  rl.close();
  process.exit(1);
});
