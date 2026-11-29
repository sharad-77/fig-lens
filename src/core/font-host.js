import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fontManager, UnsupportedFontFormatError } from '@open-pencil/core/text';
import { parseFontStyle, normalizeFontFamily } from '@open-pencil/scene-graph/font-style';
import { getCacheRoot, sanitizeNodeId } from './cache.js';

const execFileAsync = promisify(execFile);

const SUPPORTED_FONT_EXTS = new Set(['.ttf', '.otf', '.ttc', '.otc']);
const NEGATIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const WEB_FETCH_TIMEOUT_MS = 2500;

function normalizeKey(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
}

function parseFontFilenameGuess(filePath) {
  const stem = path.basename(filePath, path.extname(filePath));
  const parts = stem.split(/[-_]+/);
  if (parts.length <= 1) {
    return { family: stem.trim(), style: 'Regular' };
  }
  const last = parts[parts.length - 1];
  const parsed = parseFontStyle(last);
  const styleWords = ['regular', 'bold', 'italic', 'medium', 'semibold', 'light', 'thin', 'black', 'extrabold', 'extralight', 'book', 'condensed'];
  if (styleWords.some((w) => last.toLowerCase().includes(w)) || parsed.weight !== 400 || parsed.italic) {
    return {
      family: parts.slice(0, -1).join(' ').trim(),
      style: last.trim(),
    };
  }
  return { family: stem.replace(/[_]+/g, ' ').trim(), style: 'Regular' };
}

function scanCustomFontDir(dirPath, familyMap) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      scanCustomFontDir(full, familyMap);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!SUPPORTED_FONT_EXTS.has(ext)) continue;

    const guess = parseFontFilenameGuess(full);
    if (!guess.family) continue;
    addFontCandidate(familyMap, guess.family, guess.style || 'Regular', full);
  }
}

function addFontCandidate(familyMap, familyName, styleName, filePath) {
  const fam = String(familyName || '').trim();
  if (!fam) return;
  const key = normalizeKey(fam);
  let record = familyMap.get(key);
  if (!record) {
    record = { family: fam, faces: new Map() };
    familyMap.set(key, record);
  }
  const style = String(styleName || 'Regular').trim() || 'Regular';
  const styleKey = normalizeKey(style);
  if (!record.faces.has(styleKey)) {
    const parsed = parseFontStyle(style);
    record.faces.set(styleKey, {
      style,
      weight: parsed.weight || 400,
      italic: Boolean(parsed.italic),
      filePath,
    });
  }
}

async function scanSystemFontsWithFontconfig(familyMap) {
  try {
    const { stdout } = await execFileAsync(
      'fc-list',
      ['--format=%{family}\t%{style}\t%{file}\n'],
      { timeout: 3500, maxBuffer: 8 * 1024 * 1024 }
    );
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [rawFamilies, rawStyles, filePath] = line.split('\t');
      if (!rawFamilies || !filePath) continue;
      const ext = path.extname(filePath.trim()).toLowerCase();
      if (!SUPPORTED_FONT_EXTS.has(ext)) continue;

      const styles = (rawStyles || 'Regular').split(',').map((s) => s.trim()).filter(Boolean);
      const primaryStyle = styles[0] || 'Regular';
      for (const fam of rawFamilies.split(',')) {
        const cleanFam = fam.trim();
        if (!cleanFam) continue;
        addFontCandidate(familyMap, cleanFam, primaryStyle, filePath.trim());
      }
    }
  } catch {
    // fc-list not available (e.g. non-fontconfig container); custom dirs still work
  }
}

function pickBestFaceFile(record, wantedStyle) {
  if (!record || record.faces.size === 0) return null;
  const exact = record.faces.get(normalizeKey(wantedStyle));
  if (exact) return exact.filePath;

  const target = parseFontStyle(wantedStyle || 'Regular');
  let best = null;
  let bestScore = Infinity;
  for (const face of record.faces.values()) {
    const italicPenalty = face.italic === target.italic ? 0 : 1000;
    const weightPenalty = Math.abs((face.weight || 400) - (target.weight || 400));
    const score = italicPenalty + weightPenalty;
    if (score < bestScore) {
      bestScore = score;
      best = face.filePath;
    }
  }
  return best;
}

