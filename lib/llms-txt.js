/**
 * lib/llms-txt.js
 * llms.txt audit + content generation.
 *
 * llms.txt is an emerging standard (llmstxt.org) for exposing a curated,
 * LLM-optimized sitemap of a website's most important content to AI
 * crawlers. Unlike robots.txt (permissions) or sitemap.xml (every URL),
 * llms.txt is a hand-picked markdown list telling AI models:
 *   - what the site is about
 *   - which pages are authoritative
 *   - how sections relate to each other
 *
 * Early data from OpenAI, Anthropic, and Perplexity shows llms.txt files
 * are being fetched and used as higher-weight context than raw sitemaps.
 * Having one is now an AI visibility signal.
 *
 * This module:
 *   1. auditLlmsTxt(clientConfig) ; checks if /llms.txt exists, validates
 *      the format, returns a report.
 *   2. generateLlmsTxtContent(clientConfig, signals) ; produces the file
 *      content from data the pipeline already has (sitemap pages, cluster
 *      themes, target keywords).
 *
 * Auto-implementation via scripts/10-implement.js is cheap because the
 * output is a static file ; no page-by-page codemod.
 */

const USER_AGENT = 'Mozilla/5.0 (compatible; SEO-System-Bot/1.0)';
const FETCH_TIMEOUT_MS = 8000;

async function fetchText(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'follow',
    });
    return { ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' };
  } catch (err) {
    return { ok: false, status: 0, text: '', error: err.message };
  }
}

/**
 * Validate llms.txt structure per the llmstxt.org spec:
 *   - H1 with site name (required)
 *   - Blockquote with description (recommended)
 *   - H2 sections with bulleted links (recommended)
 */
function validateLlmsTxt(text) {
  if (!text || text.length < 50) {
    return { valid: false, reason: 'file-empty-or-too-short' };
  }
  const issues = [];
  const hasH1 = /^#\s+\S/m.test(text);
  const hasBlockquote = /^>\s+\S/m.test(text);
  const hasSections = [...text.matchAll(/^##\s+/gm)].length >= 1;
  const linkLines = [...text.matchAll(/^\s*-\s+\[[^\]]+\]\(https?:\/\/[^\s)]+\)/gm)].length;

  if (!hasH1) issues.push('missing-h1-site-name');
  if (!hasBlockquote) issues.push('missing-blockquote-description');
  if (!hasSections) issues.push('no-h2-sections');
  if (linkLines < 3) issues.push('too-few-links (need 3+)');

  return {
    valid: issues.length === 0,
    hasH1,
    hasBlockquote,
    hasSections,
    linkCount: linkLines,
    issues,
  };
}

/**
 * Audit llms.txt for a client.
 *
 * @param {object} clientConfig
 * @returns {object} { present, url, validation?, sizeBytes? }
 */
export async function auditLlmsTxt(clientConfig) {
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  const url = `${baseUrl}/llms.txt`;
  const res = await fetchText(url);

  if (!res.ok) {
    return { present: false, url, status: res.status };
  }

  const validation = validateLlmsTxt(res.text);
  return {
    present: true,
    url,
    status: res.status,
    sizeBytes: Buffer.byteLength(res.text, 'utf8'),
    validation,
  };
}

/**
 * Build llms.txt content from the client's config + pipeline signals.
 *
 * Content strategy: the generated file has three sections:
 *   1. Core pages (homepage, services, about, contact)
 *   2. Topic clusters (the strongest cluster themes with their pages)
 *   3. Blog (top blog posts by traffic when available)
 *
 * @param {object} clientConfig
 * @param {object} opts
 * @param {object} [opts.topicalAuthority] - from lib/topical-authority.js
 * @param {Array}  [opts.sitemapUrls]
 * @param {Array}  [opts.gscTopPages] - [{ keys, clicks, impressions }]
 * @returns {string} llms.txt content (markdown)
 */
