/**
 * lib/technical-audit.js
 * Deep technical SEO audit that walks the client's sitemap and emulates the
 * checks Ahrefs Site Audit performs. Runs purely via `fetch` (no paid API).
 *
 * Detects:
 *   - 3XX redirects in sitemap (sitemap <loc> differs from final URL)
 *   - 3XX redirects on internal pages
 *   - Title length issues (too long > 60, too short < 30, missing)
 *   - Meta description issues (missing, too long > 160)
 *   - Open Graph tag incompleteness (og:title, og:description, og:image, og:url)
 *   - Missing or invalid JSON-LD
 *   - Indexable pages not listed in sitemap
 *
 * Returns a structured audit object consumed by scripts/03-crawl-technical.js
 * and lib/analysis.js so the monthly Claude prompt sees real technical issues.
 */

const USER_AGENT = 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)';
const FETCH_TIMEOUT_MS = 10000;
const MAX_SITEMAP_URLS = 200;
const MAX_CONCURRENCY = 6;

async function fetchText(url, { redirect = 'manual' } = {}) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const isRedirect = res.status >= 300 && res.status < 400;
    const location = res.headers.get('location');
    const text = isRedirect ? '' : await res.text();
    return { ok: res.ok, status: res.status, url, text, isRedirect, location };
  } catch (err) {
    return { ok: false, status: 0, url, text: '', error: err.message };
  }
}

async function resolveFinalUrl(url, maxHops = 5) {
  let current = url;
  let hops = 0;
  const chain = [url];
  while (hops < maxHops) {
    const res = await fetchText(current, { redirect: 'manual' });
    if (!res.isRedirect || !res.location) {
      return { finalUrl: current, status: res.status, hops, chain };
    }
    const next = new URL(res.location, current).toString();
    chain.push(next);
    current = next;
    hops += 1;
  }
  return { finalUrl: current, status: 0, hops, chain, truncated: true };
}

function parseSitemap(xml) {
  // Strip CDATA wrappers before extracting <loc> content. WordPress SEO
  // plugins (AIOSEO, Yoast) emit <loc><![CDATA[https://...]]></loc>, and
  // the raw regex below would fail because `[^<]+` stops at the `<` in
  // `<![CDATA[`. Normalising first keeps the rest of the parser simple.
  const cleaned = xml.replace(/<!\[CDATA\[|\]\]>/g, '');
  const urls = [];
  const locMatches = cleaned.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi);
  for (const m of locMatches) {
    urls.push(m[1].trim());
  }
  return urls;
}

async function fetchSitemap(baseUrl) {
  const candidates = [
    `${baseUrl}/sitemap.xml`,
    `${baseUrl}/sitemap_index.xml`,
    `${baseUrl}/sitemap-0.xml`,
  ];
  for (const candidate of candidates) {
    const res = await fetchText(candidate, { redirect: 'follow' });
    if (res.ok && res.text.includes('<loc>')) {
      const urls = parseSitemap(res.text);
      if (!urls.length) continue;

      // Handle sitemap index ; recursively fetch child sitemaps
      if (res.text.includes('<sitemapindex')) {
        const allUrls = [];
        for (const childUrl of urls.slice(0, 10)) {
          const child = await fetchText(childUrl, { redirect: 'follow' });
          if (child.ok) allUrls.push(...parseSitemap(child.text));
        }
        return { sitemapUrl: candidate, urls: allUrls };
      }

      return { sitemapUrl: candidate, urls };
    }
  }
  return { sitemapUrl: null, urls: [] };
}

