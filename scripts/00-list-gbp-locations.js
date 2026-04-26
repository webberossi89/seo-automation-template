/**
 * scripts/00-list-gbp-locations.js
 * List all GBP accounts and locations accessible to the authorized Google account.
 * Run after completing 00-auth-gbp.js to find your account/location IDs.
 *
 * Usage: node scripts/00-list-gbp-locations.js
 */

import 'dotenv/config';
import { google } from 'googleapis';
import { getOAuthClient } from '../lib/gbp.js';

const auth = getOAuthClient();
auth.setCredentials({ refresh_token: process.env.GBP_REFRESH_TOKEN });

async function run() {
  console.log('\nGoogle Business Profile ; Accounts & Locations\n');

  const accountMgmt = google.mybusinessaccountmanagement({ version: 'v1', auth });

  let accounts;
  try {
    const res = await accountMgmt.accounts.list();
    accounts = res.data?.accounts || [];
  } catch (err) {
    console.error('✗ Could not list accounts:', err.message);
    console.error('  Make sure GBP_REFRESH_TOKEN is set and the API is enabled.');
    process.exit(1);
  }

  if (!accounts.length) {
    console.log('No GBP accounts found for this Google account.');
    console.log('Make sure you logged in with the correct Google account during auth.');
    return;
  }

  const infoApi = google.mybusinessbusinessinformation({ version: 'v1', auth });

  for (const account of accounts) {
    console.log(`Account: ${account.accountName}`);
    console.log(`  ID: ${account.name}\n`);

    try {
      const locsRes = await infoApi.accounts.locations.list({
        parent: account.name,
        readMask: 'name,title',
      });
      const locations = locsRes.data?.locations || [];
      if (!locations.length) {
        console.log('  No locations found.\n');
        continue;
      }
      for (const loc of locations) {
        console.log(`  Location: ${loc.title}`);
        console.log(`    locationName: '${account.name}/${loc.name}'\n`);
      }
    } catch (err) {
      console.warn(`  ⚠ Could not list locations: ${err.message}`);
    }
  }

  console.log('\nCopy the locationName value into clients.js:');
  console.log('  gbp: {');
  console.log("    locationName: 'accounts/123.../locations/456...'");
  console.log('  }');
  console.log('\nDone.\n');
}

run().catch((err) => { console.error(err); process.exit(1); });
