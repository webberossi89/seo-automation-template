/**
 * lib/dataforseo.js
 * DataForSEO API client ; used exclusively for monthly site crawl / technical audit.
 * Pay-per-use. Only runs once per client per month.
 */

import 'dotenv/config';
import { withRetry } from './utils.js';

const LOGIN = process.env.DATAFORSEO_LOGIN;
const PASSWORD = process.env.DATAFORSEO_PASSWORD;
const BASE_URL = 'https://api.dataforseo.com/v3';

function authHeader() {
  return {
    Authorization: `Basic ${Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
}

async function post(endpoint, body) {
  return withRetry(async () => {
    const res = await fetch(`${BASE_URL}/${endpoint}`, {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`DataForSEO ${endpoint} → ${res.status}: ${text}`);
      err.status = res.status;
      throw err;
    }

    const json = await res.json();
    if (json.status_code !== 20000) {
      throw new Error(`DataForSEO error: ${json.status_message}`);
    }
    return json;
  }, { label: `DataForSEO ${endpoint}` });
}

/**
 * Run a full On-Page site crawl and return structured technical audit findings.
 * Polls until complete (up to 5 min).
 *
 * @param {object} clientConfig - from clients.js
 * @returns {object} { taskId, crawlSummary, brokenLinks, missingMeta, redirectChains, thinContent }
 */
export async function runTechnicalCrawl(clientConfig) {
  const target = clientConfig.domain;

  // Initiate crawl
  const taskRes = await post('on_page/task_post', [
    {
      target,
      max_crawl_pages: 100,
      load_resources: true,
      enable_javascript: false,
      store_raw_html: false,
      check_spell: false,
    },
  ]);

  const taskId = taskRes?.tasks?.[0]?.id;
  if (!taskId) throw new Error('DataForSEO crawl task did not return a task ID');

  console.log(`    Crawl started (task: ${taskId}) ; polling...`);

  // Poll for completion (up to 5 min, 15s intervals)
  let crawlData = null;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 15000));
    const statusRes = await post('on_page/summary', [{ id: taskId }]);
    const status = statusRes?.tasks?.[0]?.result?.[0];

    if (status?.crawl_progress === 'finished') {
      crawlData = status;
      break;
    }
    console.log(`    Crawl progress: ${status?.crawl_progress || 'pending'} (${i + 1}/20)`);
  }

  if (!crawlData) throw new Error('DataForSEO crawl timed out after 5 minutes');

  // Pull ALL crawled pages (not just ones with resource errors). The old code
  // filtered to `resource_errors.error_type exists` which silently hid pages
  // with missing meta / thin content / broken status codes that had no resource
  // errors, making the entire technical audit section of the report look empty.
  // Client-side filtering below is cheap and catches everything.
  const pagesRes = await post('on_page/pages', [
    { id: taskId, limit: 100 },
  ]);

  const pages = pagesRes?.tasks?.[0]?.result?.[0]?.items || [];

  const brokenLinks = pages.filter((p) => p.status_code >= 400);
  const missingMeta = pages.filter((p) => !p.meta?.title || !p.meta?.description);
  const redirectChains = pages.filter((p) => (p.redirect_count || 0) > 1);
  const thinContent = pages.filter((p) => (p.content?.plain_text_word_count || 0) < 300);

  // DataForSEO's on_page/summary puts the crawl counts under a nested
  // `crawl_status` object, not at the top level of result[0]. The old code
  // read crawlData.pages_crawled directly which was always undefined on the
  // production plan, producing "undefined pages" / "0 pages" in logs. Walk
  // through every likely location so this is robust across plans and
  // response-shape variations.
  const cs = crawlData.crawl_status || {};
  const crawledPages =
    cs.pages_crawled ??
    crawlData.pages_crawled ??
    crawlData.crawled_pages ??
    pages.length;
  const totalPages =
    cs.pages_in_queue != null ? cs.pages_in_queue + (cs.pages_crawled ?? 0)
      : (crawlData.pages_count ?? cs.max_crawl_pages ?? crawledPages);

  return {
    taskId,
    crawlSummary: {
      totalPages,
      crawledPages,
      brokenCount: brokenLinks.length,
      missingMetaCount: missingMeta.length,
      redirectChainCount: redirectChains.length,
      thinContentCount: thinContent.length,
    },
    brokenLinks: brokenLinks.slice(0, 10).map((p) => ({
      url: p.url,
      statusCode: p.status_code,
    })),
    missingMeta: missingMeta.slice(0, 10).map((p) => ({
      url: p.url,
      missingTitle: !p.meta?.title,
      missingDescription: !p.meta?.description,
    })),
    redirectChains: redirectChains.slice(0, 10).map((p) => ({
      url: p.url,
      redirectCount: p.redirect_count,
    })),
    thinContent: thinContent.slice(0, 10).map((p) => ({
      url: p.url,
      wordCount: p.content?.plain_text_word_count || 0,
    })),
  };
}
