/**
 * bot/lib/data.js
 * Reads client config and latest data files from disk.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getCurrentMonthLabel, getPriorMonthLabel } from '../../lib/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');
const DATA_DIR = path.join(ROOT, 'data');
const CLIENTS_PATH = path.join(ROOT, 'config/clients.js');

/**
 * Dynamically import clients config (cache-busted so edits are picked up).
 */
export async function getClients() {
  const mod = await import(`${CLIENTS_PATH}?t=${Date.now()}`);
  return mod.clients;
}

/**
 * Get a single client by ID (case-insensitive, partial match).
 */
export async function findClient(query) {
  const clients = await getClients();
  const q = query.toLowerCase();
  return (
    clients.find((c) => c.id === q) ||
    clients.find((c) => c.name.toLowerCase() === q) ||
    clients.find((c) => c.id.includes(q) || c.name.toLowerCase().includes(q))
  );
}

/**
 * Get the latest month folder that has data for a client.
 */
export function getLatestMonth(clientId) {
  const clientDir = path.join(DATA_DIR, clientId);
  if (!fs.existsSync(clientDir)) return null;

  const months = fs
    .readdirSync(clientDir)
    .filter((d) => /^\d{4}-\d{2}$/.test(d) && fs.statSync(path.join(clientDir, d)).isDirectory())
    .sort()
    .reverse();

  return months[0] || null;
}

/**
 * Read a JSON data file for a client/month.
 * Returns null if the file doesn't exist.
 */
export function readDataFile(clientId, month, filename) {
  const filePath = path.join(DATA_DIR, clientId, month, filename);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Read the cumulative tasks.json for a client.
 */
export function readTasks(clientId) {
  const filePath = path.join(DATA_DIR, clientId, 'tasks.json');
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Get a full data snapshot for a client (latest month).
 */
export function getClientSnapshot(clientId, month) {
  const m = month || getLatestMonth(clientId);
  if (!m) return null;

  return {
    month: m,
    gsc: readDataFile(clientId, m, 'gsc.json'),
    ahrefs: readDataFile(clientId, m, 'ahrefs.json'),
    crawl: readDataFile(clientId, m, 'crawl.json'),
    analysis: readDataFile(clientId, m, 'analysis.json'),
    tasks: readTasks(clientId),
  };
}

/**
 * Get all client IDs that have data folders.
 */
export function getClientIdsWithData() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR).filter((d) => {
    const stat = fs.statSync(path.join(DATA_DIR, d));
    return stat.isDirectory() && d !== 'node_modules';
  });
}

/**
 * Build autocomplete choices from client list.
 */
export async function getClientChoices(focused) {
  const clients = await getClients();
  const q = focused.toLowerCase();
  return clients
    .filter((c) => !q || c.id.includes(q) || c.name.toLowerCase().includes(q))
    .slice(0, 25)
    .map((c) => ({ name: `${c.name} (${c.id})`, value: c.id }));
}
