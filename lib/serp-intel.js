/**
 * lib/serp-intel.js
 * Money-keyword SERP intelligence.
 *
 * Runs ONLY on a client's `moneyKeywords` list (not every target keyword). For
 * each money keyword + location pair, pulls the live top 10, classifies what
 * KIND of page is ranking (location page, service page, blog, guide, product,
 * directory, map_pack), compares against the client's existing site, and
 * flags architecture gaps.
 *
 * Primary source: Ahrefs `/v3/serp-overview/serp-overview` (entitled; cached).
 * Fallback: DataForSEO Google Organic SERP (live scrape) when Ahrefs returns
 * an empty `positions` array, which happens for ultra-low-volume hyperlocal
 * queries (e.g. "land clearing cocoa fl") that Ahrefs has not indexed.
 *
 * Output is written to data/{clientId}/{month}/serp-intel.json and consumed
 * by lib/analysis.js, which injects gap-driven tasks into the monthly task
 * list (e.g. "Create a Cocoa location page").
 *
 * Design notes:
 *  - For grid-level local-pack scans (service-area businesses where the map
 *    pack matters more than organic), this module defers to the Local Heatmap
 *    Tool. It is NOT a replacement for GBP work.
 *  - Scraping the top URLs for deep content analysis is intentionally out of
 *    scope. The page-type signal alone is enough to recommend architecture
 *    changes, and skipping the scrape keeps cost near zero per money keyword.
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withRetry } from './utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const AHREFS_API_KEY   = process.env.AHREFS_API_KEY;
const AHREFS_BASE      = 'https://api.ahrefs.com/v3';
const DFS_LOGIN        = process.env.DATAFORSEO_LOGIN;
const DFS_PASSWORD     = process.env.DATAFORSEO_PASSWORD;
const DFS_BASE         = 'https://api.dataforseo.com/v3';

// ─── Stage 1: fetch SERP (Ahrefs primary, DataForSEO fallback) ───────────

/**
 * Fetch top 10 organic results for a money keyword.
 * Tries Ahrefs first. If Ahrefs returns an empty positions array, falls back
 * to DataForSEO live Google Organic SERP. Empty Ahrefs results are common for
 * hyperlocal terms that are too low-volume to be in Ahrefs' index.
 */
export async function fetchSerp(keyword, { country = 'us', locationCode = 2840 } = {}) {
  const fromAhrefs = await fetchSerpAhrefs(keyword, country).catch((err) => {
    console.warn(`    Ahrefs SERP "${keyword}" failed: ${err.message}. Trying DataForSEO.`);
    return { results: [] };
  });

  if (fromAhrefs.results.length) {
    return { keyword, country, source: 'ahrefs', results: fromAhrefs.results };
  }

  if (!DFS_LOGIN || !DFS_PASSWORD) {
    return { keyword, country, source: 'ahrefs-empty', results: [] };
  }

  const fromDfs = await fetchSerpDataForSEO(keyword, locationCode).catch((err) => {
    console.warn(`    DataForSEO SERP "${keyword}" failed: ${err.message}`);
    return { results: [] };
  });

  return { keyword, country, source: fromDfs.results.length ? 'dataforseo' : 'both-empty', results: fromDfs.results };
}

async function fetchSerpAhrefs(keyword, country) {
  return withRetry(async () => {
    const url = new URL(`${AHREFS_BASE}/serp-overview/serp-overview`);
    url.searchParams.set('keyword', keyword);
    url.searchParams.set('country', country);
    url.searchParams.set('select', 'position,url,title');
    url.searchParams.set('limit', '10');

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${AHREFS_API_KEY}`, Accept: 'application/json' },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Ahrefs SERP ${res.status}: ${text}`);
    }
    const json = await res.json();
    const results = (json?.positions || []).map((r) => ({
      position: r.position,
      url: r.url,
      title: r.title,
      domain: hostFromUrl(r.url),
    }));
    return { results };
  }, { label: `Ahrefs SERP "${keyword}"` });
}

async function fetchSerpDataForSEO(keyword, locationCode) {
  return withRetry(async () => {
    const auth = Buffer.from(`${DFS_LOGIN}:${DFS_PASSWORD}`).toString('base64');
    const res = await fetch(`${DFS_BASE}/serp/google/organic/live/advanced`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{
        language_code: 'en',
        location_code: locationCode,
        keyword,
        depth: 10,
      }]),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`DataForSEO SERP ${res.status}: ${text}`);
    }
    const json = await res.json();
    if (json.status_code !== 20000) {
      throw new Error(`DataForSEO error: ${json.status_message}`);
    }
    const items = json?.tasks?.[0]?.result?.[0]?.items || [];
    const results = items
      .filter((it) => it.type === 'organic' || it.type === 'local_pack')
      .slice(0, 10)
      .map((it, idx) => ({
        position: it.rank_absolute ?? idx + 1,
        url: it.url || null,
        title: it.title || '',
        domain: hostFromUrl(it.url),
      }));
    return { results };
  }, { label: `DataForSEO SERP "${keyword}"` });
}

