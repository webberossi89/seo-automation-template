/**
 * scripts/10b-publish-scheduled.js
 * Publish scheduled blog posts whose publish date has arrived.
 *
 * Self-healing: on merge conflict (409), recreates the branch from main
 * with just the blog post file and retries. On missing branch (404),
 * marks as error (content was never created).
 *
 * Alerts: sends an email summary when errors occur so failures don't
 * go unnoticed between cron runs.
 *
 * Designed to run daily via the bot's cron (7am UTC) or manually:
 *   node scripts/10b-publish-scheduled.js
 *   node scripts/10b-publish-scheduled.js 2026-04
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { clients } from '../config/clients.js';
import { getCurrentMonthLabel } from '../lib/utils.js';
import {
  githubMergeBranch,
  githubDeleteBranch,
  githubGetFileContent,
  githubGetBranchSHA,
  githubCreateBranch,
  githubPutFileOnBranch,
  updateListingAfterPublish,
} from '../lib/nextjs.js';
import { submitUrls } from '../lib/indexing.js';
import { updateTaskStatus, STATUS } from '../lib/tasks.js';

/**
 * Mark the task that originated this post as shipped. Safe to call with
 * partial post metadata ; skips silently if taskId/monthLabel are missing
 * (older schedule entries from before this tracking was added).
 */
