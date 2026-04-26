/**
 * lib/tasks.js
 * Task tracking ; reads and writes the committed monthly task list per client.
 *
 * File: data/{client-id}/tasks.json
 * Structure:
 * {
 *   clientId: "example-client",
 *   months: {
 *     "2026-02": {
 *       tasks: [
 *         {
 *           id: "1",
 *           task: "...", rationale: "...", priority: "high",
 *           status: "verified",
 *           // lifecycle timestamps (set by updateTaskStatus)
 *           startedAt: "2026-02-01", shippedAt: "2026-02-15", verifiedAt: "2026-03-01",
 *           // artifacts (set by updateTaskStatus via meta param)
 *           prUrl: "https://github.com/...", prNumber: 42, liveUrl: "https://...",
 *           mergedCommit: "abc123",
 *           // for failed tasks
 *           errorDetails: "...",
 *         },
 *         ...
 *       ]
 *     }
 *   }
 * }
 *
 * Status lifecycle:
 *   not-started → in-progress → shipped → verified
 *                                       ↘ failed (any step can fail)
 *
 * - not-started  Task exists, no work started.
 * - in-progress  Work began: branch created, PR opened, draft scheduled, etc.
 *                Artifact: prUrl, branch, scheduledPublishDate.
 * - shipped      Code merged / post published. Artifact: mergedCommit, liveUrl,
 *                shippedAt. NOT YET verified that the fix actually works.
 * - verified     Verification confirmed the fix landed and works (e.g. URL
 *                returns 200 and latest audit no longer sees the issue).
 *                Artifact: verifiedAt.
 * - failed       Task errored out. Artifact: errorDetails.
 *
 * `completed` is retained as a backward-compat alias that's treated as
 * `shipped` by the retrospective scorer but not written by new code.
 */

export const STATUS = Object.freeze({
  NOT_STARTED: 'not-started',
  IN_PROGRESS: 'in-progress',
  SHIPPED:     'shipped',
  VERIFIED:    'verified',
  FAILED:      'failed',
  // Retained for older tasks on disk. New code should prefer SHIPPED / VERIFIED.
  COMPLETED:   'completed',
});

const TERMINAL = new Set([STATUS.SHIPPED, STATUS.VERIFIED, STATUS.COMPLETED, STATUS.FAILED]);

export function isTerminalStatus(status) {
  return TERMINAL.has(status);
}

export function isCompleted(task) {
  // Treat completed/shipped/verified as "done" for retrospective purposes.
  return task.status === STATUS.SHIPPED
      || task.status === STATUS.VERIFIED
      || task.status === STATUS.COMPLETED;
}

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data');

function tasksFilePath(clientId) {
  return path.join(DATA_DIR, clientId, 'tasks.json');
}

/**
 * Load tasks.json for a client. Returns empty structure if not found.
 */
export function loadTasks(clientId) {
  const fp = tasksFilePath(clientId);
  if (!fs.existsSync(fp)) {
    return { clientId, months: {} };
  }
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

/**
 * Save tasks.json for a client.
 */
export function saveTasks(clientId, data) {
  const fp = tasksFilePath(clientId);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(data, null, 2));
}

/**
 * Get committed tasks for a specific month.
 * @param {string} clientId
 * @param {string} monthLabel - 'YYYY-MM'
 * @returns {Array} tasks array (may be empty)
 */
export function getMonthTasks(clientId, monthLabel) {
  const data = loadTasks(clientId);
  return data.months?.[monthLabel]?.tasks || [];
}

/**
 * Save this month's AI-generated task list to tasks.json.
 *
 * Uncompleted tasks from the most recent prior month are carried forward
 * and prepended to the new list. Carryover tasks keep their existing
 * status (in-progress / not-started), startedAt, and are tagged with a
 * `carriedFrom` field pointing to their origin month. Deduplication is
 * performed against the freshly generated tasks by case-insensitive,
 * whitespace-normalized task text so a newly regenerated task doesn't
 * double up with a carryover.
 *
 * If the same month is saved twice (e.g. pipeline re-run), existing
 * statuses and completion metadata are preserved per task via the
 * normalized text key.
 *
 * @param {string} clientId
 * @param {string} monthLabel - 'YYYY-MM'
 * @param {Array} tasks - [{ task, rationale, priority }] from analysis.js
 */
