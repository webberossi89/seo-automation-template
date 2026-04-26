/**
 * lib/gsc.js
 * Google Search Console API client.
 * Uses per-client service account JSON key files.
 * All pulls use calendar-month reporting windows vs a same-length prior window
 * (see getReportingRanges in lib/utils.js).
 */

import { google } from 'googleapis';
import { withRetry } from './utils.js';

/**
 * Get an authenticated GSC searchconsole client for a given service account key file.
 * Falls back to GSC_KEY_JSON env var when the key file doesn't exist (e.g. Railway).
 * @param {string} keyFile - path to service account JSON
 */
async function getClient(keyFile) {
  const authConfig = { scopes: ['https://www.googleapis.com/auth/webmasters.readonly'] };

  if (process.env.GSC_KEY_JSON) {
    authConfig.credentials = JSON.parse(process.env.GSC_KEY_JSON);
  } else {
    authConfig.keyFile = keyFile;
  }

  const auth = new google.auth.GoogleAuth(authConfig);
  const authClient = await auth.getClient();
  return google.searchconsole({ version: 'v1', auth: authClient });
}

/**
 * Run a single GSC searchanalytics query.
 */
async function query(sc, siteUrl, startDate, endDate, dimensions, rowLimit = 1000) {
  return withRetry(async () => {
    const res = await sc.searchanalytics.query({
      siteUrl,
      requestBody: { startDate, endDate, dimensions, rowLimit },
    });
    return res.data.rows || [];
  }, { label: `GSC query (${dimensions.join(',') || 'summary'})` });
}

/**
 * Pull all GSC data for one date window. Includes page-query pairs so the
 * analysis layer can detect query cannibalization (multiple pages ranking
 * for the same query).
 */
async function pullWindow(sc, site, startDate, endDate) {
  const [summaryRows, queryRows, pageRows, pageQueryRows] = await Promise.all([
    query(sc, site, startDate, endDate, [], 1),
    query(sc, site, startDate, endDate, ['query'], 25),
    query(sc, site, startDate, endDate, ['page'], 100),
    // Page+query pairs drive cannibalization + page-level decay detection.
    // Limit 500 catches the long-tail where cannibalization typically hides.
    query(sc, site, startDate, endDate, ['page', 'query'], 500),
  ]);

  const row = summaryRows[0] || {};
  const summary = {
    clicks: row.clicks || 0,
    impressions: row.impressions || 0,
    ctr: row.ctr || 0,
    position: row.position || 0,
  };

  return { summary, topQueries: queryRows, topPages: pageRows, pageQueryPairs: pageQueryRows };
}

/**
 * Pull GSC data for a client ; reporting-month window and a same-length prior window.
 *
 * @param {object} clientConfig - from clients.js (uses clientConfig.serviceAccountKey + gscProperty)
 * @param {object} ranges - { current, previous } from getReportingRanges()
 * @returns {object} { current, previous, quickWins, ranges }
 */
export async function pullGSCData(clientConfig, ranges) {
  const sc = await getClient(clientConfig.serviceAccountKey);
  const site = clientConfig.gscProperty;

  const [current, previous] = await Promise.all([
    pullWindow(sc, site, ranges.current.startDate, ranges.current.endDate),
    pullWindow(sc, site, ranges.previous.startDate, ranges.previous.endDate),
  ]);

  // Quick wins: positions 5–20 with meaningful impressions
  const quickWins = current.topQueries.filter((row) => {
    const pos = row.position || 99;
    return pos >= 5 && pos <= 20 && (row.impressions || 0) >= 50;
  });

  return { current, previous, quickWins, ranges };
}
