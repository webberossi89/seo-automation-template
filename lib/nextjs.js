/**
 * lib/nextjs.js
 * Next.js (App Router) implementation for example.com.
 *
 * Creates new blog posts as page.tsx files and updates the blog listing.
 * Uses dangerouslySetInnerHTML for generated HTML content so no HTML→JSX
 * conversion is needed.
 *
 * Required client config:
 *   nextjs.repoPath  - absolute path to the Next.js repo root
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

/**
 * Resolve the blog directory name for a client (e.g. 'blog' or 'insights').
 * Defaults to 'blog' if not specified in client config.
 */
function getBlogDir(clientConfig) {
  return clientConfig?.nextjs?.blogDir || 'blog';
}

// ── GitHub API helper ──────────────────────────────────────────────────────────
async function githubRequest(method, apiPath, body, token) {
  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      'User-Agent': 'seo-system',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`GitHub API ${method} ${apiPath} → ${res.status}: ${data.message}`);
  return data;
}

async function githubGetFileSHA(repo, filePath, token) {
  try {
    const data = await githubRequest('GET', `/repos/${repo}/contents/${filePath}`, null, token);
    return data.sha;
  } catch {
    return null; // file doesn't exist yet
  }
}

async function githubPutFile(repo, filePath, content, message, token) {
  const sha = await githubGetFileSHA(repo, filePath, token);
  const body = {
    message,
    content: Buffer.from(content).toString('base64'),
    ...(sha ? { sha } : {}),
  };
  return githubRequest('PUT', `/repos/${repo}/contents/${filePath}`, body, token);
}