export function saveMonthTasks(clientId, monthLabel, tasks) {
  const data = loadTasks(clientId);
  if (!data.months) data.months = {};

  const norm = (s) => (s || '').trim().toLowerCase().replace(/\s+/g, ' ');

  // Pull uncompleted tasks from the most recent prior month (if any)
  const priorLabel = Object.keys(data.months)
    .filter((m) => m < monthLabel)
    .sort()
    .reverse()[0];
  const carryovers = priorLabel
    ? (data.months[priorLabel].tasks || [])
        .filter((t) => t.status !== 'completed')
        .map((t) => ({
          task: t.task,
          rationale: t.rationale,
          priority: t.priority,
          implementable: t.implementable,
          ...(t.implementSpec ? { implementSpec: t.implementSpec } : {}),
          ...(t.source ? { source: t.source } : {}),
          status: t.status,
          carriedFrom: t.carriedFrom || priorLabel,
          ...(t.startedAt ? { startedAt: t.startedAt } : {}),
        }))
    : [];

  // Build fresh AI-generated tasks
  const fresh = tasks.map((t) => {
    const entry = {
      task: t.task,
      rationale: t.rationale,
      priority: t.priority || 'medium',
      implementable: t.implementable === true,
      status: 'not-started',
    };
    if (t.implementSpec) entry.implementSpec = t.implementSpec;
    if (t.source) entry.source = t.source;
    return entry;
  });

  // Merge carryovers first, then fresh. Dedupe by normalized task text.
  const seen = new Set();
  const merged = [];
  for (const t of [...carryovers, ...fresh]) {
    const key = norm(t.task);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(t);
  }

  // If this month already has saved tasks (re-run of same month's pipeline),
  // preserve per-task status and completion metadata.
  const existing = data.months[monthLabel]?.tasks || [];
  const existingByText = new Map(existing.map((t) => [norm(t.task), t]));

  const finalTasks = merged.map((t, i) => {
    const prev = existingByText.get(norm(t.task));
    const withId = { ...t, id: String(i + 1) };
    if (prev) {
      withId.status = prev.status;
      if (prev.completedAt) withId.completedAt = prev.completedAt;
      if (prev.completedBy) withId.completedBy = prev.completedBy;
      if (prev.startedAt && !withId.startedAt) withId.startedAt = prev.startedAt;
    }
    return withId;
  });

  data.months[monthLabel] = { tasks: finalTasks };
  saveTasks(clientId, data);
}

/**
 * Update a single task's status in tasks.json.
 * @param {string} clientId
 * @param {string} monthLabel - 'YYYY-MM'
 * @param {string} taskId - string id e.g. "1"
 * @param {string} status - 'not-started'|'in-progress'|'completed'
 */
/**
 * Update a task's status and optionally attach artifact metadata.
 *
 * @param {string} clientId
 * @param {string} monthLabel
 * @param {string} taskId
 * @param {string} status - one of STATUS.* values
 * @param {string|object} methodOrMeta - either a legacy method string
 *   ('auto'|'manual'), or an object with metadata to merge onto the task:
 *   { method, prUrl, prNumber, liveUrl, mergedCommit, errorDetails, branch, ... }
 *   A string is treated as { method } for backward compat.
 */
export function updateTaskStatus(clientId, monthLabel, taskId, status, methodOrMeta) {
  const data = loadTasks(clientId);
  const tasks = data.months?.[monthLabel]?.tasks;
  if (!tasks) return;
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;

  const today = new Date().toISOString().slice(0, 10);
  const nowIso = new Date().toISOString();
  const meta = typeof methodOrMeta === 'string' ? { method: methodOrMeta } : (methodOrMeta || {});

  task.status = status;

  if (status === STATUS.IN_PROGRESS && !task.startedAt) {
    task.startedAt = today;
  }
  if (status === STATUS.SHIPPED) {
    task.shippedAt = task.shippedAt || nowIso;
  }
  if (status === STATUS.VERIFIED) {
    task.verifiedAt = task.verifiedAt || nowIso;
  }
  if (status === STATUS.FAILED && meta.errorDetails) {
    task.errorDetails = meta.errorDetails;
    task.failedAt = task.failedAt || nowIso;
  }
  // Backward compat: callers still passing 'completed' get both markers.
  if (status === STATUS.COMPLETED) {
    task.completedAt = today;
  }

  if (meta.method) task.completedBy = meta.method;
  for (const key of ['prUrl', 'prNumber', 'liveUrl', 'mergedCommit', 'branch', 'scheduledPublishDate']) {
    if (meta[key] !== undefined) task[key] = meta[key];
  }

  saveTasks(clientId, data);
}

/**
 * Get the prior month's tasks for the retrospective section.
 * @param {string} clientId
 * @param {string} currentMonthLabel - 'YYYY-MM'
 * @returns {{ monthLabel: string, tasks: Array }}
 */
export function getPriorMonthTasks(clientId, currentMonthLabel) {
  const [year, month] = currentMonthLabel.split('-').map(Number);
  const prior = new Date(year, month - 2, 1);
  const priorLabel = prior.toISOString().slice(0, 7);
  return {
    monthLabel: priorLabel,
    tasks: getMonthTasks(clientId, priorLabel),
  };
}

/**
 * Score the retrospective based on prior month task completion.
 * Shipped + verified + completed all count as "done". Failed tasks are
 * surfaced separately so the retrospective can call them out.
 * @param {Array} tasks
 * @returns {{ total, completed, inProgress, notStarted, failed, verified, completionRate }}
 */
export function scoreRetrospective(tasks) {
  const total = tasks.length;
  // "Done" includes shipped + verified + legacy completed
  const done = tasks.filter(isCompleted).length;
  const verified = tasks.filter((t) => t.status === STATUS.VERIFIED).length;
  const inProgress = tasks.filter((t) => t.status === STATUS.IN_PROGRESS).length;
  const notStarted = tasks.filter((t) => t.status === STATUS.NOT_STARTED).length;
  const failed = tasks.filter((t) => t.status === STATUS.FAILED).length;
  return {
    total,
    completed: done,   // alias for backward compat with callers
    verified,
    inProgress,
    notStarted,
    failed,
    completionRate: total > 0 ? Math.round((done / total) * 100) : 0,
  };
}
