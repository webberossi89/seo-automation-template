/**
 * scripts/00-auth-gbp.js
 * One-time OAuth2 flow to authorize the SEO system to access Google Business Profile.
 *
 * Run once per agency Google account:
 *   node scripts/00-auth-gbp.js
 *
 * Steps:
 *   1. Visit the printed URL in your browser
 *   2. Log in with the Google account that manages your GBP listings
 *   3. Approve the permission request
 *   4. You'll be redirected to localhost ; paste the full URL here
 *   5. The refresh token is printed ; add it to .env as GBP_REFRESH_TOKEN
 *
 * Required in .env before running:
 *   GBP_CLIENT_ID=...
 *   GBP_CLIENT_SECRET=...
 */

import 'dotenv/config';
import http from 'http';
import { getOAuthClient, SCOPES } from '../lib/gbp.js';

const PORT = 9876;

const auth = getOAuthClient();

const authUrl = auth.generateAuthUrl({
  access_type: 'offline',
  prompt: 'consent',       // force consent screen to always return refresh_token
  scope: SCOPES,
});

console.log('\nGoogle Business Profile ; OAuth Setup\n');
console.log('1. Open this URL in your browser:\n');
console.log(`   ${authUrl}\n`);
console.log('2. Log in with the Google account that manages GBP listings.');
console.log('3. Approve the permission request.');
console.log('4. You\'ll be redirected to localhost ; waiting...\n');

// Start a temporary local server to catch the redirect
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const code = url.searchParams.get('code');

  if (!code) {
    res.writeHead(400);
    res.end('Missing code parameter');
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h2>Auth successful ; check your terminal.</h2><p>You can close this tab.</p>');

  server.close();

  try {
    const { tokens } = await auth.getToken(code);
    console.log('✓ Authorization successful!\n');
    console.log('Add the following to your .env file:\n');
    console.log(`GBP_REFRESH_TOKEN=${tokens.refresh_token}\n`);
    console.log('Then configure each client in clients.js with:');
    console.log('  gbp: {');
    console.log("    locationName: 'accounts/ACCOUNT_ID/locations/LOCATION_ID'");
    console.log('  }\n');
    console.log('Find your account and location IDs by running:');
    console.log('  node scripts/00-list-gbp-locations.js\n');
  } catch (err) {
    console.error('✗ Token exchange failed:', err.message);
    process.exit(1);
  }
});

server.listen(PORT, () => {
  // Server is ready ; waiting for redirect
});