async function githubGetFileContent(repo, filePath, token) {
  try {
    const data = await githubRequest('GET', `/repos/${repo}/contents/${filePath}`, null, token);
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

async function githubGetBranchSHA(repo, branch, token) {
  const data = await githubRequest('GET', `/repos/${repo}/git/ref/heads/${branch}`, null, token);
  return data.object.sha;
}

async function githubCreateBranch(repo, branchName, fromSHA, token) {
  return githubRequest('POST', `/repos/${repo}/git/refs`, {
    ref: `refs/heads/${branchName}`,
    sha: fromSHA,
  }, token);
}

async function githubPutFileOnBranch(repo, filePath, content, message, branch, token) {
  const sha = await githubGetFileSHA(repo, filePath, token);
  return githubRequest('PUT', `/repos/${repo}/contents/${filePath}`, {
    message,
    content: Buffer.from(content).toString('base64'),
    branch,
    ...(sha ? { sha } : {}),
  }, token);
}

export { githubGetFileContent, githubGetBranchSHA, githubCreateBranch, githubPutFileOnBranch };

export async function githubMergeBranch(repo, branch, commitMessage, token) {
  return githubRequest('POST', `/repos/${repo}/merges`, {
    base: 'main',
    head: branch,
    commit_message: commitMessage,
  }, token);
}

export async function githubDeleteBranch(repo, branch, token) {
  const res = await fetch(`https://api.github.com/repos/${repo}/git/refs/heads/${branch}`, {
    method: 'DELETE',
    headers: {
      Authorization: `token ${token}`,
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'seo-system',
    },
  });
  if (!res.ok && res.status !== 422) {
    throw new Error(`GitHub delete branch ${branch} → ${res.status}`);
  }
}

/**
 * Fetch all existing blog post slugs from the repo (GitHub API or local filesystem).
 * Used to seed implementation history so we never create a duplicate slug,
 * even if implement.json was lost or never created on this machine.
 *
 * Returns a Set of slug strings (directory names under app/blog/).
 */
export async function fetchExistingBlogSlugs(clientConfig) {
  const repoPath   = clientConfig.nextjs?.repoPath;
  const githubRepo = clientConfig.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
  const token      = process.env.GITHUB_TOKEN;
  const blogDir    = getBlogDir(clientConfig);

  // Local filesystem path takes priority
  if (repoPath && fs.existsSync(repoPath)) {
    const blogPath = path.join(repoPath, 'app', blogDir);
    if (!fs.existsSync(blogPath)) return new Set();
    return new Set(
      fs.readdirSync(blogPath).filter((d) => {
        try { return fs.statSync(path.join(blogPath, d)).isDirectory(); } catch { return false; }
      })
    );
  }

  // GitHub API fallback
  if (githubRepo && token) {
    try {
      const items = await githubRequest('GET', `/repos/${githubRepo}/contents/app/${blogDir}`, null, token);
      if (Array.isArray(items)) {
        return new Set(items.filter((i) => i.type === 'dir').map((i) => i.name));
      }
    } catch {
      // If API fails, return empty ; the per-file check in createNextJsPost still guards against exact dupes
    }
  }

  return new Set();
}

/**
 * Inject a JSON-LD schema block into app/layout.tsx (before the closing </head>).
 * Works via GitHub API (Railway) or local filesystem.
 * Skips if a script block for that schema @type already exists in the file.
 *
 * Returns 'injected' | 'already_present' | 'not_found'
 */
export async function injectSchemaIntoLayout(clientConfig, schemaType, jsonLd) {
  const repoPath   = clientConfig.nextjs?.repoPath;
  const githubRepo = clientConfig.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
  const token      = process.env.GITHUB_TOKEN;
  const filePath   = 'app/layout.tsx';

  const schemaBlock = `        {/* ${schemaType} schema ; injected by SEO system */}\n        <script\n          type="application/ld+json"\n          dangerouslySetInnerHTML={{\n            __html: JSON.stringify(${JSON.stringify(jsonLd, null, 2).split('\n').join('\n            ')})\n          }}\n        />`;

  // ── GitHub API path ──────────────────────────────────────────────────────────
  if ((!repoPath || !fs.existsSync(repoPath)) && githubRepo && token) {
    const current = await githubGetFileContent(githubRepo, filePath, token);
    if (!current) return 'not_found';
    // Already present?
    if (current.includes(`"@type": "${schemaType}"`) || current.includes(`"@type":"${schemaType}"`)) return 'already_present';
    // Inject before the GTM <Script> tag (first <Script id= line in <head>)
    const injected = current.replace(/(\s+<Script\s+id="gtm-script")/, `\n${schemaBlock}\n$1`);
    if (injected === current) return 'not_found'; // marker not found
    await githubPutFile(githubRepo, filePath, injected, `SEO: inject ${schemaType} schema into layout`, token);
    return 'injected';
  }

  // ── Local filesystem path ────────────────────────────────────────────────────
  if (repoPath && fs.existsSync(repoPath)) {
    const fullPath = path.join(repoPath, filePath);
    if (!fs.existsSync(fullPath)) return 'not_found';
    const current = fs.readFileSync(fullPath, 'utf8');
    if (current.includes(`"@type": "${schemaType}"`) || current.includes(`"@type":"${schemaType}"`)) return 'already_present';
    const injected = current.replace(/(\s+<Script\s+id="gtm-script")/, `\n${schemaBlock}\n$1`);
    if (injected === current) return 'not_found';
    fs.writeFileSync(fullPath, injected, 'utf8');
    // git commit + push
    try {
      execSync(`git add "${filePath}"`, { cwd: repoPath });
      execSync(`git commit -m "SEO: inject ${schemaType} schema into layout"`, { cwd: repoPath });
      execSync('git push', { cwd: repoPath });
    } catch { /* non-fatal */ }
    return 'injected';
  }

  return 'not_found';
}

/**
 * Escape a string for safe embedding in a JS template literal.
 * Escapes backslashes, backticks, and ${...} interpolation markers.
 */
function escapeTemplateLiteral(str) {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

/**
 * Estimate read time from HTML content.
 * Strips tags, counts words, divides by 200 wpm.
 */
function estimateReadTime(html) {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text.split(' ').filter(Boolean).length;
  const mins = Math.max(1, Math.round(words / 200));
  return `${mins} min read`;
}

/**
 * Format a date as "Month D, YYYY" (e.g. "March 24, 2026").
 */
function formatDate(date) {
  return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

/**
 * Map content calendar contentType to a blog category label.
 */
function inferCategory(calendarItem) {
  const { contentType, targetKeyword } = calendarItem;
  if (contentType === 'service page' || contentType === 'landing page') return 'Services';
  const kw = (targetKeyword || '').toLowerCase();
  if (kw.includes('google ads') || kw.includes('ppc') || kw.includes('paid')) return 'Google Ads';
  if (kw.includes('seo') || kw.includes('search')) return 'SEO';
  if (kw.includes('lsa') || kw.includes('local services')) return 'LSA';
  return 'Marketing';
}

/**
 * Generate the page.tsx file content for a new blog post.
 */
function generatePageTSX(article, calendarItem, dateISO, clientConfig) {
  const date = new Date(dateISO);
  const dateFormatted = formatDate(date);
  const readTime = estimateReadTime(article.content);
  const category = inferCategory(calendarItem);
  const escapedContent = escapeTemplateLiteral(article.content);
  const brandName = (clientConfig?.name || 'Example Agency').replace(/"/g, '\\"');

  // Escape double quotes for embedding in TS string attributes
  const seoTitle = article.seoTitle.replace(/"/g, '\\"');
  const metaDesc = article.metaDescription.replace(/"/g, '\\"');
  const h1 = article.h1.replace(/"/g, '\\"');
  const slug = article.suggestedSlug;

  // Build FAQPage JSON-LD if faqItems are available
  const faqSchema = article.faqItems?.length
    ? JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: article.faqItems.map((faq) => ({
          '@type': 'Question',
          name: faq.question,
          acceptedAnswer: {
            '@type': 'Answer',
            text: faq.answer,
          },
        })),
      })
    : null;

  const faqScriptBlock = faqSchema
    ? `\n        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: ${JSON.stringify(faqSchema)}
          }}
        />`
    : '';

  return `import type { Metadata } from "next";
import ArticleLayout from "@/components/ArticleLayout";

export const metadata: Metadata = {
  title: "${seoTitle} ; ${brandName}",
  description: "${metaDesc}",
  openGraph: {
    title: "${h1}",
    description: "${metaDesc}",
    type: "article",
    publishedTime: "${dateISO}T00:00:00Z",
  },
};

const meta = {
  title: "${h1}",
  description: "${metaDesc}",
  category: "${category}",
  date: "${dateFormatted}",
  dateISO: "${dateISO}",
  readTime: "${readTime}",
  slug: "${slug}",
};

const content = \`${escapedContent}\`;

export default function Article() {
  return (
    <ArticleLayout meta={meta}>${faqScriptBlock}
      <div dangerouslySetInnerHTML={{ __html: content }} />
    </ArticleLayout>
  );
}
`;
}

/**
 * Build a new blog listing entry string.
 */
function buildListingEntry(article, calendarItem, dateISO) {
  const dateFormatted = formatDate(new Date(dateISO));
  const readTime = estimateReadTime(article.content);
  const category = inferCategory(calendarItem);
  const title = article.h1.replace(/"/g, '\\"');
  const summary = article.metaDescription.replace(/"/g, '\\"');
  const slug = article.suggestedSlug;
  return `  {
    category: "${category}",
    title: "${title}",
    summary: "${summary}",
    date: "${dateFormatted}",
    dateISO: "${dateISO}",
    readTime: "${readTime}",
    slug: "${slug}",
  },`;
}

/**
 * Inject a new entry into the blog listing source string (in-memory, for GitHub API).
 */
function injectBlogListingEntry(source, article, calendarItem, dateISO) {
  const newEntry = buildListingEntry(article, calendarItem, dateISO);
  const marker = 'const posts = [';
  const idx = source.indexOf(marker);
  if (idx === -1) throw new Error('Could not find `const posts = [` in blog listing');
  const insertAt = idx + marker.length;
  return source.slice(0, insertAt) + '\n' + newEntry + source.slice(insertAt);
}

/**
 * Add a new entry to the posts array in app/blog/page.tsx.
 * Inserts the new post at the top of the array (most recent first).
 */
function updateBlogListing(listingPath, article, calendarItem, dateISO) {
  if (!fs.existsSync(listingPath)) {
    throw new Error(`Blog listing not found at ${listingPath}`);
  }
  const source = fs.readFileSync(listingPath, 'utf8');
  const updated = injectBlogListingEntry(source, article, calendarItem, dateISO);
  fs.writeFileSync(listingPath, updated, 'utf8');
}

/**
 * Create a new blog post in the Next.js repo.
 *
 * @param {object} clientConfig  - client from clients.js (must have nextjs.repoPath)
 * @param {object} article       - output from writeArticle()
 * @param {object} calendarItem  - content calendar entry
 * @returns {{ postPath, listingUpdated }}
 */
/**
 * Calculate a publish date within the report month based on week number.
 * Week 1 → ~5th, Week 2 → ~12th, Week 3 → ~19th, Week 4 → ~26th.
 * Falls back to today if monthLabel is not provided.
 */
function calcPublishDate(monthLabel, week) {
  if (!monthLabel) return new Date().toISOString().slice(0, 10);
  const weekDay = { 1: 5, 2: 12, 3: 19, 4: 26 };
  const day = weekDay[week] || 5;
  return `${monthLabel}-${String(day).padStart(2, '0')}`;
}

export async function createNextJsPost(clientConfig, article, calendarItem, monthLabel, { draft = false } = {}) {
  const repoPath = clientConfig.nextjs?.repoPath;
  const githubRepo = clientConfig.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;

  const hasLocalRepo = repoPath && fs.existsSync(path.join(repoPath, '.git'));
  const useGitHubAPI = !hasLocalRepo && githubRepo && token;

  if (!repoPath && !useGitHubAPI) {
    throw new Error('nextjs.repoPath or nextjs.githubRepo + GITHUB_TOKEN required');
  }

  const slug = article.suggestedSlug;
  const dateISO = calcPublishDate(monthLabel, calendarItem?.week);
  const blogDir = getBlogDir(clientConfig);
  const pageContent = generatePageTSX(article, calendarItem, dateISO, clientConfig);

  if (useGitHubAPI) {
    // ── GitHub API path (Railway / no local repo) ────────────────────────────
    const postFilePath = `app/${blogDir}/${slug}/page.tsx`;

    // Check if post already exists on main
    const existing = await githubGetFileSHA(githubRepo, postFilePath, token);
    if (existing) throw new Error(`Post already exists at ${postFilePath}`);

    const branchName = draft ? `seo/scheduled/${slug}` : null;

    if (draft) {
      // Create a branch off main for the scheduled post
      const mainSHA = await githubGetBranchSHA(githubRepo, 'main', token);
      await githubCreateBranch(githubRepo, branchName, mainSHA, token);

      // Commit post file to the branch
      await githubPutFileOnBranch(githubRepo, postFilePath, pageContent, `SEO: add blog post '${slug}'`, branchName, token);

      // NOTE: Do NOT update the blog listing on draft branches. Each branch
      // reads the listing from main at creation time, so when multiple posts
      // are scheduled in the same month, merging the first branch updates the
      // listing on main and all remaining branches conflict. Instead, the
      // listing is updated after merge in 10b-publish-scheduled.js.

      return {
        postPath: postFilePath,
        listingPath: null,
        slug,
        url: `https://${clientConfig.domain}/${blogDir}/${slug}`,
        branch: branchName,
        draft: true,
        gitCommitted: true,
      };
    }

    // ── Immediate publish (no draft) ──────────────────────────────────────────
    await githubPutFile(githubRepo, postFilePath, pageContent, `SEO: add blog post '${slug}'`, token);

    let listingUpdated = false;
    try {
      const listingFilePath = `app/${blogDir}/page.tsx`;
      const currentListing = await githubGetFileContent(githubRepo, listingFilePath, token);
      if (currentListing) {
        const updatedListing = injectBlogListingEntry(currentListing, article, calendarItem, dateISO);
        await githubPutFile(githubRepo, listingFilePath, updatedListing, `SEO: update blog listing for '${slug}'`, token);
        listingUpdated = true;
      }
    } catch (err) {
      console.warn(`  ⚠ Could not update blog listing: ${err.message}`);
    }

    return {
      postPath: postFilePath,
      listingPath: listingUpdated ? `app/${blogDir}/page.tsx` : null,
      slug,
      url: `https://${clientConfig.domain}/${blogDir}/${slug}`,
      draft: false,
      gitCommitted: true,
    };
  }

  // ── Local repo path ────────────────────────────────────────────────────────
  const branchName = draft ? `seo/scheduled/${slug}` : null;

  if (draft) {
    try {
      execSync('git checkout main && git pull', { cwd: repoPath, stdio: 'pipe' });
      execSync(`git checkout -b ${branchName}`, { cwd: repoPath, stdio: 'pipe' });
    } catch (err) {
      throw new Error(`Could not create branch ${branchName}: ${err.message}`);
    }
  }

  const postDir = path.join(repoPath, 'app', blogDir, slug);
  if (fs.existsSync(postDir)) {
    throw new Error(`Post already exists at ${postDir} ; choose a different slug`);
  }
  fs.mkdirSync(postDir, { recursive: true });

  const pagePath = path.join(postDir, 'page.tsx');
  fs.writeFileSync(pagePath, pageContent);

  const listingPath = path.join(repoPath, 'app', blogDir, 'page.tsx');
  let listingUpdated = false;
  try {
    updateBlogListing(listingPath, article, calendarItem, dateISO);
    listingUpdated = true;
  } catch (err) {
    console.warn(`  ⚠ Could not update blog listing: ${err.message}`);
  }

  let gitCommitted = false;
  try {
    const filesToStage = [pagePath, ...(listingUpdated ? [listingPath] : [])];
    execSync(`git add ${filesToStage.map((f) => `"${f}"`).join(' ')}`, { cwd: repoPath });
    execSync(`git commit -m "SEO: add blog post '${slug}'"`, { cwd: repoPath });
    execSync(`git push -u origin ${branchName || 'HEAD'}`, { cwd: repoPath });
    gitCommitted = true;
  } catch (err) {
    console.warn(`  ⚠ Git push failed: ${err.message}`);
  }

  if (draft) {
    try { execSync('git checkout main', { cwd: repoPath, stdio: 'pipe' }); } catch {}
  }

  return {
    postPath: pagePath,
    listingPath: listingUpdated ? listingPath : null,
    slug,
    url: `https://${clientConfig.domain}/${blogDir}/${slug}`,
    branch: branchName,
    draft,
    gitCommitted,
  };
}

/**
 * Read the post meta object (dateISO, slug, title) from a blog page.tsx.
 * Works for both old-style JSX posts and new-style dangerouslySetInnerHTML posts.
 */
export function readPostMeta(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const src = fs.readFileSync(filePath, 'utf8');

  // Match the `const meta = { ... }` block (not the metadata export)
  const metaBlock = src.match(/const meta = \{([\s\S]*?)\};/);
  if (!metaBlock) return null;
  const block = metaBlock[1];

  const get = (key) => {
    const m = block.match(new RegExp(`${key}:\\s*["'\`]([^"'\`]+)["'\`]`));
    return m?.[1] || null;
  };

  return {
    dateISO:  get('dateISO'),
    slug:     get('slug'),
    title:    get('title'),
  };
}

/**
 * Extract the HTML content from an existing blog page.tsx for refresh.
 *
 * Handles two post styles:
 *   - New style: `const content = \`...\``  (dangerouslySetInnerHTML)
 *   - Old style: JSX children inside <ArticleLayout>
 *
 * Returns { html, style: 'template' | 'jsx' } or null if not parseable.
 */
export function readPostContent(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const src = fs.readFileSync(filePath, 'utf8');

  // New style: const content = `...`;
  // Match from first backtick after `= ` to the closing backtick before `;`
  const templateMatch = src.match(/const content = `([\s\S]*?)`;/);
  if (templateMatch) {
    // Unescape the template literal escapes we added during generation
    const html = templateMatch[1]
      .replace(/\\`/g, '`')
      .replace(/\\\${/g, '${')
      .replace(/\\\\/g, '\\');
    return { html, style: 'template' };
  }

  // Old style: JSX between <ArticleLayout ...> and </ArticleLayout>
  const jsxMatch = src.match(/<ArticleLayout[^>]*>([\s\S]*?)<\/ArticleLayout>/);
  if (jsxMatch) {
    const jsx = jsxMatch[1]
      // Remove JSX comments
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      // Convert common JSX HTML entities to actual characters
      .replace(/&ldquo;/g, '"').replace(/&rdquo;/g, '"')
      .replace(/&lsquo;/g, "'").replace(/&rsquo;/g, "'")
      .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .replace(/&nbsp;/g, ' ').replace(/&mdash;/g, ';')
      // Remove JSX expression wrappers (but keep content)
      .replace(/\{['"`](.*?)['"`]\}/g, '$1')
      .trim();
    return { html: jsx, style: 'jsx' };
  }

  return null;
}

/**
 * Write refreshed content back to an existing blog page.tsx.
 *
 * For new-style posts (template literal): replaces the content variable in place.
 * For old-style posts (JSX): converts to the new dangerouslySetInnerHTML style.
 * Also updates dateISO to reflect the refresh date.
 *
 * @param {string}  filePath      - absolute path to the page.tsx
 * @param {object}  refreshed     - { h1, seoTitle, metaDescription, content } from refreshArticle()
 * @param {string}  currentStyle  - 'template' | 'jsx' (from readPostContent)
 * @returns {boolean} true if successful
 */
export function refreshNextJsPost(filePath, refreshed, currentStyle) {
  if (!fs.existsSync(filePath)) return false;

  let src = fs.readFileSync(filePath, 'utf8');
  const todayISO = new Date().toISOString().slice(0, 10);
  const escapedContent = escapeTemplateLiteral(refreshed.content);

  if (currentStyle === 'template') {
    // Replace the content template literal
    src = src.replace(/const content = `[\s\S]*?`;/, `const content = \`${escapedContent}\`;`);
  } else {
    // Old JSX style ; convert to template literal style
    // Replace everything between <ArticleLayout ...> and </ArticleLayout>
    src = src.replace(
      /(<ArticleLayout[^>]*>)[\s\S]*?(<\/ArticleLayout>)/,
      `$1\n      <div dangerouslySetInnerHTML={{ __html: content }} />\n      $2`
    );
    // Insert the content variable before the default export
    src = src.replace(
      /\nexport default function Article/,
      `\nconst content = \`${escapedContent}\`;\n\nexport default function Article`
    );
  }

  // Update dateISO in const meta object (dateModified)
  src = src.replace(
    /(const meta = \{[\s\S]*?dateISO:\s*["'])[\d-]+(["'])/,
    `$1${todayISO}$2`
  );

  // Update publishedTime in openGraph (becomes dateModified effectively)
  src = src.replace(
    /(publishedTime:\s*["'])[\d-]+T/,
    `$1${todayISO}T`
  );

  // Update the SEO title and description in the metadata export
  const titleEsc = refreshed.seoTitle.replace(/"/g, '\\"');
  const descEsc  = refreshed.metaDescription.replace(/"/g, '\\"');

  src = src.replace(
    /(export const metadata[^=]*=\s*\{[^}]*title:\s*["'])[^"']*(["'])/s,
    (_, pre, post) => `${pre}${titleEsc}${post}`
  );
  src = src.replace(
    /(export const metadata[^=]*=\s*\{[^}]*description:\s*["'])[^"']*(["'])/s,
    (_, pre, post) => `${pre}${descEsc}${post}`
  );

  // Update h1 in const meta object
  const h1Esc = refreshed.h1.replace(/"/g, '\\"');
  src = src.replace(
    /(const meta = \{[\s\S]*?title:\s*["'])[^"']*(["'])/,
    (_, pre, post) => `${pre}${h1Esc}${post}`
  );

  fs.writeFileSync(filePath, src, 'utf8');
  return true;
}

/**
 * Update the metadata export on an existing Next.js page (for meta quick wins).
 *
 * Rewrites the `export const metadata: Metadata` block with new title/description.
 * Leaves all other file content untouched.
 *
 * @param {string} filePath  - absolute path to the page.tsx
 * @param {string} newTitle  - new SEO title
 * @param {string} newDesc   - new meta description
 * @returns {boolean} true if updated, false if metadata block not found
 */
export function updateNextJsPageMeta(filePath, newTitle, newDesc) {
  if (!fs.existsSync(filePath)) return false;

  const source = fs.readFileSync(filePath, 'utf8');

  // Replace title and description inside the metadata export block
  // This regex handles both single and multi-line metadata objects
  const updatedTitle = source.replace(
    /(export const metadata[^{]*\{[^}]*title:\s*["'`])[^"'`]*(["'`])/s,
    (_, prefix, suffix) => `${prefix}${newTitle.replace(/"/g, '\\"')}${suffix}`
  );

  if (updatedTitle === source) return false; // nothing matched

  const updatedDesc = updatedTitle.replace(
    /(export const metadata[^{]*\{[^}]*description:\s*["'`])[^"'`]*(["'`])/s,
    (_, prefix, suffix) => `${prefix}${newDesc.replace(/"/g, '\\"')}${suffix}`
  );

  fs.writeFileSync(filePath, updatedDesc, 'utf8');
  return true;
}

/**
 * Resolve the file path for a given URL path on a Next.js App Router site.
 * e.g. '/blog/google-ads-guide' → 'app/blog/google-ads-guide/page.tsx'
 *
 * Returns null if no matching file is found.
 */
export function resolveNextJsPage(repoPath, urlPath) {
  const clean = urlPath.replace(/^\/|\/$/g, '') || '';
  const candidates = [
    path.join(repoPath, 'app', clean, 'page.tsx'),
    path.join(repoPath, 'app', clean, 'page.ts'),
    path.join(repoPath, 'app', 'page.tsx'), // homepage
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Reorder the blog listing page: top performers first (by GSC clicks+impressions),
 * then remaining posts sorted by date descending.
 *
 * @param {object} clientConfig
 * @param {object} gscData - from pullGSCData()
 * @param {number} topCount - number of featured posts (default: 1)
 * @returns {{ reordered: boolean, topSlugs: string[] }}
 */
export async function reorderBlogListing(clientConfig, gscData, topCount = 1) {
  const githubRepo = clientConfig.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  if (!githubRepo || !token) throw new Error('githubRepo + GITHUB_TOKEN required');

  const blogDir = getBlogDir(clientConfig);
  const listingPath = `app/${blogDir}/page.tsx`;
  const source = await githubGetFileContent(githubRepo, listingPath, token);
  if (!source) throw new Error('Blog listing page not found');

  // Extract the posts array string
  const postsMatch = source.match(/const posts = \[([\s\S]*?)\];\n/);
  if (!postsMatch) throw new Error('Could not find posts array in blog listing');

  // Parse individual post objects
  const postBlocks = [];
  const blockRegex = /\{[^{}]*slug:\s*"([^"]+)"[^{}]*\}/gs;
  let match;
  while ((match = blockRegex.exec(postsMatch[1])) !== null) {
    const block = match[0];
    const slug = match[1];
    const dateISOMatch = block.match(/dateISO:\s*"([^"]+)"/);
    postBlocks.push({
      slug,
      dateISO: dateISOMatch?.[1] || '2000-01-01',
      raw: block,
    });
  }

  if (!postBlocks.length) throw new Error('No posts found in listing');

  // Build GSC performance lookup ; fuzzy match by slug words in URL path
  const gscPages = gscData?.current?.topPages || [];
  const stopWords = new Set(['the', 'and', 'for', 'how', 'to', 'a', 'an', 'in', 'of', 'is', 'your', 'that', 'what', 'why']);
  const slugWords = (s) => s.split('-').filter((w) => w.length > 2 && !stopWords.has(w));
  const perfMap = new Map();

  for (const page of gscPages) {
    const url = page.keys?.[0] || '';
    const urlPath = url.replace(/^https?:\/\/[^/]+/, '').replace(/\/$/, '').toLowerCase();
    const urlWords = new Set(slugWords(urlPath.replace(/\//g, '-')));
    if (urlWords.size < 2) continue;

    for (const pb of postBlocks) {
      const postWords = slugWords(pb.slug);
      if (postWords.length < 2) continue;
      // Count how many slug words appear in the URL
      const matches = postWords.filter((w) => urlWords.has(w)).length;
      const overlap = matches / postWords.length;
      // Require at least 60% word overlap
      if (overlap >= 0.6) {
        const score = (page.clicks || 0) * 10 + (page.impressions || 0);
        const existing = perfMap.get(pb.slug) || 0;
        if (score > existing) perfMap.set(pb.slug, score);
      }
    }
  }

  // Split into top performers vs rest
  const scored = postBlocks.map((pb) => ({
    ...pb,
    score: perfMap.get(pb.slug) || 0,
  }));

  // Top N by performance score (only include posts that actually have data)
  const withData = scored.filter((p) => p.score > 0).sort((a, b) => b.score - a.score);
  const top = withData.slice(0, topCount);
  const topSlugs = new Set(top.map((p) => p.slug));

  // Rest sorted by date descending
  const rest = scored.filter((p) => !topSlugs.has(p.slug)).sort((a, b) => b.dateISO.localeCompare(a.dateISO));

  const reordered = [...top, ...rest];

  // Check if order actually changed
  const currentOrder = postBlocks.map((p) => p.slug).join(',');
  const newOrder = reordered.map((p) => p.slug).join(',');
  if (currentOrder === newOrder) {
    return { reordered: false, topSlugs: top.map((p) => p.slug) };
  }

  // Rebuild the posts array
  const newPostsArray = reordered.map((p) => '  ' + p.raw.replace(/^\s+/, '')).join(',\n');
  const newSource = source.replace(
    /const posts = \[([\s\S]*?)\];\n/,
    'const posts = [\n' + newPostsArray + '\n];\n'
  );

  await githubPutFile(githubRepo, listingPath, newSource, 'SEO: reorder blog listing by performance', token);
  return { reordered: true, topSlugs: top.map((p) => p.slug) };
}

/**
 * Push a /blog/calendar page to the client's repo showing scheduled content.
 * @param {object} clientConfig
 * @param {object} schedule - content-schedule.json data
 * @param {string} monthLabel - 'YYYY-MM'
 */
export async function pushContentCalendarPage(clientConfig, schedule, monthLabel) {
  const githubRepo = clientConfig.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
  const token = process.env.GITHUB_TOKEN;
  if (!githubRepo || !token) throw new Error('githubRepo + GITHUB_TOKEN required');
  const blogDir = getBlogDir(clientConfig);

  const monthFormatted = new Date(`${monthLabel}-01`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  const posts = schedule.posts
    .filter((p) => p.status !== 'error')
    .map((p) => {
      const d = new Date(p.publishDate + 'T00:00:00');
      return {
        title: p.title.replace(/"/g, '\\"'),
        publishDate: p.publishDate,
        publishDateFormatted: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }),
        status: p.status,
        slug: p.slug,
      };
    });

  const postsJSON = JSON.stringify(posts, null, 2);
  const clientName = clientConfig.name.replace(/"/g, '\\"');

  const lines = [
    'import type { Metadata } from "next";',
    'import Link from "next/link";',
    '',
    'export const metadata: Metadata = {',
    '  title: "Content Calendar ; ' + clientName + '",',
    '  description: "Upcoming blog content scheduled for ' + monthFormatted + '. See what\'s coming next.",',
    '};',
    '',
    'const posts = ' + postsJSON + ';',
    '',
    'const statusLabel = (s: string) => {',
    '  if (s === "published") return { text: "Published", bg: "rgba(45,138,69,0.1)", color: "#2D8A45" };',
    '  if (s === "pending") return { text: "Scheduled", bg: "rgba(37,99,235,0.08)", color: "#2563eb" };',
    '  if (s === "pending_review") return { text: "In Review", bg: "rgba(245,158,11,0.1)", color: "#d97706" };',
    '  return { text: s, bg: "rgba(0,0,0,0.05)", color: "rgba(0,0,0,0.5)" };',
    '};',
    '',
    'export default function ContentCalendar() {',
    '  return (',
    '    <>',
    '      <section style={{ paddingTop: "120px", paddingBottom: "48px", background: "#fff", borderBottom: "1px solid rgba(0,0,0,0.07)" }}>',
    '        <div className="container">',
    '          <p className="section-label">Content Calendar</p>',
    '          <h1',
    '            style={{',
    '              fontFamily: "\'Barlow\', sans-serif",',
    '              fontWeight: 900,',
    '              fontSize: "clamp(40px, 6vw, 64px)",',
    '              textTransform: "uppercase",',
    '              letterSpacing: "-0.03em",',
    '              lineHeight: 0.95,',
    '              color: "#0a0a0a",',
    '              marginBottom: "16px",',
    '            }}',
    '          >',
    '            What&apos;s Coming<br />',
    '            <span style={{ color: "#2D8A45" }}>' + monthFormatted + '</span>',
    '          </h1>',
    '          <p style={{ fontSize: "16px", color: "rgba(0,0,0,0.5)", lineHeight: 1.7, maxWidth: "520px" }}>',
    '            Our content roadmap for the month ; new articles rolling out on a regular schedule.',
    '          </p>',
    '        </div>',
    '      </section>',
    '',
    '      <section style={{ paddingTop: "48px", paddingBottom: "100px", background: "#f7f7f7" }}>',
    '        <div className="container" style={{ maxWidth: "720px" }}>',
    '          {posts.map((post) => {',
    '            const st = statusLabel(post.status);',
    '            const isLive = post.status === "published";',
    '            const Wrapper = isLive ? Link : "div";',
    `            const wrapperProps = isLive ? { href: \`/${blogDir}/\${post.slug}\` } : {};`,
    '            return (',
    '              <Wrapper',
    '                key={post.slug}',
    '                {...wrapperProps}',
    '                style={{',
    '                  display: "flex",',
    '                  alignItems: "flex-start",',
    '                  gap: "20px",',
    '                  padding: "24px 0",',
    '                  borderBottom: "1px solid rgba(0,0,0,0.07)",',
    '                  textDecoration: "none",',
    '                  color: "inherit",',
    '                }}',
    '              >',
    '                <div style={{ minWidth: "80px", textAlign: "center", paddingTop: "2px" }}>',
    '                  <div style={{ fontFamily: "\'Barlow\', sans-serif", fontWeight: 800, fontSize: "14px", color: "#2563eb", textTransform: "uppercase", letterSpacing: "0.02em" }}>',
    '                    {post.publishDateFormatted}',
    '                  </div>',
    '                </div>',
    '                <div style={{ flex: 1 }}>',
    '                  <h3 style={{ fontFamily: "\'Barlow\', sans-serif", fontWeight: 800, fontSize: "16px", textTransform: "uppercase", letterSpacing: "-0.01em", lineHeight: 1.25, color: "#0a0a0a", marginBottom: "6px" }}>',
    '                    {post.title}',
    '                  </h3>',
    '                  <span style={{ fontSize: "10px", fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: st.color, background: st.bg, padding: "3px 8px", borderRadius: "100px" }}>',
    '                    {st.text}',
    '                  </span>',
    '                </div>',
    '              </Wrapper>',
    '            );',
    '          })}',
    '        </div>',
    '      </section>',
    '    </>',
    '  );',
    '}',
  ];

  const content = lines.join('\n') + '\n';
  const filePath = `app/${blogDir}/calendar/page.tsx`;
  await githubPutFile(githubRepo, filePath, content, 'SEO: update content calendar for ' + monthLabel, token);
  return { filePath, postCount: posts.length };
}

/**
 * After merging a scheduled branch to main, update the blog listing page
 * to include the newly published post.
 *
 * Reads the post's metadata from the merged page.tsx on main, then injects
 * a listing entry at the top of the posts array.
 *
 * @param {string} githubRepo - 'owner/repo'
 * @param {string} slug       - post slug
 * @param {object} clientConfig - client configuration
 * @param {string} token       - GitHub token
 * @returns {{ updated: boolean }}
 */
export async function updateListingAfterPublish(githubRepo, slug, clientConfig, token) {
  const blogDir = getBlogDir(clientConfig);
  const postPath = `app/${blogDir}/${slug}/page.tsx`;

  // Read post metadata from main (already merged)
  const postSource = await githubGetFileContent(githubRepo, postPath, token);
  if (!postSource) return { updated: false };

  const metaBlock = postSource.match(/const meta = \{([\s\S]*?)\};/);
  if (!metaBlock) return { updated: false };
  const block = metaBlock[1];

  // Previous version used `[^"'\`]+` which stopped matching at the first
  // apostrophe inside the string ; e.g. a description starting with
  // "What's a good ROAS..." got truncated to "What" on the listing card.
  // This helper matches proper string literals that respect escaped quotes
  // and allow unescaped apostrophes inside double-quoted strings (and vice
  // versa).
  const get = (key) => {
    const mDouble = block.match(new RegExp(`${key}:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    if (mDouble) return mDouble[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    const mSingle = block.match(new RegExp(`${key}:\\s*'((?:[^'\\\\]|\\\\.)*)'`));
    if (mSingle) return mSingle[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
    const mBacktick = block.match(new RegExp(`${key}:\\s*\`((?:[^\`\\\\]|\\\\.)*)\``));
    if (mBacktick) return mBacktick[1].replace(/\\`/g, '`').replace(/\\\\/g, '\\');
    return null;
  };

  const category = get('category');
  const title = get('title');
  const description = get('description');
  const date = get('date');
  const dateISO = get('dateISO');
  const readTime = get('readTime');

  if (!title || !slug) return { updated: false };

  const entry = `  {\n` +
    `    category: "${(category || 'Marketing').replace(/"/g, '\\"')}",\n` +
    `    title: "${title.replace(/"/g, '\\"')}",\n` +
    `    summary: "${(description || '').replace(/"/g, '\\"')}",\n` +
    `    date: "${date || ''}",\n` +
    `    dateISO: "${dateISO || ''}",\n` +
    `    readTime: "${readTime || ''}",\n` +
    `    slug: "${slug}",\n` +
    `  },`;

  // Read current listing from main
  const listingPath = `app/${blogDir}/page.tsx`;
  const listingSource = await githubGetFileContent(githubRepo, listingPath, token);
  if (!listingSource) return { updated: false };

  const marker = 'const posts = [';
  const idx = listingSource.indexOf(marker);
  if (idx === -1) return { updated: false };

  // Check if this slug is already in the listing
  if (listingSource.includes(`slug: "${slug}"`)) return { updated: false };

  // Insert AFTER the featured post (index 1) rather than at index 0.
  // The blog listing page renders posts[0] as the Featured card; prepending
  // new posts there made every fresh publish the featured regardless of
  // traffic. The reorder job runs separately (reorderBlogListing) and
  // promotes the actual top-performer to index 0 based on GSC data.
  const postsStart = idx + marker.length;

  // Find the end of the first post object so we can insert right after it.
  // Scan from postsStart for a top-level `},` ; the closing brace of the
  // first post's object literal. Walks a depth counter so nested braces
  // (e.g. in nextjs config objects) don't fool us.
  let depth = 0;
  let firstPostEnd = -1;
  let i = postsStart;
  while (i < listingSource.length) {
    const ch = listingSource[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        // Skip past the trailing comma if present
        let end = i + 1;
        while (end < listingSource.length && /[\s,]/.test(listingSource[end])) {
          if (listingSource[end] === ',') { end += 1; break; }
          end += 1;
        }
        firstPostEnd = end;
        break;
      }
    }
    i += 1;
  }

  // If we can't find a first post (empty listing), fall back to prepending
  // so the post still gets added.
  const insertAt = firstPostEnd > 0 ? firstPostEnd : postsStart;
  const updated = listingSource.slice(0, insertAt) + '\n' + entry + listingSource.slice(insertAt);
  await githubPutFile(githubRepo, listingPath, updated, `SEO: add ${slug} to blog listing`, token);
  return { updated: true };
}
