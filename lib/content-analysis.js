/**
 * lib/content-analysis.js
 * Derives page-level SEO insights from GSC data that the raw summary doesn't
 * surface. Two signals drive ranking decay / capped ranking that the
 * pipeline was previously blind to:
 *
 *   1. Content decay ; a page that got traffic last month is losing it this
 *      month. Without refresh, the page continues to slide in rankings and
 *      eventually drops out. Identifying decay early is cheaper than writing
 *      new content to replace lost traffic.
 *
 *   2. Query cannibalization ; two or more pages ranking for the same query
 *      split the authority signal, capping each at a worse position than one
 *      authoritative page would achieve. Consolidating or differentiating
 *      them unlocks ranking.
 *
 * Both detections run purely on GSC data (current + previous window) and emit
 * structured arrays that feed lib/analysis.js's task-generation prompt.
 */

// Minimum activity thresholds ; avoids noise from low-impression pages
const DECAY_MIN_PRIOR_IMPRESSIONS = 100;
const DECAY_MIN_DROP_PCT = 20;      // impressions or clicks drop by at least this %
const CANNIBAL_MIN_IMPRESSIONS  = 30; // query-page pair needs this much activity to count
const CANNIBAL_MIN_PAGES        = 2;  // need 2+ pages ranking for the same query
const CANNIBAL_MAX_PAGES_SHOWN  = 5;  // cap detail per query in the prompt

function pathFromUrl(u) {
  try {
    return new URL(u).pathname.replace(/\/$/, '') || '/';
  } catch {
    return u;
  }
}

/**
 * Match current and prior topPages by URL and compute the delta.
 * Flags pages that dropped at least DECAY_MIN_DROP_PCT on impressions OR clicks.
 */
export function detectContentDecay(gscData) {
  const current  = gscData?.current?.topPages  || [];
  const previous = gscData?.previous?.topPages || [];
  if (!current.length || !previous.length) return [];

  const priorByUrl = new Map(previous.map((p) => [p.keys?.[0], p]));
  const decaying = [];

  for (const page of current) {
    const url = page.keys?.[0];
    if (!url) continue;
    const prior = priorByUrl.get(url);
    if (!prior) continue;

    const priorImpressions = prior.impressions || 0;
    if (priorImpressions < DECAY_MIN_PRIOR_IMPRESSIONS) continue;

    const curImpressions = page.impressions || 0;
    const curClicks = page.clicks || 0;
    const priorClicks = prior.clicks || 0;

    const impressionDropPct = priorImpressions > 0
      ? ((priorImpressions - curImpressions) / priorImpressions) * 100
      : 0;
    const clickDropPct = priorClicks > 0
      ? ((priorClicks - curClicks) / priorClicks) * 100
      : 0;

    if (impressionDropPct < DECAY_MIN_DROP_PCT && clickDropPct < DECAY_MIN_DROP_PCT) continue;

    decaying.push({
      url,
      path: pathFromUrl(url),
      impressions: { prior: priorImpressions, current: curImpressions, dropPct: Math.round(impressionDropPct) },
      clicks:      { prior: priorClicks, current: curClicks, dropPct: Math.round(clickDropPct) },
      position:    { prior: prior.position || null, current: page.position || null },
      severity:    impressionDropPct >= 50 || clickDropPct >= 50 ? 'high' : 'medium',
    });
  }

  return decaying.sort((a, b) => (b.impressions.prior - a.impressions.prior));
}

/**
 * Group page-query pairs by query, flag queries where 2+ pages rank in
 * meaningful volume. Consolidation opportunities are queries where the top
 * two pages have similar impression counts (not one dominant page).
 */
export function detectCannibalization(gscData) {
  const pairs = gscData?.current?.pageQueryPairs || [];
  if (!pairs.length) return [];

  // Group by query
  const queryMap = new Map();
  for (const pair of pairs) {
    const page = pair.keys?.[0];
    const q    = pair.keys?.[1];
    if (!page || !q) continue;
    if ((pair.impressions || 0) < CANNIBAL_MIN_IMPRESSIONS) continue;

    if (!queryMap.has(q)) queryMap.set(q, []);
    queryMap.get(q).push({
      page,
      path: pathFromUrl(page),
      impressions: pair.impressions || 0,
      clicks: pair.clicks || 0,
      position: pair.position || 0,
    });
  }

  const cannibals = [];
  for (const [query, pages] of queryMap.entries()) {
    if (pages.length < CANNIBAL_MIN_PAGES) continue;

    pages.sort((a, b) => b.impressions - a.impressions);
    const top = pages[0];
    const second = pages[1];
    const ratio = top.impressions > 0 ? second.impressions / top.impressions : 0;

    // "Split" cases ; two or more pages with meaningful impression share
    // Ratio >= 0.25 means the second page has at least a quarter of the top's traffic
    // ; that's a real split rather than a long-tail artifact.
    if (ratio < 0.25) continue;

    cannibals.push({
      query,
      totalPages: pages.length,
      severity: ratio >= 0.6 ? 'high' : 'medium',
      pages: pages.slice(0, CANNIBAL_MAX_PAGES_SHOWN).map((p) => ({
        path: p.path,
        impressions: p.impressions,
        position: Math.round(p.position * 10) / 10,
      })),
      recommendedAction: ratio >= 0.8
        ? 'consolidate'  // Near-equal pages → merge into one canonical
        : 'differentiate', // One is stronger → make the weaker one target a different intent
    });
  }

  return cannibals.sort((a, b) => {
    // Highest-impact cannibalization first (by total impressions across the split)
    const aImpr = a.pages.reduce((s, p) => s + p.impressions, 0);
    const bImpr = b.pages.reduce((s, p) => s + p.impressions, 0);
    return bImpr - aImpr;
  });
}

/**
 * Format both detections as a block the Claude analysis prompt can consume.
 */
export function formatContentInsightsForPrompt({ decaying = [], cannibals = [] }) {
  const lines = ['', 'Content Health Signals:'];

  if (decaying.length) {
    lines.push(`  Decaying pages (>=${DECAY_MIN_DROP_PCT}% drop MoM on impressions or clicks, with >=${DECAY_MIN_PRIOR_IMPRESSIONS} prior impressions): ${decaying.length}`);
    for (const d of decaying.slice(0, 8)) {
      lines.push(`    - ${d.path} [${d.severity}] impressions ${d.impressions.prior}→${d.impressions.current} (-${d.impressions.dropPct}%), clicks ${d.clicks.prior}→${d.clicks.current}, pos ${d.position.prior?.toFixed(1) ?? ';'}→${d.position.current?.toFixed(1) ?? ';'}`);
    }
  } else {
    lines.push('  Decaying pages: none detected (or no prior-month data).');
  }

  if (cannibals.length) {
    lines.push(`  Cannibalized queries (${CANNIBAL_MIN_PAGES}+ pages ranking with split traffic): ${cannibals.length}`);
    for (const c of cannibals.slice(0, 6)) {
      const pageList = c.pages.map((p) => `${p.path} (${p.impressions} impr, pos ${p.position})`).join(' | ');
      lines.push(`    - "${c.query}" [${c.severity}, recommend ${c.recommendedAction}]: ${pageList}`);
    }
  } else {
    lines.push('  Query cannibalization: none detected.');
  }

  return lines.join('\n');
}
