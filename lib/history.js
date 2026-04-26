/**
 * lib/history.js
 * Historical data tracking: keyword rank snapshots and GSC trends across months.
 *
 * Files:
 *   data/{clientId}/rank-history.json  ; per-keyword position snapshots by month
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data');

function historyPath(clientId) {
  return path.join(DATA_DIR, clientId, 'rank-history.json');
}

/**
 * Save a monthly keyword rank snapshot from GSC data.
 * Stores position, clicks, and impressions for all top queries.
 *
 * @param {string} clientId
 * @param {string} monthLabel - 'YYYY-MM'
 * @param {object} gscData    - from pullGSCData()
 */
export function saveRankSnapshot(clientId, monthLabel, gscData) {
  const fp = historyPath(clientId);
  const history = fs.existsSync(fp)
    ? JSON.parse(fs.readFileSync(fp, 'utf8'))
    : { clientId, months: {} };

  const snapshot = {};
  for (const q of gscData.current?.topQueries || []) {
    const kw = q.keys?.[0];
    if (kw) {
      snapshot[kw] = {
        position:    q.position != null ? Math.round(q.position * 10) / 10 : null,
        clicks:      q.clicks || 0,
        impressions: q.impressions || 0,
      };
    }
  }

  if (!history.months) history.months = {};
  history.months[monthLabel] = snapshot;

  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(history, null, 2));
}

/**
 * Get rank history for a list of keywords across all recorded months.
 * Only returns keywords that appear in at least one snapshot.
 *
 * @param {string}   clientId
 * @param {string[]} keywords  - target keywords to look up
 * @returns {Array} [{ keyword, history: [{ month, position, clicks, impressions }] }]
 */
export function getRankHistory(clientId, keywords = []) {
  const fp = historyPath(clientId);
  if (!fs.existsSync(fp)) return [];

  const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const sortedMonths = Object.keys(data.months || {}).sort();

  return keywords
    .map((kw) => {
      const history = sortedMonths
        .filter((m) => data.months[m]?.[kw] != null)
        .map((m) => ({ month: m, ...data.months[m][kw] }));
      return { keyword: kw, history };
    })
    .filter((k) => k.history.length > 0);
}

/**
 * Build GSC trend data from saved gsc.json files across all months.
 * Returns monthly summary stats sorted ascending by month.
 *
 * @param {string} clientId
 * @returns {Array} [{ month, clicks, impressions, ctr, position }]
 */
export function buildGSCTrends(clientId) {
  const clientDir = path.join(DATA_DIR, clientId);
  if (!fs.existsSync(clientDir)) return [];

  const months = fs.readdirSync(clientDir)
    .filter((d) => /^\d{4}-\d{2}$/.test(d))
    .sort();

  const trends = [];
  for (const month of months) {
    const gscPath = path.join(clientDir, month, 'gsc.json');
    if (!fs.existsSync(gscPath)) continue;
    try {
      const gsc = JSON.parse(fs.readFileSync(gscPath, 'utf8'));
      const s = gsc.current?.summary;
      if (s) {
        trends.push({
          month,
          clicks:      s.clicks || 0,
          impressions: s.impressions || 0,
          ctr:         s.ctr || 0,
          position:    s.position != null ? Math.round(s.position * 10) / 10 : null,
        });
      }
    } catch {
      // skip corrupt files
    }
  }

  return trends;
}
