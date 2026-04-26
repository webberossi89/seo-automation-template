/**
 * lib/internal-linking.js
 * Builds an inbound-link graph from the anchor hrefs captured during the
 * sitemap walk in lib/technical-audit.js. Surfaces three signals:
 *
 *   - Orphan pages: sitemap URLs with zero inbound internal dofollow links
 *     from other site pages. Orphans get no ranking authority passed to
 *     them and often fail to index promptly.
 *
 *   - Thinly-linked pages: 1-2 inbound links. Usually footer/nav only;
 *     missing contextual in-content links from related posts.
 *
 *   - Hub pages: top 10 most-linked pages. Useful context for the Claude
 *     prompt ; it can suggest linking FROM hubs TO orphans.
 *
 * The nav/footer on every page adds a baseline of "global" links that would
 * otherwise make orphan detection impossible. We filter these out by only
 * counting a link from page A to page B if it's the *first* occurrence of
 * that link across the crawl that wasn't also on every other page. In
 * practice: we drop any outbound link that appears on >=80% of pages (nav
 * patterns).
 */

// If a link appears on at least this fraction of pages, treat it as a
// navigational link and ignore it for authority-signal purposes.
const NAV_LINK_THRESHOLD = 0.8;

function normalizeUrl(href, baseUrl) {
  try {
    const u = new URL(href, baseUrl);
    if (u.origin !== new URL(baseUrl).origin) return null;
    // Strip anchors and query strings. Drop trailing slash for consistent
    // comparison with sitemap URLs which may or may not have one.
    let path = u.pathname.replace(/\/$/, '') || '/';
    return `${u.origin}${path}`;
  } catch {
    return null;
  }
}

/**
 * Given the pageAudits array produced by runTechnicalAudit, compute the
 * inbound-link graph and surface orphan / thin / hub signals.
 *
 * @param {Array} pageAudits - [{ url, finalUrl, status, anchorHrefs }]
 * @param {string} baseUrl   - client's canonical base URL, e.g. 'https://www.example.com'
 * @returns {object} internalLinkingReport
 */
export function analyzeInternalLinks(pageAudits, baseUrl) {
  const pages = pageAudits.filter((p) => p.status >= 200 && p.status < 400);
  const pageCount = pages.length;
  if (pageCount === 0) {
    return { orphans: [], thinlyLinked: [], hubs: [], inboundByPage: {}, navLinksFiltered: 0 };
  }

  // Canonicalize every page URL (strip trailing slash) so the inbound graph
  // keys match what href normalization produces.
  const canonicalUrl = (u) => {
    try {
      const parsed = new URL(u);
      let path = parsed.pathname.replace(/\/$/, '') || '/';
      return `${parsed.origin}${path}`;
    } catch { return u; }
  };

  const allPageUrls = new Set(pages.map((p) => canonicalUrl(p.finalUrl || p.url)));

  // 1. Count global-link frequency ; how many pages link to each target.
  //    A link appearing on >=NAV_LINK_THRESHOLD of all pages is navigational.
  const globalOutboundFrequency = new Map();
  const pageToLinks = new Map();

  for (const page of pages) {
    const sourceUrl = canonicalUrl(page.finalUrl || page.url);
    const resolvedLinks = new Set();
    for (const href of page.anchorHrefs || []) {
      const target = normalizeUrl(href, baseUrl);
      if (!target || target === sourceUrl) continue;
      if (!allPageUrls.has(target)) continue; // Only count links to pages we know about
      resolvedLinks.add(target);
    }
    pageToLinks.set(sourceUrl, resolvedLinks);
    for (const target of resolvedLinks) {
      globalOutboundFrequency.set(target, (globalOutboundFrequency.get(target) || 0) + 1);
    }
  }

  // 2. Identify nav-like links to filter out
  const navTargets = new Set();
  for (const [target, count] of globalOutboundFrequency.entries()) {
    if (count >= pageCount * NAV_LINK_THRESHOLD) navTargets.add(target);
  }

  // 3. Build the filtered inbound graph ; contextual links only
  const inboundByPage = {};
  for (const [source, links] of pageToLinks.entries()) {
    for (const target of links) {
      if (navTargets.has(target)) continue;
      if (!inboundByPage[target]) inboundByPage[target] = new Set();
      inboundByPage[target].add(source);
    }
  }

  // 4. Classify every known page
  const orphans = [];
  const thinlyLinked = [];
  const hubs = [];
  for (const url of allPageUrls) {
    const inbound = inboundByPage[url] ? [...inboundByPage[url]] : [];
    const entry = { url, path: (() => { try { return new URL(url).pathname; } catch { return url; } })(), inboundCount: inbound.length };
    if (inbound.length === 0) {
      // Don't flag the homepage as an orphan ; it's always the root.
      try {
        const p = new URL(url).pathname.replace(/\/$/, '');
        if (p === '' || p === '/') continue;
      } catch {}
      orphans.push(entry);
    } else if (inbound.length <= 2) {
      thinlyLinked.push(entry);
    }
    hubs.push({ ...entry, sampleInboundSources: inbound.slice(0, 3) });
  }

  hubs.sort((a, b) => b.inboundCount - a.inboundCount);

  return {
    pageCount,
    navLinksFiltered: navTargets.size,
    orphans:      orphans.sort((a, b) => a.path.localeCompare(b.path)),
    thinlyLinked: thinlyLinked.sort((a, b) => a.inboundCount - b.inboundCount),
    hubs:         hubs.slice(0, 10),
    inboundByPage: Object.fromEntries(
      Object.entries(inboundByPage).map(([k, v]) => [k, [...v]]),
    ),
  };
}

/**
 * Format the report for the Claude analysis prompt.
 */
export function formatInternalLinkingForPrompt(report) {
  if (!report || report.pageCount === 0) return '\nInternal linking: no data (technical audit did not run or returned no pages).\n';
  const lines = [
    '',
    'Internal Linking Graph:',
    `  Pages analysed: ${report.pageCount}  |  Nav/footer links filtered: ${report.navLinksFiltered}`,
    `  Orphan pages (0 contextual inbound links): ${report.orphans.length}`,
  ];
  for (const o of report.orphans.slice(0, 10)) {
    lines.push(`    - ${o.path}`);
  }
  if (report.thinlyLinked.length) {
    lines.push(`  Thinly-linked pages (1-2 contextual inbound): ${report.thinlyLinked.length}`);
    for (const p of report.thinlyLinked.slice(0, 6)) {
      lines.push(`    - ${p.path} (${p.inboundCount})`);
    }
  }
  if (report.hubs.length) {
    lines.push(`  Top hub pages (most inbound contextual links) ; link FROM these TO orphans:`);
    for (const h of report.hubs.slice(0, 5)) {
      lines.push(`    - ${h.path} (${h.inboundCount} inbound)`);
    }
  }
  return lines.join('\n');
}
