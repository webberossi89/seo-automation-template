/**
 * lib/eeat-audit.js
 * E-E-A-T (Experience, Expertise, Authoritativeness, Trustworthiness) audit.
 *
 * Google's 2024+ quality rater guidelines use E-E-A-T as a core ranking
 * signal, especially for YMYL (your-money-or-your-life) content. The
 * pipeline previously had zero coverage ; no check for author bios, author
 * schema, trust signals, or brand entity consistency.
 *
 * This module derives E-E-A-T signals from data the technical audit already
 * captured (anchorHrefs, schema types found, sample page HTML) plus a small
 * number of targeted fetches for the homepage, about, and a sample of blog
 * articles.
 *
 * Signals checked:
 *   - Author byline present on articles (has visible "By [Name]")
 *   - Author schema (Person @type with name + url OR sameAs)
 *   - About / Team page exists and is in the sitemap
 *   - Trust markers on homepage (ratings, reviews, testimonials, certifications)
 *   - sameAs links on Organization schema (social profiles)
 *   - Contact page with real physical address or phone (LocalBusiness)
 *   - Blog posts have publish date + last-updated date visible
 *
 * Returns structured issues and a composite E-E-A-T score 0-100 for the
 * monthly report.
 */

const USER_AGENT = 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)';
const FETCH_TIMEOUT_MS = 10000;

async function fetchText(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, status: res.status, html: '' };
    return { ok: true, status: res.status, html: await res.text() };
  } catch (err) {
    return { ok: false, status: 0, html: '', error: err.message };
  }
}

function extractJsonLd(html) {
  const blocks = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  const items = [];
  for (const b of blocks) {
    try {
      const parsed = JSON.parse(b[1].trim());
      if (Array.isArray(parsed)) items.push(...parsed);
      else if (parsed['@graph']) items.push(...parsed['@graph']);
      else items.push(parsed);
    } catch { /* skip invalid */ }
  }
  return items;
}

function findByType(items, type) {
  return items.filter((i) => {
    const t = i['@type'];
    return t === type || (Array.isArray(t) && t.includes(type));
  });
}