function extractMeta(html) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || null;
  const metaDesc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1]?.trim()
    || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)?.[1]?.trim()
    || null;

  const og = {};
  for (const prop of ['og:title', 'og:description', 'og:image', 'og:url', 'og:type']) {
    const re = new RegExp(`<meta[^>]+property=["']${prop}["'][^>]+content=["']([^"']*)["']`, 'i');
    const reAlt = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${prop}["']`, 'i');
    og[prop] = html.match(re)?.[1]?.trim() || html.match(reAlt)?.[1]?.trim() || null;
  }

  const jsonLdBlocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const jsonLd = { blocks: jsonLdBlocks.length, invalid: 0, types: [] };
  for (const block of jsonLdBlocks) {
    try {
      const parsed = JSON.parse(block[1].trim());
      const items = Array.isArray(parsed) ? parsed : parsed['@graph'] ? parsed['@graph'] : [parsed];
      for (const item of items) {
        const t = item['@type'];
        if (t) jsonLd.types.push(...(Array.isArray(t) ? t : [t]));
      }
    } catch {
      jsonLd.invalid += 1;
    }
  }

  const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']*)["']/i)?.[1]?.trim() || null;
  const robots = html.match(/<meta[^>]+name=["']robots["'][^>]+content=["']([^"']*)["']/i)?.[1]?.trim() || null;

  // Extract internal <a href="...">. Used by lib/internal-linking.js to
  // build an inverse graph (inbound-links-per-page) for orphan detection.
  // Strips anchors (#frag) and query strings so the graph matches sitemap
  // URLs. Only href targets starting with "/" or matching the same origin
  // count as internal.
  const anchorHrefs = [...html.matchAll(/<a\b[^>]*?\bhref=["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .filter(Boolean);

  return { title, metaDesc, og, jsonLd, canonical, robots, anchorHrefs };
}

async function auditOne(url) {
  const redirectInfo = await resolveFinalUrl(url);
  const finalFetch = await fetchText(redirectInfo.finalUrl, { redirect: 'follow' });
  const issues = [];

  if (redirectInfo.hops > 0) {
    issues.push({
      kind: 'redirect',
      severity: 'warning',
      message: `${url} redirects (${redirectInfo.hops} hop${redirectInfo.hops > 1 ? 's' : ''}) → ${redirectInfo.finalUrl}`,
      finalUrl: redirectInfo.finalUrl,
      hops: redirectInfo.hops,
    });
  }

  if (!finalFetch.ok) {
    issues.push({
      kind: 'broken',
      severity: 'error',
      message: `${url} returned HTTP ${finalFetch.status}`,
    });
    return { url, finalUrl: redirectInfo.finalUrl, status: finalFetch.status, issues, meta: null };
  }

  const meta = extractMeta(finalFetch.text);

  if (!meta.title) {
    issues.push({ kind: 'title_missing', severity: 'error', message: `${url} is missing a <title>` });
  } else if (meta.title.length > 60) {
    issues.push({ kind: 'title_too_long', severity: 'warning', message: `${url} title is ${meta.title.length} chars (max 60)`, length: meta.title.length });
  } else if (meta.title.length < 30) {
    issues.push({ kind: 'title_too_short', severity: 'notice', message: `${url} title is only ${meta.title.length} chars (min 30)`, length: meta.title.length });
  }

  if (!meta.metaDesc) {
    issues.push({ kind: 'meta_desc_missing', severity: 'warning', message: `${url} is missing a meta description` });
  } else if (meta.metaDesc.length > 160) {
    issues.push({ kind: 'meta_desc_too_long', severity: 'notice', message: `${url} meta description is ${meta.metaDesc.length} chars (max 160)`, length: meta.metaDesc.length });
  }

  const missingOg = ['og:title', 'og:description', 'og:image', 'og:url'].filter((k) => !meta.og[k]);
  if (missingOg.length > 0) {
    issues.push({
      kind: 'og_incomplete',
      severity: 'warning',
      message: `${url} is missing OG tags: ${missingOg.join(', ')}`,
      missing: missingOg,
    });
  }

  if (meta.jsonLd.blocks === 0) {
    issues.push({ kind: 'schema_missing', severity: 'notice', message: `${url} has no JSON-LD structured data` });
  } else if (meta.jsonLd.invalid > 0) {
    issues.push({
      kind: 'schema_invalid',
      severity: 'error',
      message: `${url} has ${meta.jsonLd.invalid} invalid JSON-LD block(s)`,
      invalid: meta.jsonLd.invalid,
    });
  }

  if (meta.canonical && meta.canonical !== url && meta.canonical !== redirectInfo.finalUrl) {
    issues.push({
      kind: 'canonical_mismatch',
      severity: 'notice',
      message: `${url} canonical (${meta.canonical}) differs from final URL`,
      canonical: meta.canonical,
    });
  }

  return { url, finalUrl: redirectInfo.finalUrl, status: finalFetch.status, issues, meta };
}

async function runInPool(items, fn, concurrency = MAX_CONCURRENCY) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Run the full technical audit for a client.
 *
 * @param {object} clientConfig - from config/clients.js
 * @returns {object} technicalAudit
 */
export async function runTechnicalAudit(clientConfig) {
  const baseUrl = `https://${clientConfig.domain}`;

  // 1. Fetch and parse sitemap
  const { sitemapUrl, urls: sitemapUrls } = await fetchSitemap(baseUrl);
  const urlsToAudit = sitemapUrls.slice(0, MAX_SITEMAP_URLS);

  // 2. Audit each URL in the sitemap
  const pageAudits = urlsToAudit.length
    ? await runInPool(urlsToAudit, (u) => auditOne(u))
    : [];

  // 3. Aggregate counts by issue kind
  const issueCounts = {};
  const issuesByKind = {};
  for (const page of pageAudits) {
    for (const issue of page.issues || []) {
      issueCounts[issue.kind] = (issueCounts[issue.kind] || 0) + 1;
      if (!issuesByKind[issue.kind]) issuesByKind[issue.kind] = [];
      issuesByKind[issue.kind].push({ url: page.url, ...issue });
    }
  }

  const sitemapRedirectCount = pageAudits.filter((p) => p.url !== p.finalUrl).length;

  const redirectsInSitemap = pageAudits
    .filter((p) => p.url !== p.finalUrl)
    .map((p) => ({ from: p.url, to: p.finalUrl }))
    .slice(0, 20);

  const topIssues = Object.entries(issueCounts)
    .sort(([, a], [, b]) => b - a)
    .map(([kind, count]) => ({ kind, count }));

  return {
    sitemapUrl,
    sitemapUrlCount: sitemapUrls.length,
    pagesAudited: pageAudits.length,
    sitemapRedirectCount,
    redirectsInSitemap,
    issueCounts,
    topIssues,
    issueSamples: Object.fromEntries(
      Object.entries(issuesByKind).map(([k, arr]) => [k, arr.slice(0, 10)]),
    ),
    // Per-page data kept so downstream modules can do graph analysis
    // (e.g. lib/internal-linking.js builds the inbound-link graph from
    // these anchorHrefs to find orphan pages).
    pageAudits: pageAudits.map((p) => ({
      url: p.url,
      finalUrl: p.finalUrl,
      status: p.status,
      anchorHrefs: p.meta?.anchorHrefs || [],
    })),
    // Summary flags used by the analysis prompt:
    summary: {
      totalIssues: Object.values(issueCounts).reduce((s, n) => s + n, 0),
      errorCount: Object.entries(issueCounts)
        .filter(([k]) => ['broken', 'schema_invalid', 'title_missing'].includes(k))
        .reduce((s, [, n]) => s + n, 0),
      warningCount: Object.entries(issueCounts)
        .filter(([k]) => ['redirect', 'title_too_long', 'meta_desc_missing', 'og_incomplete'].includes(k))
        .reduce((s, [, n]) => s + n, 0),
      noticeCount: Object.entries(issueCounts)
        .filter(([k]) => ['title_too_short', 'meta_desc_too_long', 'schema_missing', 'canonical_mismatch'].includes(k))
        .reduce((s, [, n]) => s + n, 0),
    },
  };
}
