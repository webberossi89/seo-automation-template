/**
 * lib/serp-features.js
 * Tracks SERP features for a client's target keywords ; specifically whether
 * Google shows an AI Overview (formerly SGE) and which domains are cited.
 *
 * Google AI Overview is now present on 30-45% of informational queries in
 * competitive verticals. If a target keyword triggers an AI Overview and
 * the client isn't cited, a blue-link ranking on that term is worth far
 * less than it used to be. Tracking this monthly lets the pipeline
 * prioritize AI-citation work instead of chasing organic rank alone.
 *
 * Uses DataForSEO's /serp/google/organic/live/advanced endpoint which
 * returns the full SERP including AI Overview blocks, People Also Ask,
 * Featured Snippets, and organic results. ~$0.002 per request.
 *
 * Env:
 *   DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD (already required by lib/dataforseo.js)
 */

import { withRetry } from './utils.js';
import 'dotenv/config';

const BASE_URL = 'https://api.dataforseo.com/v3';
const MAX_KEYWORDS_PER_CLIENT = 30;

function authHeader() {
  const LOGIN = process.env.DATAFORSEO_LOGIN;
  const PASSWORD = process.env.DATAFORSEO_PASSWORD;
  return {
    Authorization: `Basic ${Buffer.from(`${LOGIN}:${PASSWORD}`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
}

async function querySerp(keyword, locationCode = 2840) {
  return withRetry(async () => {
    const res = await fetch(`${BASE_URL}/serp/google/organic/live/advanced`, {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify([{
        keyword,
        language_code: 'en',
        location_code: locationCode,
        device: 'desktop',
        depth: 20,
      }]),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`DataForSEO SERP ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  }, { label: `DataForSEO SERP "${keyword}"`, retries: 2 });
}

