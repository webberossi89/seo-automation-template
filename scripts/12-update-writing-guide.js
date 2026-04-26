/**
 * scripts/12-update-writing-guide.js
 * Quarterly self-update of config/writing-guide.md.
 *
 * Reads the current writing guide, calls Claude to research what has changed
 * in SEO content best practices, LLM citation patterns, and AI Overviews
 * behaviour, then produces an updated version of the guide.
 *
 * After updating, commits and pushes the change to GitHub so Railway picks it up.
 *
 * Usage:
 *   node scripts/12-update-writing-guide.js          # update and commit
 *   node scripts/12-update-writing-guide.js --dry-run # print diff, no write
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import Anthropic from '@anthropic-ai/sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUIDE_PATH = path.join(__dirname, '../config/writing-guide.md');
const DRY_RUN = process.argv.includes('--dry-run');

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

async function ask(prompt, maxTokens = 8000) {
  const msg = await anthropic.messages.create({
    model: 'claude-opus-4-5',
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }],
  });
  return msg.content[0].text;
}

async function run() {
  console.log('\n📖 Quarterly Writing Guide Update\n');

  if (!fs.existsSync(GUIDE_PATH)) {
    console.error('✗ writing-guide.md not found at', GUIDE_PATH);
    process.exit(1);
  }

  const currentGuide = fs.readFileSync(GUIDE_PATH, 'utf8');
  console.log(`  Current guide: ${currentGuide.split('\n').length} lines`);

  const today = new Date().toISOString().slice(0, 10);

  console.log('  Calling Claude for best-practice research...');

  const updatedGuide = await ask(`You are updating a global writing guide for an SEO content system that generates blog posts for clients across a wide range of industries and niches.

Today's date: ${today}

This guide is injected into every blog article generation prompt regardless of client industry. It governs universal voice, structure, SEO technique, and AI/LLM citation optimisation that applies to any type of business or niche. Industry-specific guidance is handled separately at the per-client level ; this guide must remain industry-agnostic.

Here is the CURRENT version of the guide:

---
${currentGuide}
---

Your task: produce an UPDATED version of this guide that:

1. PRESERVES all core principles, voice standards, structural rules, and formatting requirements that are still valid
2. UPDATES any tactics or recommendations that may have evolved ; particularly around:
   - AI Overviews / Google SGE behaviour and what content formats it now favours
   - LLM citation patterns (ChatGPT, Perplexity, Claude) ; what structures get cited most
   - Current SEO best practices for blog content (E-E-A-T signals, helpful content, etc.)
   - Emerging content formats that are performing well for home services / contractor niches
   - Any changes in how structured data, FAQ schema, or listicles are being treated
3. ADDS any new sections or guidance that would meaningfully improve content quality or AI visibility that isn't already covered
4. REMOVES or revises anything that is outdated, no longer best practice, or contradicted by how search and AI have evolved

Rules:
- Keep the same markdown formatting and section structure where possible
- Add a single comment line at the very top: "<!-- Last updated: ${today} -->"
- Do not pad the guide with fluff ; only add guidance that is genuinely actionable
- Keep the per-client overrides section at the bottom unchanged
- Return ONLY the full updated markdown content of the guide ; nothing else, no explanation`);

  if (DRY_RUN) {
    console.log('\n--- DRY RUN ; updated guide (not written) ---\n');
    console.log(updatedGuide);
    console.log('\n--- END DRY RUN ---');
    return;
  }

  fs.writeFileSync(GUIDE_PATH, updatedGuide.trim() + '\n');
  console.log(`  ✓ Guide updated (${updatedGuide.split('\n').length} lines)`);

  // Commit and push
  try {
    const repoRoot = path.join(__dirname, '..');
    execSync('git add config/writing-guide.md', { cwd: repoRoot, stdio: 'inherit' });

    const status = execSync('git diff --cached --stat', { cwd: repoRoot }).toString().trim();
    if (!status) {
      console.log('  ↷ No changes detected ; guide is already up to date');
      return;
    }

    execSync(
      `git commit -m "Quarterly writing guide update (${today})\n\nAutomatically updated by 12-update-writing-guide.js\nReviews current SEO and LLM citation best practices."`,
      { cwd: repoRoot, stdio: 'inherit' }
    );

    execSync('git push origin main', { cwd: repoRoot, stdio: 'inherit' });
    console.log('  ✓ Committed and pushed to GitHub');
    console.log('  ✓ Railway will auto-deploy with updated guide');
  } catch (err) {
    console.error('  ✗ Git error:', err.message);
    console.log('  Guide was written to disk ; commit manually with: git add config/writing-guide.md && git commit && git push');
  }

  console.log('\n✓ Done.\n');
}

run().catch((err) => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