function markTaskShipped(client, post, mergeResult) {
  if (!post.taskId || !post.monthLabel) return;
  try {
    updateTaskStatus(client.id, post.monthLabel, post.taskId, STATUS.SHIPPED, {
      method: 'auto',
      mergedCommit: mergeResult?.sha || null,
      liveUrl: post.url,
    });
  } catch (err) {
    console.warn(`    ⚠ task status update failed: ${err.message}`);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const monthLabel = process.argv[2] || getCurrentMonthLabel();
const today = new Date().toISOString().slice(0, 10);
const token = process.env.GITHUB_TOKEN;

function loadJSON(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function getBlogDir(clientConfig) {
  return clientConfig?.nextjs?.blogDir || 'blog';
}

/**
 * Attempt to heal a merge conflict by recreating the branch from main.
 *
 * 1. Read the blog post content from the conflicting branch
 * 2. Delete the old branch
 * 3. Create a fresh branch from main HEAD
 * 4. Commit the blog post file to the new branch
 *
 * Returns true if healing succeeded and a retry should be attempted.
 */
async function healMergeConflict(githubRepo, post, clientConfig) {
  const blogDir = getBlogDir(clientConfig);
  const slug = post.slug;
  const branch = post.branch;
  const postPath = `app/${blogDir}/${slug}/page.tsx`;

  console.log(`    [heal] reading post content from ${branch}...`);

  // Step 1: read the blog post from the conflicting branch
  let postContent;
  try {
    postContent = await githubGetFileContent(githubRepo, postPath + `?ref=${branch}`, token);
  } catch {
    postContent = null;
  }

  // githubGetFileContent doesn't support ?ref= query params, use the API directly
  if (!postContent) {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${githubRepo}/contents/${postPath}?ref=${encodeURIComponent(branch)}`,
        { headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github.v3+json', 'User-Agent': 'seo-system' } },
      );
      if (!res.ok) throw new Error(`${res.status}`);
      const data = await res.json();
      postContent = Buffer.from(data.content, 'base64').toString('utf8');
    } catch (err) {
      console.log(`    [heal] could not read post from branch: ${err.message}`);
      return false;
    }
  }

  // Step 2: delete the old branch
  try {
    await githubDeleteBranch(githubRepo, branch, token);
    console.log(`    [heal] deleted old branch`);
  } catch {
    // If delete fails, the create below will also fail; that's fine
  }

  // Step 3: create a fresh branch from main HEAD
  try {
    const mainSHA = await githubGetBranchSHA(githubRepo, 'main', token);
    await githubCreateBranch(githubRepo, branch, mainSHA, token);
    console.log(`    [heal] created fresh branch from main`);
  } catch (err) {
    console.log(`    [heal] branch creation failed: ${err.message}`);
    return false;
  }

  // Step 4: commit the blog post to the new branch
  try {
    await githubPutFileOnBranch(githubRepo, postPath, postContent, `SEO: add blog post '${slug}'`, branch, token);
    console.log(`    [heal] committed post to new branch`);
    return true;
  } catch (err) {
    console.log(`    [heal] commit failed: ${err.message}`);
    return false;
  }
}

/**
 * Also retry posts stuck in 'error' status from previous runs,
 * as long as they're still due and haven't exceeded max retries.
 */
const MAX_RETRIES = 2;

/**
 * Send an alert email when publish errors occur.
 */
async function sendPublishAlert(errorSummary) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) {
    console.log('  [alert] RESEND_API_KEY or RESEND_FROM_EMAIL not set, skipping email');
    return;
  }

  try {
    const { Resend } = await import('resend');
    const resend = new Resend(apiKey);

    const rows = errorSummary.map(
      (e) => `<tr><td style="padding:6px 12px">${e.client}</td><td style="padding:6px 12px">${e.slug}</td><td style="padding:6px 12px">${e.error}</td><td style="padding:6px 12px">${e.healed ? 'Yes' : 'No'}</td></tr>`,
    ).join('\n');

    await resend.emails.send({
      from,
      to: 'you@your-agency.com',
      subject: `SEO System: ${errorSummary.length} publish error(s) on ${today}`,
      html: `
        <h2>Scheduled Publish Errors</h2>
        <p>The daily publish cron encountered errors on ${today}.</p>
        <table border="1" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
          <tr style="background:#f0f0f0"><th style="padding:8px 12px">Client</th><th style="padding:8px 12px">Post</th><th style="padding:8px 12px">Error</th><th style="padding:8px 12px">Self-healed</th></tr>
          ${rows}
        </table>
        <p style="color:#666;margin-top:16px">Posts that self-healed were retried automatically. Posts that failed after healing need manual attention.</p>
      `,
    });
    console.log('  [alert] error summary emailed');
  } catch (err) {
    console.error(`  [alert] email failed: ${err.message}`);
  }
}

async function run() {
  console.log(`\nPublish Scheduled Content ; ${monthLabel} (today: ${today})\n`);

  const active = clients.filter((c) => c.active !== false && c.mode !== 'manual' && (c.nextjs?.githubRepo || c.nextjs?.repoPath));

  if (!active.length) {
    console.log('No active Next.js clients found.');
    return { published: 0, pending: 0, errors: 0 };
  }

  let totalPublished = 0;
  let totalPending = 0;
  const allErrors = [];

  for (const client of active) {
    // Storage rules:
    //   - data/{id}/{month}/content-schedule.json lives on Railway's
    //     persistent volume and is the source of truth for live state
    //     (status updates, publishedAt timestamps, retry counts).
    //   - schedules/{id}-{month}.json is the seed file committed to git at
    //     schedule creation time. On Railway, it's on the ephemeral
    //     container filesystem and resets to the git version on every
    //     redeploy. We treat it as read-only seed, not live state.
    //
    // Read preference: data/ if it exists (live state), otherwise seed
    // from schedules/ (first-ever run for this client+month) and write
    // the copy to data/ so all subsequent runs use the volume.
    const committedPath = path.join(__dirname, `../schedules/${client.id}-${monthLabel}.json`);
    const dataPath = path.join(__dirname, `../data/${client.id}/${monthLabel}/content-schedule.json`);

    let scheduleFile = dataPath;
    if (!fs.existsSync(dataPath) && fs.existsSync(committedPath)) {
      fs.mkdirSync(path.dirname(dataPath), { recursive: true });
      fs.copyFileSync(committedPath, dataPath);
      console.log(`  ${client.name}: seeded data/ schedule from committed schedules/`);
    }
    if (!fs.existsSync(scheduleFile)) continue;

    const schedule = loadJSON(scheduleFile);
    if (!schedule?.posts?.length) continue;

    const githubRepo = schedule.githubRepo || client.nextjs?.githubRepo || process.env.NEXTJS_GITHUB_REPO;
    if (!githubRepo || !token) {
      console.log(`  ${client.name}: skipped (no githubRepo or GITHUB_TOKEN)`);
      continue;
    }

    // Collect posts eligible for publishing: pending + due, and error + due (retry)
    const pending = schedule.posts.filter((p) => p.status === 'pending' && p.publishDate <= today);
    const retryable = schedule.posts.filter(
      (p) => p.status === 'error' && p.publishDate <= today && (p.retryCount || 0) < MAX_RETRIES,
    );
    const due = [...pending, ...retryable];
    const awaitingReview = schedule.posts.filter((p) => p.status === 'pending_review');
    const remaining = schedule.posts.filter((p) => p.status === 'pending' && p.publishDate > today);

    if (awaitingReview.length) {
      console.log(`  ${client.name}: ${awaitingReview.length} post(s) awaiting review`);
    }

    if (!due.length) {
      if (remaining.length) console.log(`  ${client.name}: ${remaining.length} post(s) still scheduled (next: ${remaining[0].publishDate})`);
      totalPending += remaining.length;
      continue;
    }

    console.log(`  ${client.name}: ${due.length} post(s) to publish (${pending.length} new, ${retryable.length} retry)`);

    for (const post of due) {
      try {
        // Re-read schedule to guard against concurrent runs
        const freshSchedule = loadJSON(scheduleFile);
        const freshPost = freshSchedule?.posts?.find((p) => p.slug === post.slug);
        if (freshPost && freshPost.status === 'published') {
          console.log(`    "${post.title}" ; already published, skipping`);
          post.status = 'published';
          continue;
        }

        // Mark as publishing before merge to prevent race
        post.status = 'publishing';
        delete post.error;
        schedule.updatedAt = new Date().toISOString();
        fs.writeFileSync(scheduleFile, JSON.stringify(schedule, null, 2));

        process.stdout.write(`    "${post.title}" (${post.branch}) ... `);

        const mergeResult = await githubMergeBranch(githubRepo, post.branch, `SEO: publish scheduled post '${post.slug}'`, token);
        post.status = 'published';
        post.publishedAt = new Date().toISOString();
        markTaskShipped(client, post, mergeResult);
        console.log('published');

        // Update blog listing on main (draft branches no longer modify it)
        try {
          const { updated } = await updateListingAfterPublish(githubRepo, post.slug, client, token);
          if (updated) console.log(`    listing updated`);
        } catch (err) {
          console.warn(`    listing update failed: ${err.message}`);
        }

        // Clean up the branch
        try {
          await githubDeleteBranch(githubRepo, post.branch, token);
        } catch {
          // Branch cleanup is best-effort
        }

        totalPublished++;
      } catch (err) {
        const errorMsg = err.message || String(err);
        console.log(`error: ${errorMsg}`);

        let healed = false;
        const isConflict = errorMsg.includes('409');

        // Self-heal: merge conflict means the branch has stale files
        if (isConflict) {
          console.log(`    [heal] merge conflict detected, attempting self-heal...`);
          healed = await healMergeConflict(githubRepo, post, client);

          if (healed) {
            // Retry the merge with the fresh branch
            try {
              process.stdout.write(`    [heal] retrying merge ... `);
              const mergeResult = await githubMergeBranch(githubRepo, post.branch, `SEO: publish scheduled post '${post.slug}'`, token);
              post.status = 'published';
              post.publishedAt = new Date().toISOString();
              markTaskShipped(client, post, mergeResult);
              console.log('published (after heal)');

              try {
                const { updated } = await updateListingAfterPublish(githubRepo, post.slug, client, token);
                if (updated) console.log(`    listing updated`);
              } catch (listErr) {
                console.warn(`    listing update failed: ${listErr.message}`);
              }

              try { await githubDeleteBranch(githubRepo, post.branch, token); } catch {}

              totalPublished++;
              continue; // Skip error tracking
            } catch (retryErr) {
              console.log(`error after heal: ${retryErr.message}`);
              post.status = 'error';
              post.error = `heal succeeded but merge still failed: ${retryErr.message}`;
            }
          } else {
            post.status = 'error';
            post.error = `merge conflict, self-heal failed: ${errorMsg}`;
          }
        } else {
          post.status = 'error';
          post.error = errorMsg;
        }

        post.retryCount = (post.retryCount || 0) + 1;
        post.lastAttempt = new Date().toISOString();
        allErrors.push({ client: client.name, slug: post.slug, error: post.error, healed });
      }
    }

    // Submit published URLs to Google Indexing API + IndexNow
    const publishedUrls = due.filter((p) => p.status === 'published').map((p) => p.url);
    if (publishedUrls.length) {
      try {
        const indexResult = await submitUrls(client, publishedUrls);
        const gSuccess = indexResult.googleResults.filter((r) => r.status === 'submitted').length;
        const inStatus = indexResult.indexNowStatus?.status || 'skipped';
        console.log(`    Indexing: Google ${gSuccess}/${publishedUrls.length} submitted, IndexNow ${inStatus}`);
      } catch (err) {
        console.warn(`    Indexing error: ${err.message}`);
      }
    }

    totalPending += remaining.length;

    // Save updated schedule
    schedule.updatedAt = new Date().toISOString();
    fs.writeFileSync(scheduleFile, JSON.stringify(schedule, null, 2));
  }

  // Send alert email if any errors occurred
  if (allErrors.length) {
    await sendPublishAlert(allErrors);
  }

  console.log(`\nDone. Published: ${totalPublished}, Pending: ${totalPending}, Errors: ${allErrors.length}`);
  return { published: totalPublished, pending: totalPending, errors: allErrors.length };
}

/**
 * Approve a post that's pending_review -> pending (eligible for auto-publish).
 * @param {string} clientId
 * @param {string} slug - post slug to approve, or 'all' to approve everything
 * @param {string} [month] - defaults to current month
 * @returns {{ approved: string[] }}
 */
function approveScheduledPost(clientId, slug, month) {
  const m = month || getCurrentMonthLabel();
  const committedPath = path.join(__dirname, `../schedules/${clientId}-${m}.json`);
  const dataPath = path.join(__dirname, `../data/${clientId}/${m}/content-schedule.json`);

  // Same storage rules as the main run(): data/ is live state on the
  // Railway volume; schedules/ is read-only seed.
  let scheduleFile = dataPath;
  if (!fs.existsSync(dataPath) && fs.existsSync(committedPath)) {
    fs.mkdirSync(path.dirname(dataPath), { recursive: true });
    fs.copyFileSync(committedPath, dataPath);
  }

  const schedule = loadJSON(scheduleFile);
  if (!schedule?.posts?.length) throw new Error(`No schedule found for ${clientId} ${m}`);

  const approved = [];
  for (const post of schedule.posts) {
    if (post.status !== 'pending_review') continue;
    if (slug === 'all' || post.slug === slug) {
      post.status = 'pending';
      post.approvedAt = new Date().toISOString();
      approved.push(post.slug);
    }
  }

  if (!approved.length) throw new Error(`No pending_review posts found matching '${slug}'`);

  schedule.updatedAt = new Date().toISOString();
  fs.writeFileSync(scheduleFile, JSON.stringify(schedule, null, 2));
  return { approved };
}

export { run as publishScheduledContent, approveScheduledPost };

// Run directly when called as a script (not when imported)
if (import.meta.url === `file://${process.argv[1]}`) run();