let initializedCacheRoot = null;
let systemFontSummary = { localFamiliesCount: 0, initialized: false };
let activeCatalog = [];
let activeFamilyMap = new Map();
let activeFontsCacheDir = null;

export function getHostFontCatalogSnapshot() {
  return activeCatalog;
}

export async function readHostFontBytes(family, style = 'Regular') {
  const normalized = normalizeFontFamily(family);
  const rec =
    activeFamilyMap.get(normalizeKey(family)) ||
    activeFamilyMap.get(normalizeKey(normalized));
  const filePath = pickBestFaceFile(rec, style);
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (SUPPORTED_FONT_EXTS.has(ext)) {
      try {
        return await fsp.readFile(filePath);
      } catch {
        // Fall through to downloaded cache
      }
    }
  }
  if (activeFontsCacheDir) {
    const stem = `${sanitizeNodeId(family)}__${sanitizeNodeId(style || 'Regular')}`;
    const binPath = path.join(activeFontsCacheDir, `${stem}.font`);
    try {
      return await fsp.readFile(binPath);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Initialize Linux system font discovery (`fc-list` + custom org font directories),
 * persistent web-font disk cache, all open web-font providers, and fast negative caching
 * so missing proprietary org fonts never block rendering.
 */
export async function initializeFigLensFonts(cacheRoot = getCacheRoot()) {
  if (initializedCacheRoot === cacheRoot && systemFontSummary.initialized) {
    return systemFontSummary;
  }

  const fontsCacheDir = path.join(cacheRoot, 'fonts');
  const missingCachePath = path.join(fontsCacheDir, '_missing_families.json');
  await fsp.mkdir(fontsCacheDir, { recursive: true });
  activeFontsCacheDir = fontsCacheDir;

  // 1. Scan system & org font directories
  const familyMap = new Map();
  await scanSystemFontsWithFontconfig(familyMap);

  const customDirs = [
    ...(process.env.FIG_LENS_FONTS_DIR ? process.env.FIG_LENS_FONTS_DIR.split(/[:;]/).filter(Boolean) : []),
    path.join(os.homedir(), '.config', 'fig-lens', 'fonts'),
    path.join(os.homedir(), '.local', 'share', 'fonts'),
  ];
  for (const dir of customDirs) {
    scanCustomFontDir(dir, familyMap);
  }

  const catalog = [...familyMap.values()].map((rec) => ({
    family: rec.family,
    faces: [...rec.faces.values()].map((f) => ({
      style: f.style,
      weight: f.weight,
      italic: f.italic,
    })),
  }));
  activeFamilyMap = familyMap;
  activeCatalog = catalog;

  fontManager.setHostFontCatalog(catalog);
  fontManager.setHostFontLoader(async (family, style = 'Regular') => {
    const normalized = normalizeFontFamily(family);
    const rec = familyMap.get(normalizeKey(family)) || familyMap.get(normalizeKey(normalized));
    const filePath = pickBestFaceFile(rec, style);
    if (!filePath) return null;

    const ext = path.extname(filePath).toLowerCase();
    if (!SUPPORTED_FONT_EXTS.has(ext)) {
      throw new UnsupportedFontFormatError(family, style);
    }
    try {
      const buf = await fsp.readFile(filePath);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } catch {
      return null;
    }
  });

  // 2. Persistent disk cache for downloaded web fonts
  fontManager.setDownloadedFontCache({
    async read(family, style, characters = '') {
      const stem = `${sanitizeNodeId(family)}__${sanitizeNodeId(style || 'Regular')}`;
      const binPath = path.join(fontsCacheDir, `${stem}.font`);
      const metaPath = path.join(fontsCacheDir, `${stem}.json`);
      try {
        const [data, metaRaw] = await Promise.all([
          fsp.readFile(binPath),
          fsp.readFile(metaPath, 'utf8').catch(() => '{}'),
        ]);
        if (characters) {
          const meta = JSON.parse(metaRaw || '{}');
          const covered = new Set(Array.from(meta.characters || ''));
          for (const ch of characters) {
            if (!covered.has(ch)) return null;
          }
        }
        return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      } catch {
        return null;
      }
    },
    async write(family, style, data, characters = '') {
      const stem = `${sanitizeNodeId(family)}__${sanitizeNodeId(style || 'Regular')}`;
      const binPath = path.join(fontsCacheDir, `${stem}.font`);
      const metaPath = path.join(fontsCacheDir, `${stem}.json`);
      try {
        await fsp.mkdir(fontsCacheDir, { recursive: true });
        await fsp.writeFile(binPath, Buffer.from(data));
        await fsp.writeFile(metaPath, JSON.stringify({ family, style, characters }));
      } catch {
        // Ignore non-fatal cache write error
      }
    },
  });

  // 3. Enable all open web font providers + fast timeout & persistent negative cache for proprietary org fonts
  fontManager.setOnlineFontProviders({
    google: true,
    fontsource: true,
    bunny: true,
    fontshare: true,
  });

  let missingMap = {};
  try {
    missingMap = JSON.parse(await fsp.readFile(missingCachePath, 'utf8')) || {};
  } catch {
    missingMap = {};
  }

  const persistMissing = async () => {
    try {
      await fsp.writeFile(missingCachePath, JSON.stringify(missingMap));
    } catch {
      // Ignore
    }
  };

  if (fontManager.webFonts && typeof fontManager.webFonts.fetchFont === 'function' && !fontManager.webFonts._figLensWrapped) {
    const origFetchFont = fontManager.webFonts.fetchFont.bind(fontManager.webFonts);
    fontManager.webFonts._figLensWrapped = true;
    fontManager.webFonts.fetchFont = async (families, style, characters, signal) => {
      const primary = families?.[0] || '';
      const missKey = normalizeKey(primary);
      const cachedMissAt = missingMap[missKey];
      if (cachedMissAt && Date.now() - cachedMissAt < NEGATIVE_CACHE_TTL_MS) {
        return null;
      }

      const timeoutCtrl = new AbortController();
      const timer = setTimeout(() => timeoutCtrl.abort(), WEB_FETCH_TIMEOUT_MS);
      const combinedSignal =
        signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutCtrl.signal])
          : timeoutCtrl.signal;

      try {
        const res = await origFetchFont(families, style, characters, combinedSignal);
        if (!res || !res.buffers || res.buffers.length === 0) {
          if (missKey) {
            missingMap[missKey] = Date.now();
            void persistMissing();
          }
          return null;
        }
        if (missKey && missingMap[missKey]) {
          delete missingMap[missKey];
          void persistMissing();
        }
        return res;
      } catch {
        if (missKey) {
          missingMap[missKey] = Date.now();
          void persistMissing();
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    };
  }

  initializedCacheRoot = cacheRoot;
  systemFontSummary = {
    initialized: true,
    localFamiliesCount: catalog.length,
    customDirs,
  };
  return systemFontSummary;
}

/**
 * Ensure no TEXT node on an isolated renderGraph silently disappears when a proprietary org font
 * is unavailable AND the node has no baked `derivedTextGlyphs`.
 * Nodes WITH `derivedTextGlyphs` are left untouched so CanvasKit renders Figma's exact glyph outlines.
 */
export function applyMissingFontRenderFallbacks(renderGraph, rootGraphId) {
  const root = renderGraph.getNode(rootGraphId);
  if (!root) return { derivedCount: 0, fallbackCount: 0 };

  let derivedCount = 0;
  let fallbackCount = 0;
  const stack = [rootGraphId];
  const seen = new Set();

  while (stack.length > 0) {
    const gid = stack.pop();
    if (!gid || seen.has(gid)) continue;
    seen.add(gid);
    const node = renderGraph.getNode(gid);
    if (!node) continue;

    if (node.type === 'TEXT') {
      const fam = node.fontFamily || 'Inter';
      const hasLoaded = fontManager.isLoaded(fam) || fontManager.isLoaded(normalizeFontFamily(fam));
      if (!hasLoaded) {
        if ((node.derivedTextGlyphs?.length ?? 0) > 0) {
          derivedCount += 1;
        } else {
          node.fontFamily = 'Inter';
          if (Array.isArray(node.styleRuns)) {
            for (const run of node.styleRuns) {
              if (run?.style?.fontFamily && !fontManager.isLoaded(run.style.fontFamily)) {
                run.style.fontFamily = 'Inter';
              }
            }
          }
          fallbackCount += 1;
        }
      }
    }

    for (const cid of node.childIds || []) {
      stack.push(cid);
    }
  }

  return { derivedCount, fallbackCount };
}