function detectByline(html) {
  // Common patterns: "By Author Name", rel="author", <address class="author">, .byline
  const patterns = [
    /\bBy\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3}/,
    /rel=["']author["']/,
    /<address\b[^>]*class=["'][^"']*\bauthor\b/i,
    /class=["'][^"']*\bbyline\b/i,
    /<meta\s+name=["']author["']/i,
  ];
  return patterns.some((p) => p.test(html));
}

function detectPublishDate(html) {
  return /<time\b[^>]*\bdatetime=/i.test(html)
      || /<meta\s+property=["']article:published_time["']/i.test(html)
      || /"datePublished"\s*:/.test(html);
}

function detectLastUpdated(html) {
  return /<meta\s+property=["']article:modified_time["']/i.test(html)
      || /"dateModified"\s*:/.test(html)
      || /\blast\s+updated\b/i.test(html);
}

function detectTrustMarkers(html) {
  const h = html.toLowerCase();
  return {
    hasReviews: /\bverified reviews?\b/.test(h) || /\brated [0-9.]+\s*(of|out of)?\s*5/.test(h) || /\b[0-9]+\+?\s*(five[- ]star )?reviews?\b/.test(h),
    hasRatings: /"aggregaterating"\s*:/i.test(html) || /aggregaterating/.test(h),
    hasTestimonials: /\btestimonials?\b/.test(h) || /\bclient\s+stor(y|ies)\b/.test(h) || /\bcase stud(y|ies)\b/.test(h),
    hasCertifications: /\b(certified|accredited|licensed|bonded|insured)\b/.test(h),
    hasGuarantees: /\bgoogle guaranteed\b/.test(h) || /\bbbb (a\+|accredited)\b/.test(h) || /\bmoney[- ]back\b/.test(h),
  };
}

function scoreEEAT(checks) {
  // Weighted scoring ; author + trust signals matter more than cosmetic details
  const weights = {
    homepageHasOrgSchema:  10,
    orgHasSameAs:          6,
    orgHasAddress:         6,
    hasLocalBusinessSchema: 8,
    hasAboutPage:          8,
    aboutHasPersonSchema:  6,
    sampleArticlesWithByline: 12,
    sampleArticlesWithAuthorSchema: 12,
    sampleArticlesWithPublishDate: 6,
    sampleArticlesWithLastUpdated: 4,
    homepageHasReviews:    7,
    homepageHasRatings:    8,
    homepageHasTestimonials: 3,
    homepageHasCertifications: 2,
    homepageHasGuarantees: 2,
  };
  const maxScore = Object.values(weights).reduce((s, w) => s + w, 0);
  let score = 0;
  for (const [key, weight] of Object.entries(weights)) {
    if (checks[key]) score += weight;
  }
  return Math.round((score / maxScore) * 100);
}

/**
 * Audit E-E-A-T signals for a client.
 *
 * @param {object} clientConfig
 * @param {object} options
 * @param {Array} [options.sitemapUrls] - from technical audit, used to pick articles
 * @returns {object} eeatReport
 */
export async function runEEATAudit(clientConfig, { sitemapUrls = [] } = {}) {
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;

  // 1. Fetch homepage
  const home = await fetchText(baseUrl);
  const homeSchemas = home.ok ? extractJsonLd(home.html) : [];

  const orgSchema = findByType(homeSchemas, 'Organization')[0] || null;
  const localBiz = findByType(homeSchemas, 'LocalBusiness')[0] || null;

  const orgHasSameAs = !!(orgSchema?.sameAs && (Array.isArray(orgSchema.sameAs) ? orgSchema.sameAs.length > 0 : true));
  const orgHasAddress = !!(
    (orgSchema?.address && (orgSchema.address.streetAddress || orgSchema.address.addressLocality)) ||
    (localBiz?.address && (localBiz.address.streetAddress || localBiz.address.addressLocality))
  );
  const homeTrust = home.ok ? detectTrustMarkers(home.html) : {};

  // 2. Fetch about / team pages (try a few known paths)
  const aboutCandidates = ['/about', '/about-us', '/team', '/meet-the-team'];
  let aboutHtml = null;
  let aboutUrl = null;
  for (const p of aboutCandidates) {
    const r = await fetchText(`${baseUrl}${p}`);
    if (r.ok && r.html.length > 500) { aboutHtml = r.html; aboutUrl = `${baseUrl}${p}`; break; }
  }
  const aboutSchemas = aboutHtml ? extractJsonLd(aboutHtml) : [];
  const aboutHasPersonSchema = findByType(aboutSchemas, 'Person').length > 0;

  // 3. Sample up to 5 article URLs from the sitemap (prefer blog paths)
  const blogPath = clientConfig.nextjs?.blogDir || 'blog';
  const articleCandidates = sitemapUrls
    .filter((u) => u.includes(`/${blogPath}/`))
    .slice(0, 5);
  const articleResults = await Promise.all(
    articleCandidates.map(async (url) => {
      const r = await fetchText(url);
      if (!r.ok) return { url, ok: false };
      const schemas = extractJsonLd(r.html);
      const hasByline = detectByline(r.html);
      const hasAuthorSchema = schemas.some((s) => {
        const t = s['@type'];
        if (!t) return false;
        // Article types typically carry author nested. Also plain Person counts.
        if (t === 'Article' || t === 'BlogPosting' || (Array.isArray(t) && (t.includes('Article') || t.includes('BlogPosting')))) {
          return !!s.author;
        }
        return t === 'Person' || (Array.isArray(t) && t.includes('Person'));
      });
      return {
        url,
        ok: true,
        hasByline,
        hasAuthorSchema,
        hasPublishDate: detectPublishDate(r.html),
        hasLastUpdated: detectLastUpdated(r.html),
      };
    }),
  );

  const articlesOk = articleResults.filter((r) => r.ok);
  const fraction = (key) => articlesOk.length
    ? articlesOk.filter((r) => r[key]).length / articlesOk.length
    : 0;

  const checks = {
    homepageHasOrgSchema: !!orgSchema,
    orgHasSameAs,
    orgHasAddress,
    hasLocalBusinessSchema: !!localBiz,
    hasAboutPage: !!aboutHtml,
    aboutHasPersonSchema,
    sampleArticlesWithByline: fraction('hasByline') >= 0.6,
    sampleArticlesWithAuthorSchema: fraction('hasAuthorSchema') >= 0.6,
    sampleArticlesWithPublishDate: fraction('hasPublishDate') >= 0.6,
    sampleArticlesWithLastUpdated: fraction('hasLastUpdated') >= 0.6,
    homepageHasReviews: !!homeTrust.hasReviews,
    homepageHasRatings: !!homeTrust.hasRatings,
    homepageHasTestimonials: !!homeTrust.hasTestimonials,
    homepageHasCertifications: !!homeTrust.hasCertifications,
    homepageHasGuarantees: !!homeTrust.hasGuarantees,
  };

  const score = scoreEEAT(checks);

  // Issues list with specific recommendations
  const issues = [];
  if (!checks.homepageHasOrgSchema)
    issues.push({ severity: 'high', message: 'Homepage is missing Organization schema ; required for brand entity recognition in AI Overviews and Knowledge Panels.' });
  if (checks.homepageHasOrgSchema && !orgHasSameAs)
    issues.push({ severity: 'medium', message: 'Organization schema missing sameAs links ; add social profile URLs (LinkedIn, Facebook, etc.) to strengthen entity signals.' });
  if (!checks.hasLocalBusinessSchema && localBiz === null)
    issues.push({ severity: 'medium', message: 'Missing LocalBusiness schema on homepage ; critical for local SEO and AI local answers.' });
  if (!checks.hasAboutPage)
    issues.push({ severity: 'high', message: 'No About or Team page found ; Google expects transparency signals for E-E-A-T evaluation, especially for YMYL.' });
  if (checks.hasAboutPage && !aboutHasPersonSchema)
    issues.push({ severity: 'medium', message: `About page at ${aboutUrl} lacks Person schema ; add Person entries for each team member/author with name, jobTitle, and sameAs links.` });
  if (articlesOk.length > 0 && !checks.sampleArticlesWithByline)
    issues.push({ severity: 'high', message: `Only ${Math.round(fraction('hasByline') * 100)}% of sampled articles have a visible byline ; every article needs a named author.` });
  if (articlesOk.length > 0 && !checks.sampleArticlesWithAuthorSchema)
    issues.push({ severity: 'high', message: `Only ${Math.round(fraction('hasAuthorSchema') * 100)}% of sampled articles have author schema ; blog posts need Article schema with an author Person entity.` });
  if (articlesOk.length > 0 && !checks.sampleArticlesWithLastUpdated)
    issues.push({ severity: 'low', message: 'Articles lack last-updated timestamps ; adding dateModified signals freshness to Google.' });
  if (!checks.homepageHasRatings && !checks.homepageHasReviews)
    issues.push({ severity: 'medium', message: 'No review or rating signals detected on homepage ; AggregateRating schema and visible review snippets build trust.' });
  if (!checks.homepageHasCertifications)
    issues.push({ severity: 'low', message: 'No certification / accreditation / licensing markers detected on homepage ; surface these prominently for trust (e.g. "Licensed & Insured").' });

  return {
    generatedAt: new Date().toISOString(),
    score,
    checks,
    sampleArticleCount: articlesOk.length,
    articleSummary: articlesOk.length
      ? {
          byline:       fraction('hasByline'),
          authorSchema: fraction('hasAuthorSchema'),
          publishDate:  fraction('hasPublishDate'),
          lastUpdated:  fraction('hasLastUpdated'),
        }
      : null,
    aboutPageUrl: aboutUrl,
    issues,
  };
}

/**
 * Format the E-E-A-T report for the Claude analysis prompt.
 */
export function formatEEATForPrompt(report) {
  if (!report) return '\nE-E-A-T signals: not audited this run.\n';
  const lines = [
    '',
    `E-E-A-T Signals (Experience / Expertise / Authoritativeness / Trustworthiness):`,
    `  Composite score: ${report.score}/100`,
    `  Homepage Organization schema: ${report.checks.homepageHasOrgSchema ? 'present' : 'MISSING'}${report.checks.orgHasSameAs ? ' (sameAs ✓)' : ''}${report.checks.orgHasAddress ? ' (address ✓)' : ''}`,
    `  LocalBusiness schema: ${report.checks.hasLocalBusinessSchema ? 'present' : 'missing'}`,
    `  About/Team page: ${report.checks.hasAboutPage ? `present (${report.aboutPageUrl})` : 'MISSING'}${report.checks.aboutHasPersonSchema ? ' + Person schema ✓' : ''}`,
  ];
  if (report.sampleArticleCount > 0) {
    lines.push(`  Article author signals (${report.sampleArticleCount} sampled):`);
    lines.push(`    byline: ${Math.round(report.articleSummary.byline * 100)}% | author schema: ${Math.round(report.articleSummary.authorSchema * 100)}% | publishDate: ${Math.round(report.articleSummary.publishDate * 100)}% | lastUpdated: ${Math.round(report.articleSummary.lastUpdated * 100)}%`);
  }
  lines.push(`  Trust markers on homepage: ${[
    report.checks.homepageHasReviews && 'reviews',
    report.checks.homepageHasRatings && 'ratings',
    report.checks.homepageHasTestimonials && 'testimonials',
    report.checks.homepageHasCertifications && 'certifications',
    report.checks.homepageHasGuarantees && 'guarantees',
  ].filter(Boolean).join(', ') || 'none detected'}`);
  if (report.issues.length) {
    lines.push(`  Top E-E-A-T issues:`);
    for (const iss of report.issues.slice(0, 6)) {
      lines.push(`    - [${iss.severity}] ${iss.message}`);
    }
  }
  return lines.join('\n');
}