function hostFromUrl(url) {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch { return null; }
}

// ─── Stage 2: classify page type ─────────────────────────────────────────

/**
 * Classify a result's page type from its URL and title. No network calls.
 *
 * Returns one of:
 *   'map_pack'       ; null URL, Google Business Profile entry (local pack)
 *   'directory'      ; yelp, yellowpages, thumbtack, homeadvisor, etc.
 *   'home'           ; site root
 *   'location_page'  ; /locations/cocoa, /service-area/orlando
 *   'service_loc'    ; /land-clearing-cocoa-fl (service + city combined)
 *   'service_page'   ; /services/forestry-mulching
 *   'blog'           ; /blog/*, /news/*, /articles/*
 *   'guide'          ; /guides/*, /how-to/*, /resources/*
 *   'unknown'        ; fallback
 */
/**
 * @param {{ url: string|null, title?: string, targetCity?: string, targetService?: string }} args
 * The optional `targetCity` and `targetService` come from the money-keyword
 * entry and let the classifier catch city-specific pages that generic heuristics
 * would miss (e.g. `/cocoa/`, `/gunnison/`).
 */
export function classifyPageType({ url, title = '', targetCity = null, targetService = null }) {
  if (!url) return 'map_pack';

  let u;
  try { u = new URL(url); } catch { return 'unknown'; }
  const host = u.hostname.replace(/^www\./, '');
  const path = u.pathname.toLowerCase();

  const directories = [
    'yelp.com', 'yellowpages.com', 'thumbtack.com', 'homeadvisor.com',
    'angi.com', 'angieslist.com', 'bbb.org', 'bark.com', 'houzz.com',
    'nextdoor.com', 'mapquest.com', 'manta.com', 'porch.com', 'facebook.com',
    // Google properties: knowledge panel / maps / business profile / youtube
    // embeds appear in DataForSEO SERP results as google.com URLs. None are
    // competitor pages we should mirror.
    'google.com', 'maps.google.com', 'business.google.com', 'youtube.com',
    'reddit.com', 'quora.com', 'wikipedia.org',
  ];
  if (directories.some((d) => host === d || host.endsWith('.' + d))) return 'directory';

  if (path === '/' || path === '') return 'home';
  if (/^\/(blog|news|articles|posts)(\/|$)/.test(path)) return 'blog';
  if (/^\/(guides?|resources|learn|how-to)(\/|$)/.test(path)) return 'guide';
  if (/^\/(locations?|service-areas?|areas?-we-serve|cities)(\/|$)/.test(path)) return 'location_page';

  // Target-city-aware checks (runs before generic heuristics).
  if (targetCity) {
    const cityTok = targetCity.toLowerCase().replace(/[^a-z]/g, '');
    const hasCity = path.includes(cityTok);
    const hasService = targetService && path.includes(targetService.toLowerCase());
    if (hasCity && hasService) return 'service_loc';
    if (hasCity) {
      const segments = path.split('/').filter(Boolean);
      if (segments.length === 1) return 'location_page';
      if (/-(cocoa|ocala|orlando|cocoa-fl|ocala-fl|orlando-fl)/.test(path) || /(cocoa|ocala|orlando)-/.test(path)) {
        return 'service_loc';
      }
      return 'service_loc';
    }
  }

  // Generic: two-letter state suffix on a short path
  if (/-(fl|ga|al|tx|ca|ny|nc|sc|va|pa|oh|mi|il|az|co|wa|or)(\/|$)/.test(path)
      && path.split('/').filter(Boolean).length <= 2) return 'location_page';

  // Common FL city tokens (expanded list)
  const flCities = /(cocoa|ocala|orlando|tampa|jacksonville|miami|tallahassee|melbourne|kissimmee|lakeland|sanford|deltona|daytona|gainesville|palm-bay|titusville|altamonte|apopka|winter-park|winter-garden|clermont|leesburg|eustis|mount-dora|deland|port-orange|ormond|palm-coast|st-augustine)/;
  if (flCities.test(path)) return 'service_loc';

  if (/^\/(services?|what-we-do)(\/|$)/.test(path)) return 'service_page';

  return 'unknown';
}

// ─── Stage 3: client page-type inventory ─────────────────────────────────

/**
 * Inventory the client's existing pages so the gap detector doesn't flag a
 * page that already exists. Three input sources, any combination:
 *   - `inventoryUrls`: array of URLs provided by caller (preferred for
 *     manual pipeline, which has already walked the sitemap in-memory)
 *   - `contentJsonPath`: output of 03b-fetch-content.js (auto pipeline, ~8 pages)
 *   - `sitemapJsonPath`: optional full sitemap dump
 * If none are available, returns empty sets (everything will be flagged).
 */
