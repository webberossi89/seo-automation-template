/**
 * scripts/10-implement.js
 * Implement SEO recommendations on client sites.
 *
 * Supports two site types:
 *   WordPress  ; creates drafts via WP REST API, updates AIOSEO meta, injects schema
 *   Next.js    ; writes page.tsx files to repo, updates blog listing, updates metadata exports
 *
 * What it does:
 *   --content    Generate full articles from content calendar
 *   --meta       Update title/description on quick-win pages (positions 5-20)
 *   --schema     Generate missing JSON-LD schema → inject or save as snippets
 *   --refresh    Refresh stale existing posts (uses GSC data to pick targets)
 *   --technical  Auto-fix technical hygiene issues via PR (sitemap canonical,
 *                long titles, incomplete OG, long descriptions)
 *
 * Omit flags to run all phases.
 *
 * Usage:
 *   node scripts/10-implement.js                           # all clients, current month
 *   node scripts/10-implement.js acme-plumbing             # one client
 *   node scripts/10-implement.js acme-plumbing 2026-03     # specific month
 *   node scripts/10-implement.js acme-plumbing --content   # content only
 *
 * WordPress config:
 *   wordpress: { url, username, appPassword, defaultAuthorId }
 *   + one-time functions.php snippet to expose AIOSEO meta via REST (see config/clients.js)
 *
 * Next.js config:
 *   nextjs: { repoPath: '/absolute/path/to/nextjs/repo' }
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import { getMonthTasks, updateTaskStatus } from '../lib/tasks.js';
import {
  testConnection,
  createDraft,
  findPostByPath,
  updatePostOrPage,
  getOrCreateCategory,
} from '../lib/wordpress.js';
import { createNextJsPost, updateNextJsPageMeta, resolveNextJsPage, readPostMeta, readPostContent, refreshNextJsPost, fetchExistingBlogSlugs, injectSchemaIntoLayout, reorderBlogListing } from '../lib/nextjs.js';
import { writeArticle, writeMeta, writeSchema, refreshArticle } from '../lib/content-writer.js';
import { submitUrls } from '../lib/indexing.js';
import { runAutoFixTechnical } from '../lib/auto-fix-technical.js';
import { generateLlmsTxtContent } from '../lib/llms-txt.js';
import { analyzeTopicalAuthority } from '../lib/topical-authority.js';
import {
  githubGetBranchSHA,
  githubCreateBranch,
  githubPutFileOnBranch,
} from '../lib/nextjs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Arg parsing ───────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const clientIdArg = args.find((a) => !a.startsWith('--') && !/^\d{4}-\d{2}$/.test(a));
const monthArg = args.find((a) => /^\d{4}-\d{2}$/.test(a));
const monthLabel = monthArg || getCurrentMonthLabel();

const runAll       = !args.includes('--content') && !args.includes('--meta') && !args.includes('--schema') && !args.includes('--refresh') && !args.includes('--technical');
const runContent   = runAll || args.includes('--content');
const runMeta      = runAll || args.includes('--meta');
const runSchema    = runAll || args.includes('--schema');
const runRefresh   = runAll || args.includes('--refresh');
const runTechnical = runAll || args.includes('--technical');
const forceRun     = args.includes('--force'); // bypass all threshold checks

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a publish schedule spreading posts evenly across the month.
 * Picks from Mondays and Thursdays, then evenly distributes posts across
 * available slots so they never bunch up.
 * @param {string} monthLabel - 'YYYY-MM' (the month to publish into)
 * @param {number} count - number of posts to schedule
 * @returns {string[]} array of 'YYYY-MM-DD' publish dates
 */
function buildPublishSchedule(monthLabel, count) {
  const [y, m] = monthLabel.split('-').map(Number);
  const daysInMonth = new Date(y, m, 0).getDate();
  const fmt = (d) => `${monthLabel}-${String(d).padStart(2, '0')}`;

  // Collect all Mondays (1) and Thursdays (4) in the month
  const slots = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dow = new Date(y, m - 1, d).getDay();
    if (dow === 1 || dow === 4) slots.push(d);
  }

  // Skip dates in the past (keep today if it's a slot)
  const today = new Date().toISOString().slice(0, 10);
  const futureSlots = slots.filter((d) => fmt(d) >= today);

  // Evenly distribute across available slots
  if (futureSlots.length <= count) {
    // Use all slots, then fill remaining with extra weekdays
    const selected = futureSlots.map(fmt);
    if (selected.length < count) {
      // Add Tuesdays and Wednesdays as overflow
      const used = new Set(futureSlots);
      for (let d = 1; d <= daysInMonth && selected.length < count; d++) {
        if (used.has(d)) continue;
        const dateStr = fmt(d);
        if (dateStr < today) continue;
        const dow = new Date(y, m - 1, d).getDay();
        if (dow >= 1 && dow <= 5) { selected.push(dateStr); used.add(d); }
      }
      selected.sort();
    }
    return selected;
  }

  // More slots than posts ; pick evenly spaced ones
  const selected = [];
  const step = futureSlots.length / count;
  for (let i = 0; i < count; i++) {
    selected.push(fmt(futureSlots[Math.round(i * step)]));
  }
  return selected;
}

function loadJSON(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function tick(msg) { process.stdout.write(msg); }
function done(msg = '✓') { console.log(msg); }
function fail(msg) { console.log(`✗ ${msg}`); }
function warn(msg) { console.log(`⚠ ${msg}`); }
function skip(msg) { console.log(`  ↷ ${msg}`); }

/**
 * Persist the in-memory results object to disk. Called incrementally after
 * every push so a Railway redeploy or crash mid-loop doesn't lose state.
 * The next implement run reads this back via loadImplementHistory and skips
 * already-completed work.
 */
function saveResults(results, dataDir) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'implement.json'), JSON.stringify(results, null, 2));
  } catch (err) {
    console.warn(`  ⚠ Failed to persist implement.json: ${err.message}`);
  }
}

/**
 * Append a single post entry to content-schedule.json on the volume,
 * deduping by slug. Called inline inside the content loop after each
 * successful post creation, so progress is durable even if the loop
 * is killed mid-run.
 */
function appendScheduleEntry(post, dataDir, client, monthLabel) {
  try {
    const scheduleFile = path.join(dataDir, 'content-schedule.json');
    const existing = loadJSON(scheduleFile) || { posts: [] };
    if (!existing.posts.find((p) => p.slug === post.slug)) {
      existing.posts.push(post);
    }
    existing.githubRepo = client.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
    existing.clientId = client.id;
    existing.monthLabel = monthLabel;
    existing.updatedAt = new Date().toISOString();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(scheduleFile, JSON.stringify(existing, null, 2));
  } catch (err) {
    console.warn(`  ⚠ Failed to persist schedule entry for ${post.slug}: ${err.message}`);
  }
}

/**
 * Wrap each results array with a Proxy that auto-persists implement.json
 * after every push. Other array operations (filter, length, indexing)
 * pass through unchanged. This is how we make the entire implement run
 * crash-tolerant without touching every push call site.
 */
