/**
 * lib/indexing.js
 * URL submission for Google Indexing API and IndexNow (Bing/Yandex).
 *
 * Google Indexing API:
 *   - Reuses the same service account key as GSC
 *   - Scope: https://www.googleapis.com/auth/indexing
 *   - Rate limit: 200 URLs/day per project
 *   - One-time setup: enable "Indexing API" in Google Cloud Console for the project
 *
 * IndexNow:
 *   - Covers Bing, Yandex, Seznam, Naver
 *   - Requires a key file hosted at https://domain/[key].txt
 *   - No account needed ; just a key stored in client config
 *   - Rate limit: generous (10,000 URLs/day)
 */

import { google } from 'googleapis';
import https from 'https';

// ── Google Indexing API ────────────────────────────────────────────────────────

/**
 * Get an authenticated client for the Google Indexing API.
 */
async function getIndexingClient(keyFile) {
  const auth = new google.auth.GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/indexing'],
  });
  return auth.getClient();
}

/**
 * Submit a single URL to the Google Indexing API.
 *
 * @param {object} authClient  - from getIndexingClient()
 * @param {string} url         - full URL to submit
 * @param {'URL_UPDATED'|'URL_DELETED'} type
 * @returns {{ url, type, notifyTime }} on success
 */
async function submitToGoogle(authClient, url, type = 'URL_UPDATED') {
  const res = await authClient.request({
    url: 'https://indexing.googleapis.com/v3/urlNotifications:publish',
    method: 'POST',
    data: { url, type },
  });
  return res.data;
}

// ── IndexNow ──────────────────────────────────────────────────────────────────

/**
 * Submit a batch of URLs to IndexNow (covers Bing, Yandex, Seznam, Naver).
 *
 * @param {string}   host     - bare domain, e.g. 'example.com'
 * @param {string}   key      - IndexNow key (also the filename in public/)
 * @param {string[]} urls     - full URLs to submit
 * @returns {Promise<number>} HTTP status code (200 = accepted, 202 = queued)
 */
function submitToIndexNow(host, key, urls) {
  const body = JSON.stringify({
    host,
    key,
    keyLocation: `https://${host}/${key}.txt`,
    urlList: urls,
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.indexnow.org',
        path: '/indexnow',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => resolve(res.statusCode)
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Submit URLs to Google Indexing API and/or IndexNow for a client.
 *
 * @param {object}   clientConfig
 * @param {string[]} urls          - full URLs that were created or updated
 * @param {object}   [opts]
 * @param {boolean}  [opts.google=true]    - submit to Google Indexing API
 * @param {boolean}  [opts.indexNow=true]  - submit to IndexNow
 *
 * @returns {object} { googleResults, indexNowStatus, skipped }
 */
export async function submitUrls(clientConfig, urls, opts = {}) {
  const { google: doGoogle = true, indexNow: doIndexNow = true } = opts;

  if (!urls?.length) return { googleResults: [], indexNowStatus: null, skipped: true };

  const results = {
    googleResults:  [],
    indexNowStatus: null,
    skipped:        false,
  };

  // ── Google Indexing API ────────────────────────────────────────────────────
  if (doGoogle) {
    const keyFile = clientConfig.serviceAccountKey;
    if (!keyFile) {
      results.googleResults = [{ status: 'skipped', reason: 'No serviceAccountKey configured' }];
    } else {
      try {
        const authClient = await getIndexingClient(keyFile);
        for (const url of urls) {
          try {
            const data = await submitToGoogle(authClient, url);
            results.googleResults.push({ url, status: 'submitted', notifyTime: data.urlNotificationMetadata?.latestUpdate?.notifyTime });
          } catch (err) {
            const code = err?.response?.status;
            const msg  = err?.response?.data?.error?.message || err.message;
            // 429 = rate limit, 403 = API not enabled or permission denied
            results.googleResults.push({ url, status: 'error', code, error: msg });
          }
        }
      } catch (err) {
        results.googleResults = [{ status: 'auth_error', error: err.message }];
      }
    }
  }

  // ── IndexNow ───────────────────────────────────────────────────────────────
  if (doIndexNow) {
    const key = clientConfig.indexNow?.key;
    if (!key) {
      results.indexNowStatus = { status: 'skipped', reason: 'No indexNow.key configured' };
    } else {
      try {
        const statusCode = await submitToIndexNow(clientConfig.domain, key, urls);
        results.indexNowStatus = {
          status: statusCode === 200 || statusCode === 202 ? 'submitted' : 'error',
          statusCode,
          urlCount: urls.length,
        };
      } catch (err) {
        results.indexNowStatus = { status: 'error', error: err.message };
      }
    }
  }

  return results;
}
