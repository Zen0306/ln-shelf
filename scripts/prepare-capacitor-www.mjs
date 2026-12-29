#!/usr/bin/env node
/**
 * Prepare a clean, minimal `www/` staging directory for Capacitor Android packaging.
 *
 * Copies ONLY the static vanilla ESM web application files (`index.html`,
 * `manifest.webmanifest`, `assets/`, `vendor/`, `src/`) so `node_modules/`,
 * `.git/`, `docs/`, `scripts/`, `sw.js`, and any temporary/test files are never
 * bundled into the Android `.apk`.
 *
 * Flags:
 * - `--dry-run`: Validate and print the exact file list without writing `www/`.
 * - `--clean`:   Remove `www/` cleanly.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const WWW_DIR = path.join(REPO_ROOT, 'www');

export const ALLOWED_TOP_LEVEL_ENTRIES = Object.freeze([
  'index.html',
  'manifest.webmanifest',
  'assets',
  'vendor',
  'src',
]);

const FORBIDDEN_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'docs',
  'scripts',
  'android',
  'www',
  'sw.js',
  'package.json',
  'package-lock.json',
  'capacitor.config.json',
]);

const FORBIDDEN_EXTENSIONS = new Set(['.epub', '.apk', '.py', '.log', '.tmp']);

export function isAllowedRelativePath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..')) return false;
  const segments = normalized.split('/');
  if (segments.some((seg) => !seg || seg.startsWith('.') || FORBIDDEN_SEGMENTS.has(seg))) {
    return false;
  }
  const top = segments[0];
  if (!ALLOWED_TOP_LEVEL_ENTRIES.includes(top)) return false;
  const ext = path.extname(normalized).toLowerCase();
  if (FORBIDDEN_EXTENSIONS.has(ext)) return false;
  return true;
}

async function collectFilesFromEntry(rootDir, entryName) {
  const absEntry = path.join(rootDir, entryName);
  const stat = await fs.stat(absEntry);
  if (stat.isFile()) {
    return [entryName];
  }
  if (!stat.isDirectory()) {
    return [];
  }

  /** @type {string[]} */
  const collected = [];
  async function walk(currentAbs, currentRel) {
    const items = await fs.readdir(currentAbs, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const nextRel = `${currentRel}/${item.name}`;
      const nextAbs = path.join(currentAbs, item.name);
      if (item.isDirectory()) {
        await walk(nextAbs, nextRel);
      } else if (item.isFile()) {
        collected.push(nextRel);
      }
    }
  }
  await walk(absEntry, entryName);
  return collected;
}

/**
 * Collect and validate all static web assets to stage into `www/`.
 * @param {string} [rootDir]
 * @returns {Promise<string[]>}
 */
export async function collectCapacitorWebAssets(rootDir = REPO_ROOT) {
  /** @type {string[]} */
  const files = [];
  for (const entry of ALLOWED_TOP_LEVEL_ENTRIES) {
    const entryFiles = await collectFilesFromEntry(rootDir, entry);
    files.push(...entryFiles);
  }
  files.sort((a, b) => a.localeCompare(b));

  for (const rel of files) {
    if (!isAllowedRelativePath(rel)) {
      throw new Error(`Forbidden or unexpected file in Capacitor webDir manifest: ${rel}`);
    }
  }

  if (files.length === 0) {
    throw new Error('No web assets collected for Capacitor staging.');
  }
  return files;
}

export async function prepareCapacitorWww({
  rootDir = REPO_ROOT,
  outDir = WWW_DIR,
  dryRun = false,
} = {}) {
  const files = await collectCapacitorWebAssets(rootDir);
  if (dryRun) {
    return { dryRun: true, outDir, count: files.length, files };
  }

  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });

  for (const rel of files) {
    const srcAbs = path.join(rootDir, rel);
    const dstAbs = path.join(outDir, rel);
    await fs.mkdir(path.dirname(dstAbs), { recursive: true });
    await fs.copyFile(srcAbs, dstAbs);
  }

  return { dryRun: false, outDir, count: files.length, files };
}

export async function cleanCapacitorWww(outDir = WWW_DIR) {
  await fs.rm(outDir, { recursive: true, force: true });
  return { cleaned: true, outDir };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--clean')) {
    const res = await cleanCapacitorWww();
    console.log(`[cap:clean] Removed ${path.relative(REPO_ROOT, res.outDir) || 'www'}`);
    return;
  }

  const dryRun = args.has('--dry-run');
  const res = await prepareCapacitorWww({ dryRun });
  if (dryRun) {
    console.log(
      `[cap:prepare --dry-run] Verified ${res.count} clean static assets for Capacitor www/ (0 forbidden files).`
    );
  } else {
    console.log(
      `[cap:prepare] Staged ${res.count} clean static assets into ${path.relative(REPO_ROOT, res.outDir)}/.`
    );
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[cap:prepare] Error:', err?.message || err);
    process.exitCode = 1;
  });
}
