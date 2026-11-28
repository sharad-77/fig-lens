import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const INDEX_SCHEMA_VERSION = 1;

/**
 * Resolve the root directory used for FigLens's persistent disk cache.
 */
export function getCacheRoot() {
  return process.env.FIG_LENS_CACHE_DIR || path.join(os.homedir(), '.cache', 'fig-lens');
}

/**
 * Convert a Figma GUID (e.g. "2026:8076") into a safe filename stem.
 */
export function sanitizeNodeId(nodeId) {
  return String(nodeId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Compute a deterministic cache key for a .fig file based on its canonical path,
 * byte size, and modification timestamp.
 */
export function computeDocKey(filePath, stat) {
  const resolved = path.resolve(filePath);
  const base = path.basename(resolved, path.extname(resolved))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'document';
  const digest = crypto
    .createHash('sha1')
    .update(`${resolved}|${stat.size}|${Math.trunc(stat.mtimeMs)}|v${INDEX_SCHEMA_VERSION}`)
    .digest('hex')
    .slice(0, 12);
  return `${base}-${digest}`;
}

export function getDocCachePaths(docKey, cacheRoot = getCacheRoot()) {
  const dir = path.join(cacheRoot, 'docs', docKey);
  return {
    dir,
    metaPath: path.join(dir, 'meta.json'),
    summaryPath: path.join(dir, 'summary.json'),
    nodesPath: path.join(dir, 'nodes.json'),
    imagesManifestPath: path.join(dir, 'images-manifest.json'),
    imagesDir: path.join(dir, 'images'),
    rendersDir: path.join(dir, 'renders'),
    screensDir: path.join(dir, 'screens'),
    thumbnailPath: path.join(dir, 'thumbnail.png'),
  };
}

export async function ensureDocCacheDirs(paths) {
  await Promise.all([
    fsp.mkdir(paths.dir, { recursive: true }),
    fsp.mkdir(paths.imagesDir, { recursive: true }),
    fsp.mkdir(paths.rendersDir, { recursive: true }),
    fsp.mkdir(paths.screensDir, { recursive: true }),
  ]);
}

export async function writeJsonAtomic(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(value));
  await fsp.rename(tmpPath, filePath);
}

export async function readJsonIfExists(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err instanceof SyntaxError)) {
      return null;
    }
    throw err;
  }
}

export function detectImageFormat(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return { mime: 'application/octet-stream', ext: 'bin', empty: true };
  }
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: 'image/png', ext: 'png', empty: false };
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', empty: false };
  }
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) {
    return { mime: 'image/webp', ext: 'webp', empty: false };
  }
  const head = Buffer.from(bytes.subarray(0, Math.min(64, bytes.byteLength))).toString('utf8').trimStart();
  if (head.startsWith('<svg') || head.startsWith('<?xml')) {
    return { mime: 'image/svg+xml', ext: 'svg', empty: false };
  }
  return { mime: 'application/octet-stream', ext: 'bin', empty: false };
}

/**
 * Check whether a valid, up-to-date cache exists for filePath + stat.
 */
export async function loadCacheMetadataIfValid(filePath, stat, cacheRoot = getCacheRoot()) {
  const docKey = computeDocKey(filePath, stat);
  const paths = getDocCachePaths(docKey, cacheRoot);
  const meta = await readJsonIfExists(paths.metaPath);
  if (!meta) return null;
  if (
    meta.schemaVersion !== INDEX_SCHEMA_VERSION ||
    meta.fileSize !== stat.size ||
    Math.trunc(meta.mtimeMs) !== Math.trunc(stat.mtimeMs)
  ) {
    return null;
  }
  if (!fs.existsSync(paths.summaryPath) || !fs.existsSync(paths.nodesPath)) {
    return null;
  }
  return { docKey, paths, meta };
}

/**
 * Persist extracted binary images to disk so the worker heap never holds hundreds of
 * megabytes of uncompressed image buffers unless a specific frame needs them.
 */
export async function writeExtractedImagesToCache(paths, imageEntries) {
  const manifest = {};
  for (const [hash, bytes] of imageEntries) {
    if (!hash || !bytes || bytes.byteLength === 0) continue;
    const safeHash = String(hash).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeHash) continue;
    const info = detectImageFormat(bytes);
    const outPath = path.join(paths.imagesDir, safeHash);
    if (!fs.existsSync(outPath)) {
      await fsp.writeFile(outPath, bytes);
    }
    manifest[safeHash] = {
      mime: info.mime,
      ext: info.ext,
      byteLength: bytes.byteLength,
    };
  }
  await writeJsonAtomic(paths.imagesManifestPath, manifest);
  return manifest;
}

export function getRenderCachePath(paths, frameId, scale = 1) {
  const suffix = scale === 1 ? '' : `@${scale}x`;
  return path.join(paths.rendersDir, `${sanitizeNodeId(frameId)}${suffix}.png`);
}

export function getScreenDetailCachePath(paths, frameId) {
  return path.join(paths.screensDir, `${sanitizeNodeId(frameId)}.json`);
}

export async function listRecentDocuments(cacheRoot = getCacheRoot()) {
  const recentPath = path.join(cacheRoot, 'recent.json');
  const items = await readJsonIfExists(recentPath);
  if (!Array.isArray(items)) return [];
  return items.filter((item) => item && typeof item.filePath === 'string' && fs.existsSync(item.filePath));
}

export async function recordRecentDocument(entry, cacheRoot = getCacheRoot()) {
  const recentPath = path.join(cacheRoot, 'recent.json');
  const existing = await listRecentDocuments(cacheRoot);
  const resolvedPath = path.resolve(entry.filePath);
  const filtered = existing.filter((item) => path.resolve(item.filePath) !== resolvedPath);
  const updated = [
    {
      ...entry,
      filePath: resolvedPath,
      openedAt: new Date().toISOString(),
    },
    ...filtered,
  ].slice(0, 12);
  await writeJsonAtomic(recentPath, updated);
  return updated;
}