function makeAutoPersist(results, dataDir) {
  for (const key of ['content', 'metaUpdates', 'schemaInjections', 'refreshes']) {
    const arr = results[key];
    results[key] = new Proxy(arr, {
      get(target, prop) {
        if (prop === 'push') {
          return (...items) => {
            const r = target.push(...items);
            saveResults(results, dataDir);
            return r;
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }
  return results;
}

/**
 * Load all implement.json files across every month for a client.
 * Returns a history object with quick-lookup sets and maps.
 *
 * history.createdSlugs  ; Set of all post slugs ever created (content phase)
 * history.updatedUrls   ; Map<url, { month, title, description }> of meta updates
 * history.handledSchemas ; Map<schemaType, { month, method }> of schema work
 */
function loadImplementHistory(clientId) {
  const ROOT = path.join(__dirname, '..');
  const dataRoot = path.join(ROOT, 'data', clientId);
  const history = { createdSlugs: new Set(), updatedUrls: new Map(), handledSchemas: new Map() };

  if (!fs.existsSync(dataRoot)) return history;

  const months = fs.readdirSync(dataRoot).filter((d) => /^\d{4}-\d{2}$/.test(d)).sort();

  for (const month of months) {
    const record = loadJSON(path.join(dataRoot, month, 'implement.json'));
    if (record) {
      for (const c of record.content || []) {
        if (c.slug) history.createdSlugs.add(c.slug);
        // WP drafts store slug on the article object
        if (c.wpPostId && c.targetKeyword) {
          // derive slug from seoTitle or h1 as best-effort
          const s = (c.h1 || c.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          if (s) history.createdSlugs.add(s);
        }
      }

      for (const m of record.metaUpdates || []) {
        if (m.url && m.status === 'updated') {
          history.updatedUrls.set(m.url, { month, title: m.newTitle, description: m.newDescription });
        }
      }

      for (const s of record.schemaInjections || []) {
        if (s.type && s.status !== 'error') {
          history.handledSchemas.set(s.type, { month, method: s.method || s.status });
        }
      }
    }

    // Also seed createdSlugs from content-schedule.json ; that file is the
    // most reliable record of which posts were actually pushed to GitHub,
    // and it's the one that survives a partial implement.json write.
    const schedule = loadJSON(path.join(dataRoot, month, 'content-schedule.json'));
    for (const post of schedule?.posts || []) {
      if (post.slug) history.createdSlugs.add(post.slug);
    }
  }

  return history;
}

/**
 * How different are two strings? Returns a character-count delta.
 * Used to decide whether a meta rewrite is meaningful.
 */
function metaDiff(a = '', b = '') {
  // Count words in common vs total unique words ; simple but good enough
  const wordsA = new Set(a.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean));
  const wordsB = new Set(b.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean));
  const union = new Set([...wordsA, ...wordsB]);
  const intersection = [...wordsA].filter((w) => wordsB.has(w)).length;
  const similarity = union.size === 0 ? 1 : intersection / union.size;
  return 1 - similarity; // 0 = identical, 1 = completely different
}

/**
 * Parse the current title and description out of a Next.js page.tsx metadata export.
 */
function readCurrentNextJsMeta(filePath) {
  if (!fs.existsSync(filePath)) return { title: '', description: '' };
  const src = fs.readFileSync(filePath, 'utf8');

  const titleMatch = src.match(/export const metadata[^{]*\{[^}]*title:\s*["'`]([^"'`]*)/s);
  const descMatch  = src.match(/export const metadata[^{]*\{[^}]*description:\s*["'`]([^"'`]*)/s);

  return {
    title:       titleMatch?.[1] || '',
    description: descMatch?.[1]  || '',
  };
}

// Refresh thresholds ; tune per client if needed
const REFRESH_THRESHOLDS = {
  minImpressions:   50,    // not worth refreshing pages nobody sees
  maxPosition:      35,    // if it's ranking beyond 35 it needs more than a refresh
  minAgeMonths:     6,     // don't refresh content newer than 6 months
  positionDropMin:  3,     // flag if position dropped by at least this many spots
  lowCtrAtPosition: 0.02,  // flag if CTR < 2% despite ranking in pos 5-20
  staleAfterDays:   120,   // don't re-refresh within 120 days
  maxSplitCap:      4,     // hard ceiling: never more than 4 refreshes regardless of total budget
};

/**
 * Compute the new/refresh content budget for a client.
 *
 * Budget = contentCalendarArticles (default 8), split 50/50 with a hard cap of 4 on each side.
 * Unused refresh slots roll over to new content (if fewer pages qualify for refresh).
 *
 * e.g. 8 articles total → maxRefresh=4, maxNew=4
 *      4 articles total → maxRefresh=2, maxNew=2
 *     12 articles total → maxRefresh=4, maxNew=8 (cap kicks in)
 *
 * Returns { maxNew, maxRefresh, total }
 */
function computeContentBudget(client, actualRefreshCount = null) {
  const total      = client.contentCalendarArticles || 8;
  const maxRefresh = Math.min(REFRESH_THRESHOLDS.maxSplitCap, Math.floor(total / 2));

  // If we already know how many refreshes actually ran, roll unused slots to new
  const usedRefresh = actualRefreshCount !== null ? Math.min(actualRefreshCount, maxRefresh) : maxRefresh;
  const maxNew      = total - usedRefresh;

  return { maxNew, maxRefresh, total, usedRefresh };
}

/**
 * Identify which existing pages are candidates for a content refresh.
 *
 * Uses three signals:
 *   1. GSC position decline (current vs prior period)
 *   2. Low CTR for a page ranking in a visible position
 *   3. Content age (Next.js only ; reads dateISO from page.tsx)
 *
 * Returns an array sorted by priority (highest first), capped at maxRefresh.
 */
function identifyRefreshCandidates(gscData, repoPath, history, maxRefresh, blogDir = 'blog') {
  const { minImpressions, maxPosition, positionDropMin, lowCtrAtPosition, staleAfterDays } = REFRESH_THRESHOLDS;

  const current  = gscData?.current?.topPages  || [];
  const prior    = gscData?.prior?.topPages     || [];

  // Build prior position map: url → position
  const priorPosMap = {};
  for (const p of prior) {
    const url = p.keys?.[0];
    if (url) priorPosMap[url] = p.position;
  }

  const staleCutoff = new Date();
  staleCutoff.setDate(staleCutoff.getDate() - staleAfterDays);

  const candidates = [];

  for (const page of current) {
    const url = page.keys?.[0];
    if (!url) continue;
    if (page.impressions < minImpressions) continue;
    if (page.position > maxPosition) continue;

    let urlPath;
    try { urlPath = new URL(url).pathname; } catch { urlPath = url; }

    // Skip homepage and non-blog pages for content refresh (meta handles those)
    if (urlPath === '/' || !urlPath.includes(`/${blogDir}/`)) continue;

    const reasons   = [];
    let   priority  = 0;

    // Signal 1: Position decline
    const priorPos = priorPosMap[url];
    if (priorPos && (page.position - priorPos) >= positionDropMin) {
      reasons.push(`position dropped ${priorPos.toFixed(1)} → ${page.position.toFixed(1)}`);
      priority += Math.round((page.position - priorPos) * 2);
    }

    // Signal 2: Low CTR at a visible ranking
    if (page.position <= 20 && page.ctr < lowCtrAtPosition) {
      reasons.push(`CTR ${(page.ctr * 100).toFixed(1)}% at pos ${page.position.toFixed(1)}`);
      priority += 3;
    }

    // Signal 3: Content age (Next.js only ; check the source file)
    if (repoPath) {
      const filePath = path.join(repoPath, 'app', blogDir, urlPath.replace(new RegExp(`^/${blogDir}/`), '').replace(/\/$/, ''), 'page.tsx');
      if (fs.existsSync(filePath)) {
        const meta = readPostMeta(filePath);
        if (meta?.dateISO) {
          const ageMs     = Date.now() - new Date(meta.dateISO).getTime();
          const ageMonths = Math.floor(ageMs / (1000 * 60 * 60 * 24 * 30));
          if (ageMonths >= REFRESH_THRESHOLDS.minAgeMonths) {
            reasons.push(`${ageMonths} months old`);
            priority += Math.min(ageMonths, 12); // cap contribution at 12 pts
          }
        }
      }
    }

    if (reasons.length === 0) continue;

    // Skip if refreshed recently
    if (!forceRun && history.updatedUrls.has(`refresh:${url}`)) {
      const prev = history.updatedUrls.get(`refresh:${url}`);
      if (new Date(`${prev.month}-01`) >= staleCutoff) continue;
    }

    candidates.push({
      url, urlPath,
      reasons,
      priority,
      position:      page.position,
      priorPosition: priorPos || null,
      impressions:   page.impressions,
      ctr:           page.ctr,
    });
  }

  return candidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, forceRun ? candidates.length : maxRefresh);
}

// ── Phase: Content ─────────────────────────────────────────────────────────────

async function implementContent(client, wp, analysis, dataDir, results, history, maxNew) {
  const calendar = analysis.contentCalendar;
  if (!calendar?.length) { console.log('  No content calendar found ; skipping content phase'); return; }

  const budget = maxNew ?? calendar.length;
  console.log(`\n  📝 Content ; up to ${budget} of ${calendar.length} planned articles (budget: ${budget} new slots)`);

  // Get or create an "SEO Content" category for blog posts
  let categoryId = null;
  try {
    categoryId = await getOrCreateCategory(wp, 'SEO Content');
  } catch { /* category optional */ }

  let newCreated = 0;

  for (const item of calendar) {
    tick(`    [W${item.week}] "${item.title}" ... `);
    try {
      // ── Threshold: new content budget (split with refresh) ──────────────────
      if (!forceRun && newCreated >= budget) {
        done(`↷ new content budget reached (${budget}/${calendar.length} slots used ; remainder deferred)`);
        results.content.push({ title: item.title, status: 'skipped', reason: 'budget_reached' });
        continue;
      }

      // ── Threshold: skip if a similar slug was already published ────────────
      if (!forceRun) {
        const candidateSlug = (item.title || item.targetKeyword || '')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (history.createdSlugs.has(candidateSlug)) {
          done(`↷ already created (${candidateSlug})`);
          results.content.push({ title: item.title, status: 'skipped', reason: 'already_created', slug: candidateSlug });
          continue;
        }
      }

      const article = await writeArticle(client, item);

      // ── Threshold: skip if the auto-generated slug already exists ───────────
      if (!forceRun && history.createdSlugs.has(article.suggestedSlug)) {
        done(`↷ slug exists (${article.suggestedSlug})`);
        results.content.push({ title: item.title, status: 'skipped', reason: 'slug_exists', slug: article.suggestedSlug });
        continue;
      }

      // Build full HTML content
      let fullContent = article.content;

      // For FAQ-format articles: append FAQPage JSON-LD directly in the post content
      if (item.aiFormat === 'faq' && article.faqItems?.length > 0) {
        const faqSchema = {
          '@context': 'https://schema.org',
          '@type': 'FAQPage',
          mainEntity: article.faqItems.map((f) => ({
            '@type': 'Question',
            name: f.question,
            acceptedAnswer: { '@type': 'Answer', text: f.answer },
          })),
        };
        fullContent += `\n\n<!-- FAQPage Schema -->\n<script type="application/ld+json">\n${JSON.stringify(faqSchema, null, 2)}\n</script>`;
      }

      // Decide post vs page
      const isPage = ['service page', 'landing page'].includes(item.contentType);

      const draft = await createDraft(wp, {
        type: isPage ? 'page' : 'post',
        title: article.h1,
        content: fullContent,
        slug: article.suggestedSlug,
        categories: categoryId && !isPage ? [categoryId] : [],
        meta: {
          _aioseo_title:       article.seoTitle,
          _aioseo_description: article.metaDescription,
          _aioseo_keywords:    article.focusKeyphrase,
        },
      });

      const editUrl = `${wp.url.replace(/\/$/, '')}/wp-admin/post.php?post=${draft.id}&action=edit`;
      done(`✓ Draft #${draft.id}`);

      results.content.push({
        week:           item.week,
        h1:             article.h1,
        targetKeyword:  item.targetKeyword,
        contentType:    item.contentType,
        aiFormat:       item.aiFormat,
        wpPostId:       draft.id,
        wpEditUrl:      editUrl,
        seoTitle:       article.seoTitle,
        metaDescription:article.metaDescription,
        status:         'draft',
      });
      newCreated++;

    } catch (err) {
      fail(err.message);
      results.content.push({ title: item.title, status: 'error', error: err.message });
    }
  }
}

// ── Thresholds ─────────────────────────────────────────────────────────────────

// Meta update thresholds ; tune these as needed
const META_THRESHOLDS = {
  minPosition:    5,    // don't touch pages already in top 5 (they're working)
  maxPosition:    25,   // don't bother below pos 25 (meta alone won't move the needle)
  minImpressions: 30,   // needs at least 30 impressions/month to be worth updating
  maxCtr:         0.05, // skip if CTR > 5% ; already performing well, don't risk regression
  staleAfterDays: 90,   // don't re-update a page that was updated within 90 days
  minWordDiff:    0.20, // skip if proposed meta is <20% different from current (not a real improvement)
};

// ── Phase: Meta ────────────────────────────────────────────────────────────────

async function implementMeta(client, wp, gscData, results, history) {
  if (!gscData) { console.log('  No GSC data found ; skipping meta phase'); return; }

  const { minPosition, maxPosition, minImpressions, maxCtr, staleAfterDays } = META_THRESHOLDS;

  // Target pages in the quick-win range
  const candidates = (gscData.current?.topPages || [])
    .filter((p) => p.position >= minPosition && p.position <= maxPosition && p.impressions >= minImpressions)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  if (!candidates.length) { console.log('  No quick-win pages found ; skipping meta phase'); return; }

  console.log(`\n  🏷  Meta ; ${candidates.length} candidates (pos ${minPosition}–${maxPosition}, ≥${minImpressions} impr)`);

  const staleCutoff = new Date();
  staleCutoff.setDate(staleCutoff.getDate() - staleAfterDays);

  for (const page of candidates) {
    const pageUrl = page.keys?.[0];
    if (!pageUrl) continue;

    let urlPath;
    try { urlPath = new URL(pageUrl).pathname; } catch { urlPath = pageUrl; }

    tick(`    ${urlPath} (pos ${page.position?.toFixed(1)}, ${page.impressions} impr) ... `);

    // ── Threshold: CTR already high ─────────────────────────────────────────
    if (!forceRun && page.ctr >= maxCtr) {
      done(`↷ CTR ${(page.ctr * 100).toFixed(1)}% ; already performing well`);
      results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'high_ctr', ctr: page.ctr });
      continue;
    }

    // ── Threshold: updated recently ─────────────────────────────────────────
    if (!forceRun && history.updatedUrls.has(pageUrl)) {
      const prev = history.updatedUrls.get(pageUrl);
      const prevDate = new Date(`${prev.month}-01`);
      if (prevDate >= staleCutoff) {
        done(`↷ updated ${prev.month} ; within ${staleAfterDays}d window`);
        results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'recently_updated', lastMonth: prev.month });
        continue;
      }
    }

    try {
      const post = await findPostByPath(wp, urlPath);
      if (!post) { warn('not found in WP'); results.metaUpdates.push({ url: pageUrl, status: 'not_found' }); continue; }

      // Infer primary keyword from the URL path
      const inferredKeyword = urlPath
        .replace(/^\/|\/$/g, '')
        .replace(/-/g, ' ')
        .replace(/\//g, ' ');

      const meta = await writeMeta(client, pageUrl, inferredKeyword, page.position, page.impressions);

      // ── Threshold: similarity check (WP ; compare against previous implement record)
      if (!forceRun && history.updatedUrls.has(pageUrl)) {
        const prev = history.updatedUrls.get(pageUrl);
        const titleDiff = metaDiff(prev.title || '', meta.seoTitle);
        const descDiff  = metaDiff(prev.description || '', meta.metaDescription);
        if (titleDiff < META_THRESHOLDS.minWordDiff && descDiff < META_THRESHOLDS.minWordDiff) {
          done(`↷ proposed meta <${Math.round(META_THRESHOLDS.minWordDiff * 100)}% different from last update`);
          results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'insufficient_change' });
          continue;
        }
      }

      await updatePostOrPage(wp, post, {
        meta: {
          _aioseo_title:       meta.seoTitle,
          _aioseo_description: meta.metaDescription,
        },
      });

      done();
      results.metaUpdates.push({
        url:             pageUrl,
        wpPostId:        post.id,
        position:        page.position,
        impressions:     page.impressions,
        newTitle:        meta.seoTitle,
        newDescription:  meta.metaDescription,
        status:          'updated',
      });

    } catch (err) {
      fail(err.message);
      results.metaUpdates.push({ url: pageUrl, status: 'error', error: err.message });
    }
  }
}

// ── Phase: Schema ──────────────────────────────────────────────────────────────

async function implementSchema(client, wp, crawlData, dataDir, results, history) {
  if (!crawlData?.schemaAudit) { console.log('  No schema audit data ; skipping schema phase'); return; }

  const sa = crawlData.schemaAudit;
  const missing = [...sa.missingCritical, ...sa.missingHigh];
  if (!missing.length) { console.log('  No missing schema ; skipping schema phase'); return; }

  // Filter out schema types already handled in a previous month
  const toProcess = forceRun
    ? missing
    : missing.filter((s) => {
        if (history.handledSchemas.has(s.type)) {
          skip(`${s.type} ; already handled (${history.handledSchemas.get(s.type).month})`);
          results.schemaInjections.push({ type: s.type, status: 'skipped', reason: 'already_handled' });
          return false;
        }
        return true;
      });

  if (!toProcess.length) { console.log('  All schema types already handled ; skipping schema phase'); return; }

  console.log(`\n  🔧 Schema ; ${toProcess.length} types to inject (${missing.length - toProcess.length} already done)`);

  // Map schema types to their best target page
  const schemaPageMap = {
    Organization:   '/',
    LocalBusiness:  '/',
    WebSite:        '/',
    FAQPage:        '/faq',
    Service:        '/services',
    Article:        '/blog',
    BlogPosting:    '/blog',
    HowTo:          '/blog',
    BreadcrumbList: '/',
    Person:         '/about',
  };

  // Also check if snippet file already exists from a previous run in this month
  const alreadyHaveSnippet = (schemaType) =>
    fs.existsSync(path.join(dataDir, `schema-${schemaType.toLowerCase()}.html`));

  // Site-wide schema types ; safer to provide as snippets than to modify homepage content
  const siteWideTypes = new Set(['Organization', 'LocalBusiness', 'WebSite', 'BreadcrumbList']);

  for (const schema of toProcess) {
    const targetPath = schemaPageMap[schema.type] || '/';
    const targetUrl = `https://${client.domain}${targetPath}`;

    // ── Threshold: snippet already written this month ───────────────────────
    if (!forceRun && alreadyHaveSnippet(schema.type)) {
      skip(`${schema.type} snippet already exists this month`);
      results.schemaInjections.push({ type: schema.type, status: 'skipped', reason: 'snippet_exists' });
      continue;
    }

    tick(`    ${schema.type} → ${targetPath} ... `);

    try {
      const jsonLd = await writeSchema(client, schema.type, targetUrl);
      const schemaBlock = `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2)}\n</script>`;

      if (siteWideTypes.has(schema.type)) {
        // Save as a snippet file ; safer than modifying homepage content directly.
        // Add via AIOSEO → General Settings → Webmaster Tools → Header Scripts,
        // or via WPCode plugin, or paste into theme functions.php wrapped in wp_head action.
        const snippetFile = path.join(dataDir, `schema-${schema.type.toLowerCase()}.html`);
        fs.writeFileSync(snippetFile, schemaBlock);
        done(`✓ snippet saved → ${path.basename(snippetFile)}`);
        results.schemaInjections.push({
          type:        schema.type,
          targetPage:  targetUrl,
          method:      'snippet_file',
          snippetPath: snippetFile,
          instruction: `Add this script tag via AIOSEO → General Settings → Webmaster Tools → Header Scripts, or WPCode plugin.`,
          status:      'snippet_provided',
        });

      } else {
        // Page-specific schema: find the post/page and append to content
        const post = await findPostByPath(wp, targetPath);

        if (!post) {
          warn(`target page not found in WP`);
          // Save snippet as fallback
          const snippetFile = path.join(dataDir, `schema-${schema.type.toLowerCase()}.html`);
          fs.writeFileSync(snippetFile, schemaBlock);
          results.schemaInjections.push({ type: schema.type, targetPage: targetUrl, status: 'page_not_found', snippetPath: snippetFile });
          continue;
        }

        // Check we haven't already injected this type
        const existingContent = post.content?.rendered || '';
        if (existingContent.includes(`"@type":"${schema.type}"`)) {
          done(`already present`);
          results.schemaInjections.push({ type: schema.type, targetPage: targetUrl, status: 'already_present' });
          continue;
        }

        await updatePostOrPage(wp, post, {
          content: existingContent + '\n\n' + schemaBlock,
        });

        done(`✓ injected into #${post.id}`);
        results.schemaInjections.push({
          type:       schema.type,
          targetPage: targetUrl,
          wpPostId:   post.id,
          method:     'content_injection',
          status:     'injected',
        });
      }

    } catch (err) {
      fail(err.message);
      results.schemaInjections.push({ type: schema.type, targetPage: targetUrl, status: 'error', error: err.message });
    }
  }
}

// ── Next.js Phase: Content ────────────────────────────────────────────────────

async function implementNextJsContent(client, analysis, dataDir, results, history, maxNew, monthLabel) {
  const calendar = analysis.contentCalendar;
  if (!calendar?.length) { console.log('  No content calendar found ; skipping content phase'); return; }

  // Guard: skip if content was already created this month
  const scheduleFile = path.join(dataDir, 'content-schedule.json');
  if (!forceRun && fs.existsSync(scheduleFile)) {
    const existing = loadJSON(scheduleFile);
    if (existing?.posts?.length) {
      console.log(`\n  📝 Content already created for ${monthLabel} (${existing.posts.length} posts scheduled) ; skipping`);
      console.log(`     To recreate, run with --force`);
      return;
    }
  }

  const budget = maxNew ?? calendar.length;
  console.log(`\n  📝 Content (Next.js) ; up to ${budget} of ${calendar.length} planned articles → scheduled across ${monthLabel}`);

  // ── Seed history from actual repo so we never duplicate even without implement.json ──
  const liveRepoSlugs = await fetchExistingBlogSlugs(client);
  if (liveRepoSlugs.size > 0) {
    let added = 0;
    for (const slug of liveRepoSlugs) {
      if (!history.createdSlugs.has(slug)) { history.createdSlugs.add(slug); added++; }
    }
    if (added > 0) console.log(`  Seeded ${added} existing blog slug(s) from repo into history`);
  }

  const repoPath = client.nextjs.repoPath;
  const blogDir = client.nextjs?.blogDir || 'blog';
  let newCreated = 0;
  let scheduledCount = 0;
  const publishDates = buildPublishSchedule(monthLabel, Math.min(budget, calendar.length));

  let dateIdx = 0;
  for (const item of calendar) {
    tick(`    [W${item.week}] "${item.title}" ... `);
    try {
      // ── Threshold: new content budget (split with refresh) ──────────────────
      if (!forceRun && newCreated >= budget) {
        done(`↷ new content budget reached (${budget} slots ; remainder deferred)`);
        results.content.push({ title: item.title, status: 'skipped', reason: 'budget_reached' });
        continue;
      }

      // ── Threshold: slug already in history ──────────────────────────────
      if (!forceRun) {
        const candidateSlug = (item.title || item.targetKeyword || '')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (history.createdSlugs.has(candidateSlug)) {
          done(`↷ already written (${candidateSlug})`);
          results.content.push({ title: item.title, status: 'skipped', reason: 'already_created', slug: candidateSlug });
          continue;
        }
      }

      const article = await writeArticle(client, item);

      // ── Threshold: post file already exists in repo ──────────────��───────
      const postDir = path.join(repoPath, 'app', blogDir, article.suggestedSlug);
      if (!forceRun && (fs.existsSync(postDir) || history.createdSlugs.has(article.suggestedSlug))) {
        done(`↷ ${article.suggestedSlug} already exists in repo`);
        results.content.push({ title: item.title, status: 'skipped', reason: 'file_exists', slug: article.suggestedSlug });
        continue;
      }

      const publishDate = publishDates[dateIdx++] || publishDates[publishDates.length - 1];
      const result = await createNextJsPost(client, article, item, monthLabel, { draft: true });

      done(`✓ ${result.url} (scheduled: ${publishDate}, branch: ${result.branch})`);
      results.content.push({
        slug:            article.suggestedSlug,
        week:            item.week,
        h1:              article.h1,
        targetKeyword:   item.targetKeyword,
        seoTitle:        article.seoTitle,
        metaDescription: article.metaDescription,
        url:             result.url,
        postPath:        result.postPath,
        listingUpdated:  result.listingPath !== null,
        branch:          result.branch,
        publishDate,
        status:          'scheduled',
      });
      // Track in in-memory history so subsequent iterations of this same
      // run don't re-create the same slug (and so the next implement run
      // also sees it via loadImplementHistory's content-schedule.json seed).
      history.createdSlugs.add(article.suggestedSlug);

      const needsReview = client.contentReviewRequired !== false;
      const post = {
        slug:        article.suggestedSlug,
        title:       article.h1,
        url:         result.url,
        branch:      result.branch,
        publishDate,
        status:      needsReview ? 'pending_review' : 'pending',
      };
      // Persist this single post to the schedule immediately. If the loop
      // is killed after this point, the entry survives and is recoverable.
      appendScheduleEntry(post, dataDir, client, monthLabel);
      scheduledCount++;
      newCreated++;
    } catch (err) {
      fail(err.message);
      results.content.push({ title: item.title, status: 'error', error: err.message });
    }
  }

  // Final summary log (schedule has been written incrementally inline above)
  if (scheduledCount > 0) {
    console.log(`\n  📅 Schedule: data/${client.id}/${monthLabel}/content-schedule.json (${scheduledCount} new post(s))`);
  }
}

// ── Next.js Phase: Meta ───────────────────────────────────────────────────────

async function implementNextJsMeta(client, gscData, results, history) {
  if (!gscData) { console.log('  No GSC data ; skipping meta phase'); return; }

  const repoPath = client.nextjs.repoPath;
  const { minPosition, maxPosition, minImpressions, maxCtr, staleAfterDays } = META_THRESHOLDS;

  const candidates = (gscData.current?.topPages || [])
    .filter((p) => p.position >= minPosition && p.position <= maxPosition && p.impressions >= minImpressions)
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 10);

  if (!candidates.length) { console.log('  No quick-win pages ; skipping meta phase'); return; }

  console.log(`\n  🏷  Meta (Next.js) ; ${candidates.length} candidates`);

  const staleCutoff = new Date();
  staleCutoff.setDate(staleCutoff.getDate() - staleAfterDays);

  for (const page of candidates) {
    const pageUrl = page.keys?.[0];
    if (!pageUrl) continue;

    let urlPath;
    try { urlPath = new URL(pageUrl).pathname; } catch { urlPath = pageUrl; }

    tick(`    ${urlPath} (pos ${page.position?.toFixed(1)}) ... `);

    // ── Threshold: CTR already high ───────────────────────────────────────
    if (!forceRun && page.ctr >= maxCtr) {
      done(`↷ CTR ${(page.ctr * 100).toFixed(1)}% ; no action needed`);
      results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'high_ctr' });
      continue;
    }

    // ── Threshold: updated recently ───────────────────────────────────────
    if (!forceRun && history.updatedUrls.has(pageUrl)) {
      const prev = history.updatedUrls.get(pageUrl);
      if (new Date(`${prev.month}-01`) >= staleCutoff) {
        done(`↷ updated ${prev.month} ; within ${staleAfterDays}d window`);
        results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'recently_updated', lastMonth: prev.month });
        continue;
      }
    }

    try {
      const filePath = resolveNextJsPage(repoPath, urlPath);
      if (!filePath) { warn('page.tsx not found'); results.metaUpdates.push({ url: pageUrl, status: 'not_found' }); continue; }

      const inferredKeyword = urlPath.replace(/^\/|\/$/g, '').replace(/-/g, ' ');
      const meta = await writeMeta(client, pageUrl, inferredKeyword, page.position, page.impressions);

      // ── Threshold: similarity vs current file content ─────────────────
      if (!forceRun) {
        const current = readCurrentNextJsMeta(filePath);
        const titleDiff = metaDiff(current.title, meta.seoTitle);
        const descDiff  = metaDiff(current.description, meta.metaDescription);
        if (titleDiff < META_THRESHOLDS.minWordDiff && descDiff < META_THRESHOLDS.minWordDiff) {
          done(`↷ <${Math.round(META_THRESHOLDS.minWordDiff * 100)}% change from current meta ; skipping`);
          results.metaUpdates.push({ url: pageUrl, status: 'skipped', reason: 'insufficient_change', titleDiff, descDiff });
          continue;
        }
      }

      const updated = updateNextJsPageMeta(filePath, meta.seoTitle, meta.metaDescription);
      if (!updated) { warn('metadata export not matched'); results.metaUpdates.push({ url: pageUrl, status: 'parse_error' }); continue; }

      done();
      results.metaUpdates.push({
        url:             pageUrl,
        filePath,
        position:        page.position,
        impressions:     page.impressions,
        newTitle:        meta.seoTitle,
        newDescription:  meta.metaDescription,
        status:          'updated',
      });
    } catch (err) {
      fail(err.message);
      results.metaUpdates.push({ url: pageUrl, status: 'error', error: err.message });
    }
  }
}