export function inventoryClientPages(clientConfig, { contentJsonPath, sitemapJsonPath, inventoryUrls = [] } = {}) {
  const hasLocationPages = new Set();
  const hasServiceLocationPages = new Set();
  const allPaths = [];

  const absorb = (url, title = '') => {
    if (!url) return;
    allPaths.push(url);
    const type = classifyPageType({ url, title });
    const cityMatch = url.toLowerCase().match(/[-/](cocoa|ocala|orlando|tampa|jacksonville|miami|tallahassee|melbourne|kissimmee|lakeland|sanford|deltona|daytona|gainesville|titusville|apopka|clermont|leesburg|eustis|deland|port-orange|ormond|palm-coast|st-augustine)(\/|-|$)/);
    const city = cityMatch?.[1];
    if (type === 'location_page' && city) hasLocationPages.add(city);
    if (type === 'service_loc' && city) hasServiceLocationPages.add(city);
  };

  for (const u of inventoryUrls) absorb(typeof u === 'string' ? u : (u.url || u.finalUrl || u.loc));

  for (const fp of [contentJsonPath, sitemapJsonPath]) {
    if (!fp || !fs.existsSync(fp)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const pages = data.pages || data.urls || [];
      for (const p of pages) absorb(typeof p === 'string' ? p : (p.url || p.loc), p.title);
    } catch { /* ignore parse errors */ }
  }

  return { hasLocationPages, hasServiceLocationPages, allPaths };
}

// ─── Stage 4: gap synthesis ──────────────────────────────────────────────

/**
 * Given a SERP + the client's page inventory, return a structured gap report.
 * The `recommendedTask` field is what gets injected into the monthly task list.
 */
