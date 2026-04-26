/**
 * lib/claude.js
 * Shared Anthropic SDK wrapper with per-call and per-run token governors,
 * retry-on-rate-limit, and cumulative usage tracking.
 *
 * Before this wrapper, analysis.js and content-writer.js each instantiated
 * their own Anthropic client and called messages.create() with no budget or
 * retry logic. A malformed prompt or rate-limit cascade could balloon costs
 * silently. This module centralizes policy.
 *
 * Env vars:
 *   ANTHROPIC_API_KEY      ; required
 *   CLAUDE_RUN_BUDGET      ; max tokens (input + output) per pipeline run
 *                            before askClaude() refuses new calls. Default
 *                            1,000,000 (~$3 at Sonnet 4.5 $3/M rate).
 *   CLAUDE_PER_CALL_CAP    ; hard ceiling on max_tokens per single call.
 *                            Overrides any caller-specified value above it.
 *                            Default 8192.
 *   CLAUDE_DEFAULT_MODEL   ; model ID. Default 'claude-sonnet-4-5'.
 */

import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const DEFAULT_MODEL   = process.env.CLAUDE_DEFAULT_MODEL  || 'claude-sonnet-4-5';
const PER_CALL_CAP    = parseInt(process.env.CLAUDE_PER_CALL_CAP   || '8192',    10);
const PER_RUN_BUDGET  = parseInt(process.env.CLAUDE_RUN_BUDGET     || '1000000', 10);

const usage = {
  totalInputTokens: 0,
  totalOutputTokens: 0,
  callCount: 0,
  byLabel: {},
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call Claude with retry + budget enforcement.
 *
 * @param {string} prompt - user message content
 * @param {object} opts
 * @param {string} [opts.model]      - override default model
 * @param {number} [opts.maxTokens]  - requested max output tokens (capped at PER_CALL_CAP)
 * @param {string} [opts.system]     - optional system prompt
 * @param {string} [opts.label]      - short tag for usage tracking (e.g. 'analysis.taskList')
 * @param {number} [opts.retries]    - max retry attempts on 429 / 5xx (default 3)
 * @returns {Promise<string>} message text
 */
export async function askClaude(prompt, opts = {}) {
  const {
    model     = DEFAULT_MODEL,
    maxTokens = 4096,
    system,
    label     = 'unlabeled',
    retries   = 3,
  } = opts;

  const cappedMaxTokens = Math.min(maxTokens, PER_CALL_CAP);

  // Budget check ; use a conservative projection (input rough-estimate + output cap)
  const projectedCost = Math.ceil(prompt.length / 4) + cappedMaxTokens;
  const runningTotal = usage.totalInputTokens + usage.totalOutputTokens;
  if (runningTotal + projectedCost > PER_RUN_BUDGET) {
    throw new Error(
      `Claude budget exhausted: ${runningTotal} tokens already used this run, ` +
      `projected ${projectedCost} more would exceed CLAUDE_RUN_BUDGET=${PER_RUN_BUDGET}. ` +
      `Raise the budget or split the pipeline into smaller runs.`,
    );
  }

  let attempt = 0;
  let lastErr;
  while (attempt <= retries) {
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: cappedMaxTokens,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
      });

      const inTok  = msg.usage?.input_tokens  || 0;
      const outTok = msg.usage?.output_tokens || 0;
      usage.totalInputTokens  += inTok;
      usage.totalOutputTokens += outTok;
      usage.callCount += 1;
      if (!usage.byLabel[label]) usage.byLabel[label] = { calls: 0, input: 0, output: 0 };
      usage.byLabel[label].calls  += 1;
      usage.byLabel[label].input  += inTok;
      usage.byLabel[label].output += outTok;

      return msg.content[0].text;
    } catch (err) {
      lastErr = err;
      const status = err.status || err.response?.status || 0;
      const isRetryable = status === 429 || (status >= 500 && status < 600);
      if (!isRetryable || attempt === retries) throw err;

      const delay = Math.min(1000 * Math.pow(2, attempt), 30000);
      console.warn(`  ⚠ Claude ${status} on ${label}, retrying in ${delay}ms (attempt ${attempt + 1}/${retries + 1})`);
      await sleep(delay);
      attempt += 1;
    }
  }
  throw lastErr;
}

/**
 * Reset the in-process usage counters. Call between pipeline runs if the
 * process is long-lived; single-shot scripts don't need this.
 */
export function resetUsage() {
  usage.totalInputTokens  = 0;
  usage.totalOutputTokens = 0;
  usage.callCount = 0;
  usage.byLabel = {};
}

/**
 * Snapshot current usage. Call at end of a pipeline phase to log costs.
 */
export function getUsage() {
  return {
    callCount: usage.callCount,
    totalInputTokens:  usage.totalInputTokens,
    totalOutputTokens: usage.totalOutputTokens,
    totalTokens:       usage.totalInputTokens + usage.totalOutputTokens,
    budget:            PER_RUN_BUDGET,
    remaining:         Math.max(0, PER_RUN_BUDGET - (usage.totalInputTokens + usage.totalOutputTokens)),
    byLabel:           { ...usage.byLabel },
  };
}

/**
 * Format a usage snapshot as a printable summary.
 */
export function formatUsage(u = getUsage()) {
  const lines = [
    `Claude usage: ${u.callCount} calls, ${u.totalTokens.toLocaleString()} tokens (${u.totalInputTokens.toLocaleString()} in / ${u.totalOutputTokens.toLocaleString()} out)`,
    `Budget: ${u.totalTokens.toLocaleString()} / ${u.budget.toLocaleString()} (${Math.round((u.totalTokens / u.budget) * 100)}% used)`,
  ];
  const labels = Object.entries(u.byLabel).sort(([, a], [, b]) => (b.input + b.output) - (a.input + a.output));
  for (const [label, stats] of labels) {
    lines.push(`  - ${label}: ${stats.calls} call(s), ${(stats.input + stats.output).toLocaleString()} tokens`);
  }
  return lines.join('\n');
}