// ── Phase: Refresh (Next.js) ───────────────────────────────────────────────────

async function implementRefreshNextJs(client, gscData, results, history, maxRefresh) {
  const repoPath = client.nextjs.repoPath;
  const blogDir = client.nextjs?.blogDir || 'blog';
  const candidates = identifyRefreshCandidates(gscData, repoPath, history, maxRefresh, blogDir);

  if (!candidates.length) {
    console.log('  No refresh candidates found ; all content is recent or healthy');
    return;
  }

  console.log(`\n  🔄 Refresh ; ${candidates.length} pages flagged`);

  for (const c of candidates) {
    const slug    = c.urlPath.replace(new RegExp(`^/${blogDir}/`), '').replace(/\/$/, '');
    const postDir = path.join(repoPath, 'app', blogDir, slug);
    const filePath = path.join(postDir, 'page.tsx');

    tick(`    ${c.urlPath} (${c.reasons.join(', ')}) ... `);

    if (!fs.existsSync(filePath)) {
      warn('page.tsx not found in repo ; skipping');
      results.refreshes.push({ url: c.url, status: 'not_found' });
      continue;
    }

    try {
      const postContent = readPostContent(filePath);
      if (!postContent) {
        warn('could not parse content ; skipping');
        results.refreshes.push({ url: c.url, status: 'parse_error' });
        continue;
      }

      const postMeta = readPostMeta(filePath);
      const ageMs     = postMeta?.dateISO ? Date.now() - new Date(postMeta.dateISO).getTime() : 0;
      const ageMonths = Math.floor(ageMs / (1000 * 60 * 60 * 24 * 30));

      const refreshed = await refreshArticle(client, postContent.html, {
        url:             c.url,
        currentPosition: c.position,
        priorPosition:   c.priorPosition,
        impressions:     c.impressions,
        ctr:             c.ctr,
        ageMonths,
        declineReasons:  c.reasons,
      });

      refreshNextJsPost(filePath, refreshed, postContent.style);

      done(`✓ refreshed (was ${postMeta?.dateISO || 'unknown date'})`);
      results.refreshes.push({
        url:         c.url,
        slug,
        filePath,
        reasons:     c.reasons,
        newTitle:    refreshed.seoTitle,
        oldDateISO:  postMeta?.dateISO || null,
        newDateISO:  new Date().toISOString().slice(0, 10),
        status:      'refreshed',
      });

      // Track in history so it won't re-run within stale window
      history.updatedUrls.set(`refresh:${c.url}`, { month: monthLabel, title: refreshed.seoTitle });

    } catch (err) {
      fail(err.message);
      results.refreshes.push({ url: c.url, status: 'error', error: err.message });
    }
  }
}