export function generateLlmsTxtContent(clientConfig, { topicalAuthority, sitemapUrls = [], gscTopPages = [] } = {}) {
  const name = clientConfig.name || clientConfig.domain;
  const baseUrl = `https://www.${clientConfig.domain.replace(/^www\./, '')}`;
  const description = clientConfig.businessDescription
    ? clientConfig.businessDescription.split(/(?<=[.?!])\s+/)[0]  // first sentence
    : `${name} website content, curated for LLMs.`;

  const urlSet = new Set(sitemapUrls);
  const urlTitleMap = new Map();
  for (const u of sitemapUrls) {
    try {
      const p = new URL(u).pathname;
      const slug = p.replace(/\/$/, '').split('/').filter(Boolean).pop() || 'home';
      const title = slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      urlTitleMap.set(u, title);
    } catch {}
  }

  const lines = [
    `# ${name}`,
    '',
    `> ${description}`,
    '',
  ];

  // Section 1: Core pages ; homepage + about/contact/services/pricing
  const corePaths = ['', '/about', '/about-us', '/services', '/pricing', '/contact'];
  const coreLinks = [];
  for (const path of corePaths) {
    const full = `${baseUrl}${path}`;
    if (urlSet.has(full) || urlSet.has(`${full}/`)) {
      const label = path === '' ? 'Home' : path.replace('/', '').replace('-', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      coreLinks.push(`- [${label}](${full})`);
    }
  }
  if (coreLinks.length) {
    lines.push('## Core Pages', '', ...coreLinks, '');
  }

  // Section 2: Topic clusters ; strongest clusters with 3+ pages each
  if (topicalAuthority?.clusters?.length) {
    const strongClusters = topicalAuthority.clusters
      .filter((c) => c.pageCount >= 3)
      .slice(0, 5);
    for (const cluster of strongClusters) {
      const theme = cluster.theme.replace(/\b\w/g, (c) => c.toUpperCase());
      lines.push(`## ${theme}`, '');
      for (const page of cluster.pages.slice(0, 8)) {
        const title = urlTitleMap.get(page.url) || page.path.split('/').pop().replace(/-/g, ' ');
        lines.push(`- [${title}](${page.url})`);
      }
      lines.push('');
    }
  }

  // Section 3: Top blog posts from GSC (by impressions)
  if (gscTopPages.length) {
    const blogPath = clientConfig.nextjs?.blogDir || 'blog';
    const blogPosts = gscTopPages
      .map((p) => p.keys?.[0])
      .filter((u) => u && u.includes(`/${blogPath}/`))
      .slice(0, 10);
    if (blogPosts.length) {
      lines.push('## Popular Articles', '');
      for (const url of blogPosts) {
        const slug = url.replace(/\/$/, '').split('/').pop();
        const title = slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
        lines.push(`- [${title}](${url})`);
      }
      lines.push('');
    }
  }

  // Attribution footer (not required by spec, but useful for auditing)
  lines.push('---', '', `Generated by Example Agency SEO System for ${name}.`);

  return lines.join('\n');
}

/**
 * Format the audit + generation result for the Claude analysis prompt.
 */
export function formatLlmsTxtForPrompt(audit) {
  if (!audit) return '\nllms.txt: not audited this run.\n';
  const lines = [
    '',
    'llms.txt (AI crawler curation file):',
  ];
  if (!audit.present) {
    lines.push(`  Status: MISSING at ${audit.url} (HTTP ${audit.status})`);
    lines.push(`  Impact: ChatGPT, Perplexity, and Anthropic have begun fetching /llms.txt. Absence is a GEO visibility gap.`);
    lines.push(`  Action: emit task with action:"llms-txt", kind:"create".`);
    return lines.join('\n');
  }
  lines.push(`  Status: present (${audit.sizeBytes} bytes)`);
  if (!audit.validation.valid) {
    lines.push(`  Validation issues: ${audit.validation.issues.join(', ')}`);
    lines.push(`  Link count: ${audit.validation.linkCount}`);
    lines.push(`  Action: emit task with action:"llms-txt", kind:"regenerate".`);
  } else {
    lines.push(`  Validation: OK (${audit.validation.linkCount} links, ${audit.validation.hasH1 ? 'H1 ✓' : ''} ${audit.validation.hasBlockquote ? 'description ✓' : ''} ${audit.validation.hasSections ? 'sections ✓' : ''})`);
  }
  return lines.join('\n');
}
