#!/usr/bin/env node
/**
 * Zero-dependency local static HTTP server for LN Shelf.
 *
 * Features:
 * - Accurate MIME types for HTML, CSS, ES Modules, Web App Manifest, SVG, PNG, etc.
 * - Configurable --host, --port, and --base-path (also via HOST, PORT, BASE_PATH env vars)
 *   to verify both root and subpath deployments (e.g. GitHub Pages /ln-shelf/).
 * - Disables caching for sw.js and manifest.webmanifest so PWA updates apply immediately.
 * - Strict path traversal protection.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.epub': 'application/epub+zip',
  '.woff2': 'font/woff2',
});

function parseArgs(argv) {
  const options = {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 4173),
    basePath: process.env.BASE_PATH || '/',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      options.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      options.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length));
    } else if (arg === '--base-path' && argv[i + 1]) {
      options.basePath = argv[++i];
    } else if (arg.startsWith('--base-path=')) {
      options.basePath = arg.slice('--base-path='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/serve.mjs [--host 127.0.0.1] [--port 4173] [--base-path /]'
      );
      process.exit(0);
    }
  }

  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }

  options.basePath = normalizeBasePath(options.basePath);
  return options;
}

function normalizeBasePath(rawPath) {
  let normalized = String(rawPath || '/').trim();
  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`;
  }
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function resolveSafeFilePath(relativeUrlPath) {
  const cleaned = relativeUrlPath.replace(/^\/+/, '');
  const target = cleaned === '' ? 'index.html' : cleaned;
  const absolutePath = path.resolve(ROOT_DIR, target);

  if (absolutePath !== ROOT_DIR && !absolutePath.startsWith(`${ROOT_DIR}${path.sep}`)) {
    return null;
  }
  return absolutePath;
}

function getCacheControl(relativePath) {
  const normalized = relativePath.replace(/^\/+/, '');
  if (normalized === 'sw.js' || normalized === 'manifest.webmanifest') {
    return 'no-cache, no-store, must-revalidate';
  }
  return 'no-cache';
}

function createServer(basePath) {
  const basePrefixWithSlash = basePath === '/' ? '/' : `${basePath}/`;

  return http.createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const requestUrl = new URL(req.url || '/', 'http://localhost');
      let pathname;
      try {
        pathname = decodeURIComponent(requestUrl.pathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }

      // Redirect exact subpath without trailing slash (e.g. /ln-shelf -> /ln-shelf/)
      // so relative asset URLs resolve cleanly within the subpath.
      if (basePath !== '/' && pathname === basePath) {
        res.writeHead(301, { Location: `${basePath}/${requestUrl.search}` });
        res.end();
        return;
      }

      if (basePath !== '/' && !pathname.startsWith(basePrefixWithSlash)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const relativePath =
        basePath === '/' ? pathname : pathname.slice(basePath.length);

      let filePath = resolveSafeFilePath(relativePath);
      if (!filePath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      let stat;
      try {
        stat = await fs.stat(filePath);
        if (stat.isDirectory()) {
          filePath = path.join(filePath, 'index.html');
          stat = await fs.stat(filePath);
        }
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      // Prevent serving hidden dotfiles like .git or .gitignore
      const relFromRoot = path.relative(ROOT_DIR, filePath);
      if (relFromRoot.split(path.sep).some((segment) => segment.startsWith('.'))) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const headers = {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Cache-Control': getCacheControl(relFromRoot),
        'X-Content-Type-Options': 'nosniff',
      };

      res.writeHead(200, headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }

      const body = await fs.readFile(filePath);
      res.end(body);
    } catch (error) {
      console.error('[ln-shelf serve] Error handling request:', error);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal Server Error');
    }
  });
}

const config = parseArgs(process.argv.slice(2));
const server = createServer(config.basePath);

server.listen(config.port, config.host, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : config.port;
  const suffix = config.basePath === '/' ? '/' : `${config.basePath}/`;
  console.log(`LN Shelf dev server listening at http://${config.host}:${actualPort}${suffix}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
