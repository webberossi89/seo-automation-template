/**
 * lib/ahrefs.js
 * Ahrefs API v3 client.
 * Uses separate endpoints for DR, backlinks, keywords, and top pages.
 */

import 'dotenv/config';
import { withRetry } from './utils.js';

const API_KEY = process.env.AHREFS_API_KEY;
const BASE_URL = 'https://api.ahrefs.com/v3';

async function get(endpoint, params = {}) {
  return withRetry(async () => {
    const url = new URL(`${BASE_URL}/${endpoint}`);
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Ahrefs ${endpoint} → ${res.status}: ${text}`);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }, { label: `Ahrefs ${endpoint}` });
}

/**
 * Pull all Ahrefs data for a client.
 *
 * @param {object} clientConfig - from clients.js
 * @returns {object} { domainRating, organicTraffic, referringDomains, organicKeywords, topPages, keywordGaps }
 */
export async function pullAhrefsData(clientConfig) {
  const target = clientConfig.domain;
  const country = clientConfig.ahrefsTargetCountry || 'us';
  const today = new Date().toISOString().split('T')[0];

  // Domain Rating
  const drRes = await get('site-explorer/domain-rating', { target, date: today });

  // Backlinks stats (referring domains)
  const backlinksRes = await get('site-explorer/backlinks-stats', {
    target,
    mode: 'domain',
    date: today,
  });

  // Top organic keywords
  let organicKeywords = [];
  try {
    const kwRes = await get('site-explorer/organic-keywords', {
      target,
      country,
      date: today,
      limit: 50,
      select: 'keyword,volume,sum_traffic,keyword_difficulty,best_position',
    });
    organicKeywords = kwRes?.keywords || [];
  } catch (err) {
    console.warn(`  ⚠ organic-keywords: ${err.message}`);
  }

  // Top pages by organic traffic
  let topPages = [];
  try {
    const pagesRes = await get('site-explorer/top-pages', {
      target,
      country,
      date: today,
      limit: 10,
      select: 'url,sum_traffic,keywords',
    });
    topPages = pagesRes?.pages || [];
  } catch (err) {
    console.warn(`  ⚠ top-pages: ${err.message}`);
  }

  // Competitor position comparison ; pull competitor rankings for our keywords + target keywords.
  // The raw competitor keyword data also feeds the keywordGaps computation below, so we
  // keep the fetched arrays in scope outside the competitorComparison block.
  let competitorComparison = [];
  const competitorDataMap = {};
  if (clientConfig.competitors?.length) {
    await Promise.all(
      clientConfig.competitors.map(async (competitor) => {
        try {
          const res = await get('site-explorer/organic-keywords', {
            target: competitor,
            country,
            date: today,
            limit: 100,
            select: 'keyword,volume,keyword_difficulty,best_position',
          });
          competitorDataMap[competitor] = res?.keywords || [];
        } catch (err) {
          console.warn(`  ⚠ competitor keywords (${competitor}): ${err.message}`);
          competitorDataMap[competitor] = [];
        }
      })
    );
  }

  if (clientConfig.competitors?.length && (organicKeywords.length || clientConfig.targetKeywords?.length)) {
    const ourKeywordMap = {};
    for (const k of organicKeywords) {
      ourKeywordMap[k.keyword?.toLowerCase()] = k.best_position ?? k.position ?? null;
    }

    // Build comparison for keywords where at least one side ranks
    const allKeywords = new Set([
      ...Object.keys(ourKeywordMap),
      ...(clientConfig.targetKeywords || []).map((k) => k.toLowerCase()),
    ]);

    for (const kw of allKeywords) {
      const row = {
        keyword: kw,
        ourPosition: ourKeywordMap[kw] ?? null,
        competitors: clientConfig.competitors.map((comp) => {
          const match = competitorDataMap[comp]?.find(
            (k) => k.keyword?.toLowerCase() === kw
          );
          return { domain: comp, position: match?.best_position ?? null };
        }),
      };
      // Only include if at least one party ranks
      const anyRanks = row.ourPosition !== null || row.competitors.some((c) => c.position !== null);
      if (anyRanks) competitorComparison.push(row);
    }

    // Sort: rows where we rank first, then by our position ascending
    competitorComparison.sort((a, b) => {
      if (a.ourPosition !== null && b.ourPosition === null) return -1;
      if (a.ourPosition === null && b.ourPosition !== null) return 1;
      return (a.ourPosition ?? 999) - (b.ourPosition ?? 999);
    });

    competitorComparison = competitorComparison.slice(0, 20);
  }

  // Keyword gap analysis ; computed client-side from the competitor keyword
  // data above. Ahrefs v3 does not have a dedicated /site-explorer/keyword-gap
  // endpoint (that path returns 404), so we derive gaps: keywords where any
  // competitor ranks in the top 20 but our domain does not rank for them at all.
  // Sorted by max competitor position (best) then volume desc, trimmed to 20.
  let keywordGaps = [];
  if (clientConfig.competitors?.length) {
    const ourKeywordSet = new Set(
      organicKeywords.map((k) => k.keyword?.toLowerCase()).filter(Boolean)
    );
    const gapByKeyword = new Map();
    for (const [comp, keywords] of Object.entries(competitorDataMap)) {
      for (const k of keywords || []) {
        const kw = k.keyword?.toLowerCase();
        if (!kw || ourKeywordSet.has(kw)) continue;
        const pos = k.best_position ?? k.position;
        if (pos == null || pos > 20) continue;
        const existing = gapByKeyword.get(kw);
        if (!existing || pos < existing.bestCompetitorPos) {
          gapByKeyword.set(kw, {
            keyword: k.keyword,
            volume: k.volume ?? 0,
            keyword_difficulty: k.keyword_difficulty ?? null,
            bestCompetitorPos: pos,
            bestCompetitorDomain: comp,
          });
        }
      }
    }
    keywordGaps = [...gapByKeyword.values()]
      .sort((a, b) => (a.bestCompetitorPos - b.bestCompetitorPos) || (b.volume - a.volume))
      .slice(0, 20);
  }

  // Competitor Domain Ratings
  let competitorDRs = [];
  if (clientConfig.competitors?.length) {
    const drResults = await Promise.all(
      clientConfig.competitors.map(async (competitor) => {
        try {
          const res = await get('site-explorer/domain-rating', { target: competitor, date: today });
          return { domain: competitor, dr: res?.domain_rating?.domain_rating ?? null };
        } catch (err) {
          console.warn(`  ⚠ competitor DR (${competitor}): ${err.message}`);
          return { domain: competitor, dr: null };
        }
      })
    );
    competitorDRs = drResults;
  }

  return {
    domainRating: drRes?.domain_rating?.domain_rating ?? null,
    ahrefs_rank: drRes?.domain_rating?.ahrefs_rank ?? null,
    referringDomains: backlinksRes?.stats?.referring_domains ?? null,
    organicTraffic: organicKeywords.reduce((sum, k) => sum + (k.sum_traffic || 0), 0) || null,
    organicKeywords,
    topPages,
    keywordGaps,
    competitorComparison,
    competitorDRs,
  };
}
