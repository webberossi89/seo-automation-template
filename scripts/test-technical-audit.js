/**
 * scripts/test-technical-audit.js
 * One-shot smoke test for lib/technical-audit.js against a single client.
 * Usage: CLIENT_ID=example-client node scripts/test-technical-audit.js
 */

import 'dotenv/config';
import { runTechnicalAudit } from '../lib/technical-audit.js';
import { clients } from '../config/clients.js';

const clientId = process.env.CLIENT_ID || 'example-client';
const client = clients.find((c) => c.id === clientId);

if (!client) {
  console.error(`No client with id ${clientId}`);
  process.exit(1);
}

console.log(`\nRunning technical audit for ${client.name} (${client.domain})...\n`);

const t0 = Date.now();
const audit = await runTechnicalAudit(client);
const ms = Date.now() - t0;

console.log(`Sitemap URL: ${audit.sitemapUrl}`);
console.log(`Sitemap URLs found: ${audit.sitemapUrlCount}`);
console.log(`Pages audited: ${audit.pagesAudited}`);
console.log(`Redirects in sitemap: ${audit.sitemapRedirectCount}`);
console.log(`Total issues: ${audit.summary.totalIssues}`);
console.log(`  Errors: ${audit.summary.errorCount}`);
console.log(`  Warnings: ${audit.summary.warningCount}`);
console.log(`  Notices: ${audit.summary.noticeCount}`);
console.log(`\nIssues by kind:`);
for (const { kind, count } of audit.topIssues) {
  console.log(`  ${kind}: ${count}`);
}

if (audit.redirectsInSitemap.length > 0) {
  console.log(`\nSample sitemap redirects:`);
  for (const r of audit.redirectsInSitemap.slice(0, 5)) {
    console.log(`  ${r.from}  →  ${r.to}`);
  }
}

console.log(`\nCompleted in ${(ms / 1000).toFixed(1)}s`);