export function detectGap({ serp, clientConfig, moneyKeyword, clientInventory }) {
  if (!serp?.results?.length) {
    return {
      keyword: moneyKeyword.keyword,
      source: serp?.source || 'unknown',
      clientRanking: null,
      topPattern: 'unknown',
      topCompetitor: null,
      gap: { type: 'no_data', detail: 'SERP returned no results.' },
      recommendedTask: null,
    };
  }

  const clientHost = clientConfig.domain?.replace(/^www\./, '');
  const annotated = serp.results.map((r) => ({
    ...r,
    pageType: classifyPageType({
      url: r.url,
      title: r.title,
      targetCity: moneyKeyword.city,
      targetService: moneyKeyword.service,
    }),
    isClient: r.domain && r.domain === clientHost,
  }));

  const clientRow = annotated.find((r) => r.isClient);
  const clientRanking = clientRow?.position ?? null;

  const typeCounts = {};
  for (const r of annotated) {
    if (r.pageType === 'directory' || r.pageType === 'map_pack') continue;
    typeCounts[r.pageType] = (typeCounts[r.pageType] || 0) + 1;
  }
  const topPattern = Object.entries(typeCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'mixed';

  const topCompetitorRow = annotated.find(
    (r) => !r.isClient && r.pageType !== 'directory' && r.pageType !== 'map_pack' && r.url
  );
  const topCompetitor = topCompetitorRow ? {
    domain: topCompetitorRow.domain,
    url: topCompetitorRow.url,
    pageType: topCompetitorRow.pageType,
    position: topCompetitorRow.position,
  } : null;

  let gap = { type: 'none', detail: 'Client already ranks in top 10.' };
  let recommendedTask = null;

  const city = moneyKeyword.city?.toLowerCase();
  const service = moneyKeyword.service;
  const hasClientCityPage = city
    ? (clientInventory.hasLocationPages.has(city) || clientInventory.hasServiceLocationPages.has(city))
    : false;

  // First location-type competitor, in SERP rank order. This is the reference
  // for "they have a page for this city, we don't" recommendations.
  const locationCompetitor = annotated.find(
    (r) => !r.isClient && (r.pageType === 'location_page' || r.pageType === 'service_loc')
  );

  if (clientRanking === null || clientRanking > 10) {
    if (locationCompetitor && city && !hasClientCityPage) {
      // Rule: if ANY city-specific page ranks in top 10 and client has none,
      // flag it regardless of whether it's the plurality pattern. Small-town
      // SERPs are frequently a mix of homepages + 1-2 location pages, and
      // matching architecture is nearly always the right move.
      const pageType = locationCompetitor.pageType;
      gap = {
        type: pageType === 'service_loc' ? 'missing_service_loc' : 'missing_location_page',
        detail: `${locationCompetitor.domain} ranks #${locationCompetitor.position} for "${moneyKeyword.keyword}" with a ${pageType === 'service_loc' ? 'service+city page' : 'location page'} (${locationCompetitor.url}). Client has no page for ${city}.`,
      };
      const slug = pageType === 'service_loc' && service
        ? `/${service}-${city}-fl`
        : `/locations/${city}`;
      recommendedTask = `Build ${slug} targeting "${moneyKeyword.keyword}". Mirror the architecture at ${locationCompetitor.url} (#${locationCompetitor.position} in SERP).`;
    } else if (topPattern === 'blog' || topPattern === 'guide') {
      gap = {
        type: 'content_depth',
        detail: `Top 10 for "${moneyKeyword.keyword}" is informational (blogs/guides), not service pages.`,
      };
      recommendedTask = `Write a long-form guide for "${moneyKeyword.keyword}" matching the depth of ${topCompetitor?.domain || 'the top result'}.`;
    } else if (topPattern === 'service_page') {
      gap = {
        type: 'missing_service_page',
        detail: `Top 10 is dominated by service pages; client may be missing a dedicated one for this service.`,
      };
      recommendedTask = `Audit or build a dedicated service page for "${moneyKeyword.keyword}" modeled on ${topCompetitor?.domain || 'top competitors'}.`;
    } else if (topPattern === 'home' && city && !hasClientCityPage) {
      // SERP is dominated by small-business homepages with no city-specific
      // pages. This is a low-authority, winnable SERP: a dedicated city page
      // will usually outrank full-site homes for city-specific queries.
      gap = {
        type: 'winnable_with_city_page',
        detail: `Top 10 is mostly local-business homepages, no location pages. A dedicated ${city} page should outperform generic homes for "${moneyKeyword.keyword}".`,
      };
      const slug = service ? `/${service}-${city}-fl` : `/locations/${city}`;
      recommendedTask = `Build ${slug} targeting "${moneyKeyword.keyword}". SERP lacks location-specific pages; this is a low-authority opportunity.`;
    } else {
      gap = {
        type: 'mixed_or_authority',
        detail: `Top 10 pattern is mixed (${Object.keys(typeCounts).join(', ') || 'none'}). Likely an authority/links gap, not architecture.`,
      };
      recommendedTask = `Backlink push for "${moneyKeyword.keyword}". Architecture of top competitors is mixed; content alone likely will not move this.`;
    }
  }

  return {
    keyword: moneyKeyword.keyword,
    source: serp.source,
    clientRanking,
    topPattern,
    topCompetitor,
    gap,
    recommendedTask,
  };
}

// ─── Stage 5: orchestrate ────────────────────────────────────────────────

export async function runSerpIntel(clientConfig, { monthLabel, inventoryUrls = [] } = {}) {
  const money = clientConfig.moneyKeywords || [];
  if (!money.length) return { gaps: [], skipped: 'no moneyKeywords configured' };

  const country = clientConfig.ahrefsTargetCountry || 'us';
  const locationCode = clientConfig.locationCode || 2840;

  const clientInventory = inventoryClientPages(clientConfig, {
    inventoryUrls,
    contentJsonPath: monthLabel ? path.join(__dirname, `../data/${clientConfig.id}/${monthLabel}/content.json`) : undefined,
    sitemapJsonPath: monthLabel ? path.join(__dirname, `../data/${clientConfig.id}/${monthLabel}/sitemap.json`) : undefined,
  });

  const gaps = [];
  for (const mk of money) {
    try {
      const serp = await fetchSerp(mk.keyword, { country, locationCode });
      gaps.push(detectGap({ serp, clientConfig, moneyKeyword: mk, clientInventory }));
    } catch (err) {
      console.warn(`    SERP intel "${mk.keyword}" failed: ${err.message}`);
      gaps.push({ keyword: mk.keyword, error: err.message });
    }
  }

  const actionableGaps = gaps.filter((g) => g.gap && g.gap.type !== 'none' && g.gap.type !== 'no_data');
  return { gaps, actionableGapCount: actionableGaps.length, ranAt: new Date().toISOString() };
}

// ─── Stage 6: task injection helper ──────────────────────────────────────

/**
 * Convert a serp-intel report's actionable gaps into task list entries in
 * the shape 04-analyze.js produces ({ task, rationale, priority }). Called
 * from lib/analysis.js after the Claude-generated taskList is parsed.
 */
export function gapsToTasks(serpIntel) {
  if (!serpIntel?.gaps?.length) return [];
  return serpIntel.gaps
    .filter((g) => g.recommendedTask && g.gap?.type !== 'none' && g.gap?.type !== 'no_data')
    .map((g) => ({
      task: g.recommendedTask,
      rationale: `Money keyword "${g.keyword}": ${g.gap.detail}${g.topCompetitor ? ` Top competitor ${g.topCompetitor.domain} at position ${g.topCompetitor.position}.` : ''}`,
      priority: 'high',
      source: 'serp-intel',
    }));
}
