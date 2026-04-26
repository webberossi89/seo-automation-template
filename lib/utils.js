/**
 * lib/utils.js
 * Shared utility functions.
 */

/**
 * Returns current and previous date windows for GSC pulls, based on whole
 * calendar months. The current window is the full reporting month; the
 * previous window has the same number of days and ends the day before the
 * reporting month starts.
 *
 * Example: monthLabel='2026-04' (April report)
 *   → reporting period = March 2026 (31 days)
 *   → current  = 2026-03-01 .. 2026-03-31
 *   → previous = 2026-01-29 .. 2026-02-28  (31 days, ending Feb 28)
 *
 * Handles variable month lengths (28/29/30/31) and leap years via UTC Date
 * arithmetic.
 *
 * @param {string} monthLabel - 'YYYY-MM' report month (e.g. '2026-04' → reporting period is March)
 * @returns {{
 *   current:  { startDate: string, endDate: string },
 *   previous: { startDate: string, endDate: string }
 * }}
 */
export function getReportingRanges(monthLabel) {
  const fmt = (d) => d.toISOString().split('T')[0];

  const [y, m] = monthLabel.split('-').map(Number);
  // Reporting period is the month BEFORE the report month label.
  // m is 1-based (1..12); JS month index for reporting month = m - 2.
  // Date.UTC handles negative month indices correctly (rolls into prior year).
  const reportingMonthIdx = m - 2;

  const currentStart = new Date(Date.UTC(y, reportingMonthIdx, 1));
  // Day 0 of (reportingMonthIdx + 1) = last day of reportingMonthIdx
  const currentEnd = new Date(Date.UTC(y, reportingMonthIdx + 1, 0));

  const msPerDay = 24 * 60 * 60 * 1000;
  const daysInCurrent = Math.round((currentEnd - currentStart) / msPerDay) + 1;

  const prevEnd = new Date(currentStart);
  prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
  const prevStart = new Date(prevEnd);
  prevStart.setUTCDate(prevStart.getUTCDate() - (daysInCurrent - 1));

  return {
    current: { startDate: fmt(currentStart), endDate: fmt(currentEnd) },
    previous: { startDate: fmt(prevStart), endDate: fmt(prevEnd) },
  };
}

/**
 * Returns the number of whole days between two YYYY-MM-DD dates, inclusive
 * of both endpoints. E.g. daysBetween('2026-03-01', '2026-03-31') === 31.
 */
export function daysBetween(startDate, endDate) {
  const msPerDay = 24 * 60 * 60 * 1000;
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  return Math.round((end - start) / msPerDay) + 1;
}

/**
 * Returns the current month label in YYYY-MM format.
 */
export function getCurrentMonthLabel() {
  return new Date().toISOString().slice(0, 7);
}

/**
 * Returns the prior month label in YYYY-MM format.
 */
export function getPriorMonthLabel() {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 7);
}

/**
 * Retry an async function with exponential backoff.
 * @param {Function} fn - async function to retry
 * @param {object} opts
 * @param {number} opts.retries - max attempts (default: 3)
 * @param {number} opts.baseDelay - initial delay in ms (default: 2000)
 * @param {string} opts.label - label for logging
 * @returns {Promise<*>}
 */
export async function withRetry(fn, { retries = 3, baseDelay = 2000, label = 'API call' } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.response?.status || err?.status;
      const isRetryable = !status || status === 429 || status >= 500;

      if (!isRetryable || attempt === retries) throw err;

      const delay = baseDelay * Math.pow(2, attempt - 1);
      console.warn(`  ⚠ ${label} failed (attempt ${attempt}/${retries}): ${err.message} ; retrying in ${delay / 1000}s`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/**
 * Format a number with commas.
 */
export function formatNumber(n) {
  return Number(n || 0).toLocaleString('en-US');
}

/**
 * Format a decimal as a percentage string.
 */
export function formatPct(n, decimals = 1) {
  return `${(Number(n || 0) * 100).toFixed(decimals)}%`;
}

/**
 * Format a position number to 1 decimal place.
 */
export function formatPos(n) {
  return Number(n || 0).toFixed(1);
}

/**
 * Compute delta between two numbers as a signed string with arrow.
 * e.g. +142 ↑ or -23 ↓
 */
export function delta(current, prior) {
  const diff = Number(current || 0) - Number(prior || 0);
  const sign = diff >= 0 ? '+' : '';
  const arrow = diff >= 0 ? '↑' : '↓';
  return `${sign}${diff.toLocaleString('en-US')} ${arrow}`;
}

/**
 * Compute % change between two numbers as a signed string.
 */
export function pctChange(current, prior) {
  if (!prior) return 'N/A';
  const change = ((current - prior) / prior) * 100;
  const sign = change >= 0 ? '+' : '';
  return `${sign}${change.toFixed(1)}%`;
}