// ── Phase: Refresh (WordPress) ─────────────────────────────────────────────────

async function implementRefreshWordPress(client, wp, gscData, results, history, maxRefresh) {
  const candidates = identifyRefreshCandidates(gscData, null, history, maxRefresh);

  if (!candidates.length) {
    console.log('  No refresh candidates found ; all content is recent or healthy');
    return;
  }

  console.log(`\n  🔄 Refresh ; ${candidates.length} pages flagged`);

  for (const c of candidates) {
    tick(`    ${c.urlPath} (${c.reasons.join(', ')}) ... `);

    try {
      // Find the WP post
      const post = await findPostByPath(wp, c.urlPath);
      if (!post) {
        warn('post not found in WP');
        results.refreshes.push({ url: c.url, status: 'not_found' });
        continue;
      }

      // WP REST API returns content.rendered (HTML) and content.raw
      const currentHtml = post.content?.raw || post.content?.rendered || '';
      if (!currentHtml.trim()) {
        warn('post has no content');
        results.refreshes.push({ url: c.url, status: 'empty_content' });
        continue;
      }

      // Calculate age from post date
      const ageMs     = post.date ? Date.now() - new Date(post.date).getTime() : 0;
      const ageMonths = Math.floor(ageMs / (1000 * 60 * 60 * 24 * 30));

      const refreshed = await refreshArticle(client, currentHtml, {
        url:             c.url,
        currentPosition: c.position,
        priorPosition:   c.priorPosition,
        impressions:     c.impressions,
        ctr:             c.ctr,
        ageMonths,
        declineReasons:  c.reasons,
      });

      // Update the post (draft so you can review before publishing)
      await updatePostOrPage(wp, post, {
        title:   refreshed.h1,
        content: refreshed.content,
        status:  'draft',    // always draft ; don't auto-publish refreshed content
        meta: {
          _aioseo_title:       refreshed.seoTitle,
          _aioseo_description: refreshed.metaDescription,
        },
      });

      done(`✓ draft updated (post #${post.id})`);
      results.refreshes.push({
        url:        c.url,
        wpPostId:   post.id,
        wpEditUrl:  `${wp.url.replace(/\/$/, '')}/wp-admin/post.php?post=${post.id}&action=edit`,
        reasons:    c.reasons,
        newTitle:   refreshed.seoTitle,
        status:     'refreshed',
      });

      history.updatedUrls.set(`refresh:${c.url}`, { month: monthLabel, title: refreshed.seoTitle });

    } catch (err) {
      fail(err.message);
      results.refreshes.push({ url: c.url, status: 'error', error: err.message });
    }
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function implementForClient(client) {
  const hasWordPress = !!(client.wordpress?.url && client.wordpress?.username && client.wordpress?.appPassword);
  const hasNextJs    = !!(client.nextjs?.repoPath);

  if (!hasWordPress && !hasNextJs) {
    console.log(`  ⚠ No WordPress or Next.js config ; skipping`);
    console.log(`    Add wordpress: {...} or nextjs: { repoPath } to client config`);
    return;
  }

  const dataDir = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
  const analysis  = loadJSON(path.join(dataDir, 'analysis.json'));
  const gscData   = loadJSON(path.join(dataDir, 'gsc.json'));
  const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));

  if (!analysis) {
    console.error(`  ✗ No analysis.json for ${monthLabel} ; run scripts 01-04 first`);
    return;
  }

  // Load full implementation history for threshold checks
  const history = loadImplementHistory(client.id);
  const historyStats = {
    slugs: history.createdSlugs.size,
    urls: history.updatedUrls.size,
    schemas: history.handledSchemas.size,
  };
  if (historyStats.slugs + historyStats.urls + historyStats.schemas > 0) {
    console.log(`  History: ${historyStats.slugs} posts, ${historyStats.urls} meta updates, ${historyStats.schemas} schema types`);
  }
  if (forceRun) console.log(`  ⚡ --force: all threshold checks bypassed`);

  const results = makeAutoPersist({
    monthLabel,
    clientId:         client.id,
    siteType:         hasWordPress ? 'wordpress' : 'nextjs',
    generatedAt:      new Date().toISOString(),
    content:          [],
    metaUpdates:      [],
    schemaInjections: [],
    refreshes:        [],
    technicalFixes:   [],
  }, dataDir);

  if (hasWordPress) {
    // ── WordPress path ──────────────────────────────────────────────────────
    const wp = client.wordpress;
    try {
      const me = await testConnection(wp);
      console.log(`  Connected to WP as: ${me.name} (${me.roles?.join(', ')})`);
    } catch (err) {
      console.error(`  ✗ WP connection failed: ${err.message}`);
      return;
    }

    // Compute budget ; run refresh first so unused slots roll to new content
    const { maxNew: initialMaxNew, maxRefresh } = computeContentBudget(client);
    console.log(`  Budget: ${client.contentCalendarArticles || 8} total ; up to ${initialMaxNew} new + ${maxRefresh} refreshes`);

    if (runRefresh) await implementRefreshWordPress(client, wp, gscData, results, history, maxRefresh);

    // Roll unused refresh slots into new content budget
    const actualRefreshes = results.refreshes.filter((r) => r.status === 'refreshed').length;
    const { maxNew } = computeContentBudget(client, actualRefreshes);
    if (actualRefreshes < maxRefresh) console.log(`  ${maxRefresh - actualRefreshes} unused refresh slot(s) rolled to new content → ${maxNew} new slots`);

    if (runContent) await implementContent(client, wp, analysis, dataDir, results, history, maxNew);
    if (runMeta)    await implementMeta(client, wp, gscData, results, history);
    if (runSchema)  await implementSchema(client, wp, crawlData, dataDir, results, history);

    if (results.schemaInjections.some((s) => s.status === 'snippet_provided')) {
      console.log(`\n  📋 Schema snippets → data/${client.id}/${monthLabel}/`);
      console.log(`     Add via AIOSEO → General Settings → Webmaster Tools → Header Scripts`);
    }

  } else {
    // ── Next.js path ────────────────────────────────────────────────────────
    console.log(`  Next.js repo: ${client.nextjs.repoPath}`);

    // ── Refresh phase (still data-driven ; refreshes are not in tasks) ──────
    const { maxRefresh } = computeContentBudget(client);
    if (runRefresh) {
      console.log(`  Refresh budget: up to ${maxRefresh} posts`);
      await implementRefreshNextJs(client, gscData, results, history, maxRefresh);
    }

    // ── Task-driven phases ───────────────────────────────────────────────────
    // Load this month's implementable tasks (status: not-started)
    const allTasks = getMonthTasks(client.id, monthLabel);
    const pendingTasks = allTasks.filter((t) => t.implementable === true && t.status !== 'completed' && t.implementSpec);

    // Check if there are task-driven content items
    const contentTasks = pendingTasks.filter((t) => t.implementSpec.action === 'content');

    if (!pendingTasks.length || (!contentTasks.length && runContent)) {
      // Fallback: use content calendar directly when no task-driven content exists
      if (runContent && analysis.contentCalendar?.length) {
        console.log('  No task-driven content ; falling back to content calendar');
        const { maxNew } = computeContentBudget(client);
        await implementNextJsContent(client, analysis, dataDir, results, history, maxNew, monthLabel);
      } else if (!pendingTasks.length) {
        console.log('  No pending implementable tasks found ; all done or no implementSpec set');
      }
    }
    if (pendingTasks.length) {
      console.log(`\n  📋 Task-driven implementation ; ${pendingTasks.length} pending task(s)`);

      // ── Content tasks ──────────────────────────────────────────────────────
      const contentTasks = pendingTasks.filter((t) => t.implementSpec.action === 'content');
      if (runContent && contentTasks.length) {
        // Guard: skip if content was already created this month
        const scheduleFile = path.join(dataDir, 'content-schedule.json');
        const existingSchedule = !forceRun && loadJSON(scheduleFile);
        if (existingSchedule?.posts?.length) {
          console.log(`\n  📝 Content already created for ${monthLabel} (${existingSchedule.posts.length} posts scheduled) ; skipping`);
          console.log(`     To recreate, run with --force`);
        } else {
        // Seed history from live repo slugs to prevent duplicates
        const liveRepoSlugs = await fetchExistingBlogSlugs(client);
        if (liveRepoSlugs.size > 0) {
          let added = 0;
          for (const slug of liveRepoSlugs) {
            if (!history.createdSlugs.has(slug)) { history.createdSlugs.add(slug); added++; }
          }
          if (added > 0) console.log(`  Seeded ${added} existing blog slug(s) from repo`);
        }

        console.log(`\n  📝 Content (Next.js) ; ${contentTasks.length} task(s) → scheduled across ${monthLabel}`);
        let newCreated = 0;
        let scheduledCount = 0;

        // Build publish schedule ; dates spread across the month (Tue/Thu, 1-2 per week)
        const publishDates = buildPublishSchedule(monthLabel, contentTasks.length);

        for (let i = 0; i < contentTasks.length; i++) {
          const task = contentTasks[i];
          const item = task.implementSpec;
          const publishDate = publishDates[i];
          tick(`    [W${item.week || '?'}] "${item.title}" → ${publishDate} ... `);
          try {
            // Slug duplicate check
            const candidateSlug = (item.title || item.targetKeyword || '')
              .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            if (!forceRun && history.createdSlugs.has(candidateSlug)) {
              done(`↷ already written (${candidateSlug})`);
              results.content.push({ title: item.title, status: 'skipped', reason: 'already_created', slug: candidateSlug });
              updateTaskStatus(client.id, monthLabel, task.id, 'completed', 'auto');
              continue;
            }

            const article = await writeArticle(client, item);

            // File existence check
            const repoPath = client.nextjs.repoPath;
            const blogDir = client.nextjs?.blogDir || 'blog';
            const postDir = path.join(repoPath, 'app', blogDir, article.suggestedSlug);
            if (!forceRun && (fs.existsSync(postDir) || history.createdSlugs.has(article.suggestedSlug))) {
              done(`↷ ${article.suggestedSlug} already exists in repo`);
              results.content.push({ title: item.title, status: 'skipped', reason: 'file_exists', slug: article.suggestedSlug });
              updateTaskStatus(client.id, monthLabel, task.id, 'completed', 'auto');
              continue;
            }

            const result = await createNextJsPost(client, article, item, monthLabel, { draft: true });
            done(`✓ ${result.url} (scheduled: ${publishDate}, branch: ${result.branch})`);
            history.createdSlugs.add(article.suggestedSlug);
            results.content.push({
              slug:            article.suggestedSlug,
              taskId:          task.id,
              week:            item.week,
              h1:              article.h1,
              targetKeyword:   item.targetKeyword,
              seoTitle:        article.seoTitle,
              metaDescription: article.metaDescription,
              url:             result.url,
              postPath:        result.postPath,
              listingUpdated:  result.listingPath !== null,
              branch:          result.branch,
              publishDate,
              status:          'scheduled',
            });
            const needsReview = client.contentReviewRequired !== false;
            const post = {
              slug:        article.suggestedSlug,
              title:       article.h1,
              url:         result.url,
              branch:      result.branch,
              publishDate,
              status:      needsReview ? 'pending_review' : 'pending',
              // Track the originating task + month so 10b-publish-scheduled.js
              // can flip the task to 'shipped' after a successful merge.
              taskId:      task.id,
              monthLabel,
            };
            // Persist this single post to the schedule immediately so partial
            // runs survive a Railway redeploy.
            appendScheduleEntry(post, dataDir, client, monthLabel);
            scheduledCount++;
            // Task is in-progress until 10b-publish-scheduled.js merges the
            // branch. At that point it flips to 'shipped' with mergedCommit.
            updateTaskStatus(client.id, monthLabel, task.id, 'in-progress', {
              method:               'auto',
              branch:               result.branch,
              liveUrl:              result.url,
              scheduledPublishDate: publishDate,
            });
            newCreated++;
          } catch (err) {
            fail(err.message);
            results.content.push({ taskId: task.id, title: item.title, status: 'error', error: err.message });
          }
        }

        // Final summary log (schedule has been written incrementally inline above)
        if (scheduledCount > 0) {
          console.log(`\n  📅 Schedule: data/${client.id}/${monthLabel}/content-schedule.json (${scheduledCount} new post(s))`);
        }
        } // end else (no existing schedule)
      }

      // ── Meta tasks ─────────────────────────────────────────────────────────
      const metaTasks = pendingTasks.filter((t) => t.implementSpec.action === 'meta');
      if (runMeta && metaTasks.length) {
        console.log(`\n  🏷  Meta (Next.js) ; ${metaTasks.length} task(s)`);
        for (const task of metaTasks) {
          const spec = task.implementSpec;
          let urlPath;
          try { urlPath = new URL(spec.url).pathname; } catch { urlPath = spec.url; }
          tick(`    ${urlPath} (${spec.pageName || 'page'}) ... `);

          if (!forceRun && history.updatedUrls.has(spec.url)) {
            done(`↷ already updated`);
            results.metaUpdates.push({ url: spec.url, status: 'skipped', reason: 'already_updated' });
            continue;
          }

          try {
            const page = await resolveNextJsPage(client.nextjs.repoPath, urlPath);
            if (!page) { fail('page file not found in repo'); results.metaUpdates.push({ url: spec.url, status: 'error', error: 'page_not_found' }); continue; }

            const current = await readPostMeta(page.filePath);
            const updated = await writeMeta(client, { url: spec.url, ...current });
            if (!updated || metaDiff(current.title, updated.title) < 0.05) {
              done(`↷ no meaningful change`);
              results.metaUpdates.push({ url: spec.url, status: 'skipped', reason: 'no_change' });
              continue;
            }

            await updateNextJsPageMeta(client, page.filePath, updated);
            done(`✓`);
            results.metaUpdates.push({ taskId: task.id, url: spec.url, title: updated.title, description: updated.description, status: 'updated' });
            updateTaskStatus(client.id, monthLabel, task.id, 'completed', 'auto');
          } catch (err) {
            fail(err.message);
            results.metaUpdates.push({ taskId: task.id, url: spec.url, status: 'error', error: err.message });
          }
        }
      }

      // ── Schema tasks ───────────────────────────────────────────────────────
      const schemaTasks = pendingTasks.filter((t) => t.implementSpec.action === 'schema');
      if (runSchema && schemaTasks.length) {
        console.log(`\n  🔧 Schema (Next.js) ; ${schemaTasks.length} task(s)`);
        const layoutTypes = new Set(['Organization', 'LocalBusiness', 'WebSite', 'BreadcrumbList']);
        for (const task of schemaTasks) {
          const schemaType = task.implementSpec.schemaType;
          tick(`    ${schemaType} → layout.tsx ... `);
          try {
            if (!forceRun && history.handledSchemas.has(schemaType)) {
              skip(`already done (${history.handledSchemas.get(schemaType).month})`);
              results.schemaInjections.push({ type: schemaType, status: 'skipped', reason: 'already_handled' });
              continue;
            }
            if (!layoutTypes.has(schemaType)) {
              // Page-specific schema ; skip with instructions
              skip(`${schemaType} ; page-specific, add per-post`);
              results.schemaInjections.push({ type: schemaType, status: 'skipped', reason: 'page_specific' });
              continue;
            }
            const targetUrl = `https://${client.domain}`;
            const jsonLd = await writeSchema(client, schemaType, targetUrl);
            const outcome = await injectSchemaIntoLayout(client, schemaType, jsonLd);
            if (outcome === 'injected') {
              done(`✓ injected into layout.tsx`);
              results.schemaInjections.push({ taskId: task.id, type: schemaType, targetPage: targetUrl, method: 'layout_injection', status: 'injected' });
              updateTaskStatus(client.id, monthLabel, task.id, 'completed', 'auto');
            } else if (outcome === 'already_present') {
              skip(`already in layout.tsx`);
              results.schemaInjections.push({ type: schemaType, status: 'skipped', reason: 'already_present' });
              updateTaskStatus(client.id, monthLabel, task.id, 'completed', 'auto');
            } else {
              warn(`layout.tsx not found ; saving snippet`);
              const snippetFile = path.join(dataDir, `schema-${schemaType.toLowerCase()}.html`);
              fs.writeFileSync(snippetFile, `<script type="application/ld+json">\n${JSON.stringify(jsonLd, null, 2)}\n</script>`);
              results.schemaInjections.push({ taskId: task.id, type: schemaType, status: 'snippet_provided', snippetFile });
            }
          } catch (err) {
            fail(err.message);
            results.schemaInjections.push({ taskId: task.id, type: schemaType, status: 'error', error: err.message });
          }
        }
      }

      // ── Technical hygiene auto-fix ────────────────────────────────────────
      const technicalTasks = pendingTasks.filter((t) => t.implementSpec.action === 'technical');
      if (runTechnical && technicalTasks.length) {
        console.log(`\n  🛠  Technical auto-fix ; ${technicalTasks.length} task(s)`);
        try {
          const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));
          const technicalAudit = crawlData?.technicalAudit;
          if (!technicalAudit) {
            console.warn(`    ⚠ No technicalAudit in crawl.json ; skipping (run script 03 first)`);
          } else {
            const outcome = await runAutoFixTechnical(client, technicalTasks, monthLabel, technicalAudit);
            console.log(`    ✓ ${outcome.filesChanged} file(s) changed, ${outcome.fixes.length} fix(es) applied`);
            if (outcome.prUrl) {
              console.log(`    📬 PR: ${outcome.prUrl}`);
            }
            if (outcome.skipped.length > 0) {
              console.log(`    ↷ ${outcome.skipped.length} issue(s) skipped (logged in implement.json)`);
            }
            results.technicalFixes.push({
              prUrl: outcome.prUrl,
              prNumber: outcome.prNumber,
              filesChanged: outcome.filesChanged,
              fixes: outcome.fixes,
              skipped: outcome.skipped,
            });
            // Mark each technical task in-progress with PR link (completion
            // confirms on PR merge, flipped by next pipeline run when audit
            // no longer sees the issue)
            if (outcome.prUrl) {
              for (const task of technicalTasks) {
                const appliedToTask = outcome.fixes.some((f) => f.taskId === task.id);
                if (appliedToTask) {
                  updateTaskStatus(client.id, monthLabel, task.id, 'in-progress', 'auto');
                }
              }
            }
          }
        } catch (err) {
          console.error(`    ✗ ${err.message}`);
          results.technicalFixes.push({ status: 'error', error: err.message });
        }
      }

      // ── llms.txt auto-generation ──────────────────────────────────────────
      const llmsTasks = pendingTasks.filter((t) => t.implementSpec.action === 'llms-txt');
      if (runTechnical && llmsTasks.length) {
        console.log(`\n  🤖 llms.txt ; ${llmsTasks.length} task(s)`);
        try {
          const crawlData = loadJSON(path.join(dataDir, 'crawl.json'));
          const gscData = loadJSON(path.join(dataDir, 'gsc.json'));
          const ahrefsData = loadJSON(path.join(dataDir, 'ahrefs.json'));

          const sitemapUrls = (crawlData?.technicalAudit?.redirectsInSitemap || [])
            .map((r) => r.to)
            .concat(crawlData?.schemaAudit?.pageBreakdown?.map((p) => p.url) || []);

          const topicalAuthority = analyzeTopicalAuthority({
            clientConfig: client,
            pages: sitemapUrls.map((url) => ({ url, title: '' })),
            keywordGaps: ahrefsData?.keywordGaps || [],
          });

          const content = generateLlmsTxtContent(client, {
            topicalAuthority,
            sitemapUrls,
            gscTopPages: gscData?.current?.topPages || [],
          });

          // Open a PR with the generated file at /public/llms.txt
          const githubRepo = client.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
          const token = process.env.GITHUB_TOKEN;
          if (!githubRepo || !token) {
            console.warn(`    ⚠ No GitHub repo + token ; saving llms.txt to ${path.join(dataDir, 'llms.txt')} for manual commit`);
            fs.writeFileSync(path.join(dataDir, 'llms.txt'), content);
            results.technicalFixes.push({ action: 'llms-txt', status: 'snippet_provided' });
          } else {
            const branchName = `seo/llms-txt-${monthLabel}`;
            const mainSHA = await githubGetBranchSHA(githubRepo, 'main', token);
            await githubCreateBranch(githubRepo, branchName, mainSHA, token).catch(() => {});
            await githubPutFileOnBranch(githubRepo, 'public/llms.txt', content, `SEO: add/update llms.txt (${monthLabel})`, branchName, token);
            console.log(`    ✓ llms.txt written to branch ${branchName} (${content.length} bytes)`);
            console.log(`    📬 Open PR manually at: https://github.com/${githubRepo}/pull/new/${branchName}`);
            results.technicalFixes.push({ action: 'llms-txt', branch: branchName, sizeBytes: content.length });
            for (const task of llmsTasks) {
              updateTaskStatus(client.id, monthLabel, task.id, 'in-progress', { method: 'auto', branch: branchName });
            }
          }
        } catch (err) {
          console.error(`    ✗ llms.txt failed: ${err.message}`);
          results.technicalFixes.push({ action: 'llms-txt', status: 'error', error: err.message });
        }
      }
    }
  }

  // Save results
  fs.writeFileSync(path.join(dataDir, 'implement.json'), JSON.stringify(results, null, 2));

  const cDone    = results.content.filter((r) => ['draft', 'created'].includes(r.status)).length;
  const cSkipped = results.content.filter((r) => r.status === 'skipped').length;
  const mDone    = results.metaUpdates.filter((r) => r.status === 'updated').length;
  const mSkipped = results.metaUpdates.filter((r) => r.status === 'skipped').length;
  const sDone    = results.schemaInjections.filter((r) => ['injected', 'snippet_provided'].includes(r.status)).length;
  const sSkipped = results.schemaInjections.filter((r) => r.status === 'skipped').length;
  const rDone    = results.refreshes.filter((r) => r.status === 'refreshed').length;
  const rSkipped = results.refreshes.filter((r) => r.status === 'skipped').length;

  const tFixes   = results.technicalFixes.reduce((n, r) => n + (r.fixes?.length || 0), 0);
  const tPrs     = results.technicalFixes.filter((r) => r.prUrl).length;

  console.log(`\n  ✓ Content:   ${cDone} done, ${cSkipped} skipped`);
  console.log(`    Meta:      ${mDone} updated, ${mSkipped} skipped`);
  console.log(`    Schema:    ${sDone} handled, ${sSkipped} skipped`);
  console.log(`    Refresh:   ${rDone} refreshed, ${rSkipped} skipped`);
  console.log(`    Technical: ${tFixes} fix(es), ${tPrs} PR(s) opened`);
  if (!forceRun) console.log(`    (Run with --force to override all threshold checks)`);
  console.log(`  📄 Full results: data/${client.id}/${monthLabel}/implement.json`);

  // ── Reorder blog listing by GSC performance ─────────────────────────────────
  if (hasNextJs && gscData) {
    try {
      const reorderResult = await reorderBlogListing(client, gscData);
      if (reorderResult.reordered) {
        console.log(`\n  🔄 Blog listing reordered ; top posts: ${reorderResult.topSlugs.join(', ')}`);
      } else {
        console.log(`\n  🔄 Blog listing order unchanged`);
      }
    } catch (err) {
      console.warn(`  ⚠ Could not reorder blog listing: ${err.message}`);
    }
  }

  // ── Auto-submit changed URLs for indexing ─────────────────────────────────
  const indexUrls = [
    ...results.content.filter((r) => ['created', 'draft'].includes(r.status)).map((r) => r.url),
    ...results.metaUpdates.filter((r) => r.status === 'updated').map((r) => r.url),
    ...results.refreshes.filter((r) => r.status === 'refreshed').map((r) => r.url),
  ].filter(Boolean);

  if (indexUrls.length) {
    console.log(`\n  📡 Submitting ${indexUrls.length} URL(s) for indexing...`);
    try {
      const indexResults = await submitUrls(client, indexUrls);
      const gOk  = indexResults.googleResults.filter((r) => r.status === 'submitted').length;
      const gErr = indexResults.googleResults.filter((r) => r.status === 'error').length;
      if (gOk)  console.log(`    Google: ✓ ${gOk} submitted`);
      if (gErr) console.log(`    Google: ✗ ${gErr} failed ; check index-log.json or enable the Indexing API`);
      const inr = indexResults.indexNowStatus;
      if (inr?.status === 'submitted') console.log(`    IndexNow: ✓ ${inr.urlCount} submitted`);
      else if (inr?.status === 'skipped') console.log(`    IndexNow: skipped (no key configured)`);
      else if (inr?.status === 'error')   console.log(`    IndexNow: ✗ ${inr.error}`);

      // Append to index-log.json
      const dataDir   = path.join(__dirname, `../data/${client.id}/${monthLabel}`);
      const logPath   = path.join(dataDir, 'index-log.json');
      const existing  = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : { submissions: [] };
      existing.submissions.push({ submittedAt: new Date().toISOString(), urls: indexUrls, ...indexResults });
      fs.writeFileSync(logPath, JSON.stringify(existing, null, 2));
    } catch (err) {
      console.log(`    ✗ Indexing error: ${err.message}`);
    }
  }
}

async function run() {
  const phases = [runContent && 'content', runMeta && 'meta', runSchema && 'schema', runRefresh && 'refresh'].filter(Boolean);
  const mode   = forceRun ? ' | ⚡ FORCE' : '';
  console.log(`\nImplementing SEO ; ${monthLabel} | Phases: ${phases.join(', ')}${mode}\n`);

  const active = clients.filter((c) => {
    if (c.active === false) return false;
    if (clientIdArg && c.id !== clientIdArg) return false;
    return true;
  });

  for (const client of active) {
    console.log(`${client.name} (${client.domain})`);
    try {
      await implementForClient(client);
    } catch (err) {
      console.error(`  ✗ Fatal: ${err.message}`);
    }
    console.log();
  }

  console.log('Done.');
}

// Only run when invoked directly as a script. Imports (e.g. from tests or
// other modules) must not trigger a full implement pass ; the current and
// previous incidents where implement.js ran "unexpectedly" were caused by
// an unconditional run() call at module load.
if (import.meta.url === `file://${process.argv[1]}`) {
  run();
}