function parseFeatures(serpResponse, clientDomain) {
  const result = serpResponse?.tasks?.[0]?.result?.[0];
  if (!result) return null;

  const items = result.items || [];
  const clientHost = clientDomain.replace(/^www\./, '').toLowerCase();

  // AI Overview block ; DataForSEO returns it as type: "ai_overview"
  const aiOverview = items.find((i) => i.type === 'ai_overview');
  const aiCited = [];
  let aiCitesClient = false;
  if (aiOverview) {
    // Extract cited URLs from the AI Overview's references
    const refs = aiOverview.references || aiOverview.items || [];
    for (const ref of refs) {
      const url = ref.url || ref.source?.url;
      if (!url) continue;
      try {
        const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
        aiCited.push(host);
        if (host === clientHost || host.endsWith(`.${clientHost}`)) aiCitesClient = true;
      } catch {}
    }
  }

  // Featured Snippet
  const featuredSnippet = items.find((i) => i.type === 'featured_snippet');
  let featuredDomain = null;
  if (featuredSnippet?.domain) featuredDomain = featuredSnippet.domain.replace(/^www\./, '').toLowerCase();
  else if (featuredSnippet?.url) {
    try { featuredDomain = new URL(featuredSnippet.url).hostname.replace(/^www\./, '').toLowerCase(); } catch {}
  }

  // People Also Ask
  const paaBlock = items.find((i) => i.type === 'people_also_ask');
  const paaQuestions = (paaBlock?.items || []).map((q) => q.title).filter(Boolean).slice(0, 6);

  // Top 3 organic results
  const organic = items.filter((i) => i.type === 'organic').slice(0, 3);
  const topDomains = organic.map((o) => {
    try { return new URL(o.url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
  }).filter(Boolean);
  const clientInTop3 = topDomains.includes(clientHost);
  const clientPosition = organic.findIndex((o) => {
    try { return new URL(o.url).hostname.replace(/^www\./, '').toLowerCase() === clientHost; } catch { return false; }
  });

  return {
    hasAIOverview: !!aiOverview,
    aiCited: [...new Set(aiCited)],
    aiCitesClient,
    featuredSnippet: !!featuredSnippet,
    featuredSnippetDomain: featuredDomain,
    featuredSnippetIsClient: featuredDomain === clientHost,
    peopleAlsoAsk: paaQuestions,
    topDomains,
    clientInTop3,
    clientPosition: clientPosition >= 0 ? clientPosition + 1 : null,
  };
}

/**
 * Track SERP features for a client's target keywords.
 *
 * @param {object} clientConfig
 * @returns {object} serpFeaturesReport
 */
export async function trackSerpFeatures(clientConfig) {
  const keywords = (clientConfig.targetKeywords || []).slice(0, MAX_KEYWORDS_PER_CLIENT);
  if (!keywords.length) return { keywordCount: 0, results: [] };

  const locationCode = clientConfig.locationCode || 2840;
  const results = [];

  for (const keyword of keywords) {
    try {
      const response = await querySerp(keyword, locationCode);
      const features = parseFeatures(response, clientConfig.domain);
      results.push({ keyword, ...features });
    } catch (err) {
      results.push({ keyword, error: err.message });
    }
  }

  const ok = results.filter((r) => !r.error);
  const aiOverviewCount = ok.filter((r) => r.hasAIOverview).length;
  const aiCitingClient = ok.filter((r) => r.aiCitesClient).length;
  const featuredSnippetOpportunities = ok.filter((r) =>
    r.featuredSnippet && !r.featuredSnippetIsClient
  );
  const aiOverviewMissed = ok.filter((r) => r.hasAIOverview && !r.aiCitesClient);
  const topCompetitorDomains = {};
  for (const r of ok) {
    for (const host of r.topDomains || []) {
      topCompetitorDomains[host] = (topCompetitorDomains[host] || 0) + 1;
    }
  }
  const leadingCompetitors = Object.entries(topCompetitorDomains)
    .filter(([host]) => host !== clientConfig.domain.replace(/^www\./, ''))
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([host, count]) => ({ host, topThreeAppearances: count }));

  return {
    generatedAt: new Date().toISOString(),
    keywordCount: keywords.length,
    successCount: ok.length,
    aiOverviewCount,
    aiOverviewPresence: ok.length ? aiOverviewCount / ok.length : 0,
    aiCitingClient,
    aiOverviewMissed: aiOverviewMissed.map((r) => ({
      keyword: r.keyword,
      cited: r.aiCited.slice(0, 3),
    })),
    featuredSnippetOpportunities: featuredSnippetOpportunities.map((r) => ({
      keyword: r.keyword,
      currentHolder: r.featuredSnippetDomain,
    })),
    leadingCompetitors,
    results,
  };
}

/**
 * Format for the Claude analysis prompt.
 */
export function formatSerpFeaturesForPrompt(report) {
  if (!report || !report.keywordCount) return '\nSERP features: not tracked (no target keywords or DataForSEO unavailable).\n';
  const lines = [
    '',
    'SERP Feature Tracking (target keywords):',
    `  Keywords tracked: ${report.keywordCount}  |  Queries succeeded: ${report.successCount}`,
    `  AI Overviews present on ${report.aiOverviewCount}/${report.successCount} queries (${Math.round(report.aiOverviewPresence * 100)}%)`,
    `  AI Overviews citing client: ${report.aiCitingClient}/${report.aiOverviewCount || 0}`,
  ];
  if (report.aiOverviewMissed.length) {
    lines.push(`  Missed AI Overview citations (AI Overview present but client NOT cited):`);
    for (const m of report.aiOverviewMissed.slice(0, 8)) {
      lines.push(`    - "${m.keyword}" ; cited: ${m.cited.join(', ') || 'unknown'}`);
    }
  }
  if (report.featuredSnippetOpportunities.length) {
    lines.push(`  Featured snippet opportunities (currently held by competitors):`);
    for (const o of report.featuredSnippetOpportunities.slice(0, 6)) {
      lines.push(`    - "${o.keyword}" ; held by ${o.currentHolder}`);
    }
  }
  if (report.leadingCompetitors.length) {
    lines.push(`  Competitors in top 3 most often across target keywords:`);
    for (const c of report.leadingCompetitors) {
      lines.push(`    - ${c.host} (${c.topThreeAppearances}/${report.successCount} keywords)`);
    }
  }
  return lines.join('\n');
}
