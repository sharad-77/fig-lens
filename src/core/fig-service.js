import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { loadFigDataDecompressor } from '@open-pencil/kiwi/fig/container';
import { parseFigBuffer, materializeDocument } from '@open-pencil/fig';
import { decodeWhole } from '@open-pencil/kiwi/schema-runtime';
import { sceneNodeToJSX } from '@open-pencil/design-jsx';
import { headlessRenderNodes } from '@open-pencil/core/io/formats/raster';

import {
  INDEX_SCHEMA_VERSION,
  computeDocKey,
  getCacheRoot,
  getDocCachePaths,
  ensureDocCacheDirs,
  writeJsonAtomic,
  readJsonIfExists,
  loadCacheMetadataIfValid,
  writeExtractedImagesToCache,
  getRenderCachePath,
  getScreenDetailCachePath,
  listRecentDocuments,
  recordRecentDocument,
} from './cache.js';

import { RustCoreBridge } from './rust-bridge.js';

import {
  inspectSceneNode,
  collectSubtreeTokens,
  buildNodeMetadataXml,
  sourceIdOf,
} from './inspector.js';

export const HEADER_FIELDS = [
  'guid',
  'parentIndex',
  'type',
  'phase',
  'name',
  'internalOnly',
  'key',
  'version',
  'styleType',
  'overrideKey',
  'size',
  'transform',
  'visible',
  'textData',
];

const MAX_MATERIALIZED_LRU = 2;
const MAX_CLOSURE_NODES = 65000;

function guidKey(guid) {
  if (!guid || typeof guid !== 'object') return '';
  if (typeof guid.sessionID !== 'number' || typeof guid.localID !== 'number') return '';
  return `${guid.sessionID}:${guid.localID}`;
}

function comparePosition(aPos = '', bPos = '') {
  if (aPos < bPos) return -1;
  if (aPos > bPos) return 1;
  return 0;
}

function makeMatrixIdentity(t) {
  if (!t) return true;
  return (
    Math.abs((t.m00 ?? 1) - 1) < 1e-6 &&
    Math.abs(t.m01 ?? 0) < 1e-6 &&
    Math.abs(t.m10 ?? 0) < 1e-6 &&
    Math.abs((t.m11 ?? 1) - 1) < 1e-6
  );
}

/**
 * Core FigLens document indexer, closure materializer, renderer, and inspector service.
 * Uses the static Rust core (`figlens-core`) for .fig archive extraction, binary mmap caching,
 * fast search, and sub-archive dependency extraction, paired with CanvasKit WASM + @open-pencil/design-jsx.
 * Falls back cleanly to pure-JS parsing when FIG_LENS_NO_RUST=1 or binary is absent.
 */
export class FigDocumentService {
  constructor(options = {}) {
    this.cacheRoot = options.cacheRoot || getCacheRoot();
    this.assetBaseUrl = options.assetBaseUrl || null;
    this.rust = options.disableRust ? null : new RustCoreBridge();
    this.useRust = Boolean(this.rust && this.rust.isAvailable());

    this.filePath = null;
    this.docKey = null;
    this.cachePaths = null;
    this.meta = null;
    this.summary = null;
    this.nodesById = Object.create(null);
    this.childrenById = Object.create(null);
    this.imagesManifest = Object.create(null);
    this.screenIdSet = new Set();
    this.screenMetaById = new Map();

    // Legacy JS archive fallback (only used when useRust === false)
    this.archive = null;
    this.archiveLoadPromise = null;

    // LRU of materialized pristine AssemblyState (never mutated by Yoga layout pass!)
    this.materializedLru = new Map();
    this.renderInFlight = new Map();

    // Active viewer/MCP selection state
    this.activePageId = null;
    this.selectedScreenId = null;
    this.selectedNodeIds = [];
    this.selectedNodesBrief = [];
    this.decompressorReady = false;
    this.openInFlight = null;
  }

  shutdown() {
    this.rust?.stop();
  }

  setAssetBaseUrl(baseUrl) {
    this.assetBaseUrl = baseUrl ? baseUrl.replace(/\/$/, '') : null;
  }

  buildAssetUrl(hash) {
    if (!hash || !this.docKey || !this.assetBaseUrl) return null;
    return `${this.assetBaseUrl}/assets/${encodeURIComponent(this.docKey)}/${encodeURIComponent(hash)}`;
  }

  buildRenderUrl(screenId, scale = 1) {
    if (!this.docKey || !this.assetBaseUrl || !this.cachePaths) return null;
    const renderPath = getRenderCachePath(this.cachePaths, screenId, scale);
    if (!fs.existsSync(renderPath)) return null;
    const fileName = path.basename(renderPath);
    return `${this.assetBaseUrl}/renders/${encodeURIComponent(this.docKey)}/${encodeURIComponent(fileName)}`;
  }

  async ensureDecompressor() {
    if (!this.decompressorReady) {
      await loadFigDataDecompressor();
      this.decompressorReady = true;
    }
  }

  async getEngineMemory() {
    const mem = process.memoryUsage();
    let rustRssMB = 0;
    if (this.useRust && this.rust?.child) {
      try {
        const rm = await this.rust.call('get_memory');
        rustRssMB = rm.rssMB || 0;
      } catch {
        // Ignore transient
      }
    }
    const workerRssMB = Math.round(mem.rss / 1048576);
    return {
      rssMB: workerRssMB + rustRssMB,
      workerRssMB,
      rustRssMB,
      heapUsedMB: Math.round(mem.heapUsed / 1048576),
      heapTotalMB: Math.round(mem.heapTotal / 1048576),
      engine: this.useRust ? 'rust-hybrid' : 'js',
    };
  }

  /**
   * Open and index a .fig file (using Rust mmap binary cache when available).
   */
  async openFile(filePath, onProgress = () => {}, options = {}) {
    const resolvedPath = path.resolve(filePath);
    if (this.openInFlight) {
      if (this.openInFlight.filePath === resolvedPath) {
        return this.openInFlight.promise;
      }
      await this.openInFlight.promise.catch(() => {});
    }

    const promise = this.openFileInternal(resolvedPath, onProgress, options).finally(() => {
      if (this.openInFlight?.promise === promise) {
        this.openInFlight = null;
      }
    });
    this.openInFlight = { filePath: resolvedPath, promise };
    return promise;
  }

  async openFileInternal(resolvedPath, onProgress = () => {}, options = {}) {
    const stat = await fsp.stat(resolvedPath);

    if (
      options.keepSelectionIfSame &&
      this.filePath === resolvedPath &&
      this.meta &&
      this.meta.fileSize === stat.size &&
      Math.trunc(this.meta.mtimeMs) === Math.trunc(stat.mtimeMs)
    ) {
      return { ...this.getStatus(), fromCache: true, unchanged: true };
    }

    this.resetDocumentState();
    this.filePath = resolvedPath;

    if (this.useRust) {
      try {
        onProgress({ stage: 'checking-cache', percent: 15, message: `Indexing ${path.basename(resolvedPath)} in Rust core...` });
        const docKey = computeDocKey(resolvedPath, stat);
        const paths = getDocCachePaths(docKey, this.cacheRoot);
        const res = await this.rust.call('open', {
          filePath: resolvedPath,
          cacheRoot: this.cacheRoot,
          docKey,
          fileSize: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
        });

        this.docKey = res.docKey || docKey;
        this.cachePaths = paths;
        this.meta = {
          ...(res.meta || {}),
          engine: 'rust-core',
          openElapsedMs: res.elapsedMs,
        };
        this.summary = res.summary;
        this.imagesManifest = res.imagesManifest || Object.create(null);

        this.rebuildScreenLookup();
        await this.initializeDefaultSelectionAsync();
        await this.updateRecentList();
        onProgress({
          stage: 'ready',
          percent: 100,
          message: res.fromCache ? `Loaded mmap index (${res.elapsedMs} ms)` : `Indexed in Rust (${res.elapsedMs} ms)`,
        });
        return { ...this.getStatus(), fromCache: Boolean(res.fromCache) };
      } catch (rustErr) {
        console.error('[fig-lens] Rust open failed, falling back to JS parser:', rustErr);
        this.useRust = false;
      }
    }

    // Legacy JS fallback path
    onProgress({ stage: 'checking-cache', percent: 5, message: 'Checking disk cache...' });
    const cached = await loadCacheMetadataIfValid(resolvedPath, stat, this.cacheRoot);

    if (cached) {
      onProgress({ stage: 'loading-cache', percent: 30, message: 'Loading index from disk cache...' });
      this.docKey = cached.docKey;
      this.cachePaths = cached.paths;
      this.meta = cached.meta;

      const [summary, nodesBundle, imagesManifest] = await Promise.all([
        readJsonIfExists(cached.paths.summaryPath),
        readJsonIfExists(cached.paths.nodesPath),
        readJsonIfExists(cached.paths.imagesManifestPath),
      ]);

      if (summary && nodesBundle) {
        this.summary = summary;
        this.nodesById = nodesBundle.nodes || Object.create(null);
        this.childrenById = nodesBundle.children || Object.create(null);
        this.imagesManifest = imagesManifest || Object.create(null);
        this.rebuildScreenLookup();
        await this.initializeDefaultSelectionAsync();
        await this.updateRecentList();
        onProgress({ stage: 'ready', percent: 100, message: 'Loaded from disk cache' });
        return { ...this.getStatus(), fromCache: true };
      }
    }

    await this.ensureDecompressor();
    onProgress({ stage: 'reading-file', percent: 15, message: `Reading ${path.basename(resolvedPath)}...` });
    const parsed = await this.parseArchiveHeaders(resolvedPath);

    this.docKey = computeDocKey(resolvedPath, stat);
    this.cachePaths = getDocCachePaths(this.docKey, this.cacheRoot);
    await ensureDocCacheDirs(this.cachePaths);

    if (parsed.thumbnailPNG && parsed.thumbnailPNG.byteLength > 0) {
      await fsp.writeFile(this.cachePaths.thumbnailPath, parsed.thumbnailPNG);
    }

    onProgress({ stage: 'extracting-images', percent: 50, message: `Caching ${parsed.images.length} image assets...` });
    this.imagesManifest = await writeExtractedImagesToCache(this.cachePaths, parsed.images);

    onProgress({ stage: 'building-index', percent: 70, message: `Indexing ${parsed.nodeChanges.length.toLocaleString()} nodes...` });
    this.installArchiveRecords(parsed);
    const { summary, nodes, children, stats } = this.buildIndexFromRecords(parsed.nodeChanges);
    this.summary = summary;
    this.nodesById = nodes;
    this.childrenById = children;
    this.meta = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      docKey: this.docKey,
      filePath: resolvedPath,
      fileName: path.basename(resolvedPath),
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
      indexedAt: new Date().toISOString(),
      figKiwiVersion: parsed.figKiwiVersion ?? null,
      stats,
    };

    parsed.images = [];

    this.rebuildScreenLookup();
    await this.initializeDefaultSelectionAsync();

    onProgress({ stage: 'saving-cache', percent: 90, message: 'Writing index cache to disk...' });
    await Promise.all([
      writeJsonAtomic(this.cachePaths.summaryPath, this.summary),
      writeJsonAtomic(this.cachePaths.nodesPath, { nodes: this.nodesById, children: this.childrenById }),
      writeJsonAtomic(this.cachePaths.metaPath, this.meta),
    ]);
    await this.updateRecentList();

    onProgress({ stage: 'ready', percent: 100, message: 'Indexed and ready' });
    return { ...this.getStatus(), fromCache: false };
  }

  resetDocumentState() {
    this.filePath = null;
    this.docKey = null;
    this.cachePaths = null;
    this.meta = null;
    this.summary = null;
    this.nodesById = Object.create(null);
    this.childrenById = Object.create(null);
    this.imagesManifest = Object.create(null);
    this.screenIdSet.clear();
    this.screenMetaById.clear();
    this.archive = null;
    this.archiveLoadPromise = null;
    this.materializedLru.clear();
    this.renderInFlight.clear();
    this.activePageId = null;
    this.selectedScreenId = null;
    this.selectedNodeIds = [];
    this.selectedNodesBrief = [];
  }

  async parseArchiveHeaders(filePath) {
    const buf = await fsp.readFile(filePath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return parseFigBuffer(ab, undefined, { NodeChange: HEADER_FIELDS });
  }

  installArchiveRecords(parsed) {
    const byId = new Map();
    const children = new Map();
    const byKey = new Map();

    for (const nc of parsed.nodeChanges) {
      const id = guidKey(nc.guid);
      if (!id) continue;
      byId.set(id, nc);
      if (nc.key) byKey.set(String(nc.key), id);
      const pid = guidKey(nc.parentIndex?.guid);
      if (pid) {
        let arr = children.get(pid);
        if (!arr) {
          arr = [];
          children.set(pid, arr);
        }
        arr.push({ id, pos: nc.parentIndex?.position || '' });
      }
    }

    for (const [pid, arr] of children) {
      arr.sort((a, b) => comparePosition(a.pos, b.pos));
      children.set(pid, arr.map((item) => item.id));
    }

    this.archive = {
      byId,
      children,
      byKey,
      blobs: parsed.blobs || [],
    };
  }

  async ensureArchiveLoaded() {
    if (this.archive) return this.archive;
    if (!this.filePath) throw new Error('No .fig document is currently loaded.');
    if (!this.archiveLoadPromise) {
      this.archiveLoadPromise = (async () => {
        await this.ensureDecompressor();
        const parsed = await this.parseArchiveHeaders(this.filePath);
        parsed.images = [];
        this.installArchiveRecords(parsed);
        return this.archive;
      })().finally(() => {
        this.archiveLoadPromise = null;
      });
    }
    return this.archiveLoadPromise;
  }

  buildIndexFromRecords(nodeChanges) {
    const nodes = Object.create(null);
    const rawChildren = new Map();

    for (const nc of nodeChanges) {
      if (nc.phase === 'REMOVED') continue;
      const id = guidKey(nc.guid);
      if (!id) continue;
      const pid = guidKey(nc.parentIndex?.guid) || null;
      const t = nc.transform;
      const compact = {
        id,
        pid,
        type: nc.type || 'UNKNOWN',
        name: typeof nc.name === 'string' && nc.name.trim() ? nc.name.trim() : nc.type || id,
        vis: nc.visible !== false ? 1 : 0,
        int: nc.internalOnly ? 1 : 0,
        x: Math.round((t?.m02 ?? 0) * 100) / 100,
        y: Math.round((t?.m12 ?? 0) * 100) / 100,
        w: Math.round((nc.size?.x ?? 0) * 100) / 100,
        h: Math.round((nc.size?.y ?? 0) * 100) / 100,
      };
      if (!makeMatrixIdentity(t)) {
        compact.m = [t.m00 ?? 1, t.m01 ?? 0, t.m10 ?? 0, t.m11 ?? 1];
      }
      const txt = nc.textData?.characters;
      if (typeof txt === 'string' && txt.length > 0) {
        compact.txt = txt.slice(0, 140);
      }
      nodes[id] = compact;

      if (pid) {
        let arr = rawChildren.get(pid);
        if (!arr) {
          arr = [];
          rawChildren.set(pid, arr);
        }
        arr.push({ id, pos: nc.parentIndex?.position || '' });
      }
    }

    const children = Object.create(null);
    for (const [pid, arr] of rawChildren) {
      arr.sort((a, b) => comparePosition(a.pos, b.pos));
      children[pid] = arr.map((item) => item.id);
    }

    const descCount = new Map();
    const countSubtree = (rootId) => {
      if (descCount.has(rootId)) return descCount.get(rootId);
      const stack = [rootId];
      const order = [];
      const visited = new Set();
      while (stack.length > 0) {
        const cur = stack.pop();
        if (visited.has(cur)) continue;
        visited.add(cur);
        order.push(cur);
        const ch = children[cur];
        if (ch) {
          for (const cid of ch) stack.push(cid);
        }
      }
      for (let i = order.length - 1; i >= 0; i -= 1) {
        const id = order[i];
        let total = 1;
        const ch = children[id];
        if (ch) {
          for (const cid of ch) total += descCount.get(cid) || 1;
        }
        descCount.set(id, total);
      }
      return descCount.get(rootId) || 1;
    };

    const docChildren = children['0:0'] || [];
    const pages = [];
    let totalScreens = 0;

    for (const pageId of docChildren) {
      const pageNode = nodes[pageId];
      if (!pageNode || pageNode.type !== 'CANVAS') continue;
      const topIds = children[pageId] || [];
      const screens = [];
      const sections = [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      for (const tid of topIds) {
        const tnode = nodes[tid];
        if (!tnode || tnode.vis === 0) continue;
        const childCount = Math.max(0, countSubtree(tid) - 1);

        if (tnode.type === 'SECTION') {
          const sectionChildren = children[tid] || [];
          const sectionScreens = [];
          for (const sid of sectionChildren) {
            const snode = nodes[sid];
            if (!snode || snode.vis === 0) continue;
            const sx = Math.round((tnode.x + snode.x) * 100) / 100;
            const sy = Math.round((tnode.y + snode.y) * 100) / 100;
            minX = Math.min(minX, sx);
            minY = Math.min(minY, sy);
            maxX = Math.max(maxX, sx + snode.w);
            maxY = Math.max(maxY, sy + snode.h);
            const item = {
              id: sid,
              name: snode.name,
              type: snode.type,
              pageId,
              pageName: pageNode.name,
              sectionId: tid,
              sectionName: tnode.name,
              x: sx,
              y: sy,
              width: snode.w,
              height: snode.h,
              nodeCount: countSubtree(sid),
              directChildren: (children[sid] || []).length,
            };
            screens.push(item);
            sectionScreens.push(item.id);
          }
          minX = Math.min(minX, tnode.x);
          minY = Math.min(minY, tnode.y);
          maxX = Math.max(maxX, tnode.x + tnode.w);
          maxY = Math.max(maxY, tnode.y + tnode.h);
          sections.push({
            id: tid,
            name: tnode.name,
            x: tnode.x,
            y: tnode.y,
            width: tnode.w,
            height: tnode.h,
            screenIds: sectionScreens,
          });
          if (sectionScreens.length === 0) {
            screens.push({
              id: tid,
              name: tnode.name,
              type: tnode.type,
              pageId,
              pageName: pageNode.name,
              sectionId: null,
              sectionName: null,
              x: tnode.x,
              y: tnode.y,
              width: tnode.w,
              height: tnode.h,
              nodeCount: childCount + 1,
              directChildren: sectionChildren.length,
            });
          }
        } else {
          minX = Math.min(minX, tnode.x);
          minY = Math.min(minY, tnode.y);
          maxX = Math.max(maxX, tnode.x + tnode.w);
          maxY = Math.max(maxY, tnode.y + tnode.h);
          screens.push({
            id: tid,
            name: tnode.name,
            type: tnode.type,
            pageId,
            pageName: pageNode.name,
            sectionId: null,
            sectionName: null,
            x: tnode.x,
            y: tnode.y,
            width: tnode.w,
            height: tnode.h,
            nodeCount: countSubtree(tid),
            directChildren: (children[tid] || []).length,
          });
        }
      }

      const bounds =
        Number.isFinite(minX) && Number.isFinite(maxX)
          ? {
              minX,
              minY,
              maxX,
              maxY,
              width: Math.round((maxX - minX) * 100) / 100,
              height: Math.round((maxY - minY) * 100) / 100,
            }
          : null;

      totalScreens += screens.length;
      pages.push({
        id: pageId,
        name: pageNode.name,
        internalOnly: Boolean(pageNode.int),
        nodeCount: countSubtree(pageId),
        topLevelCount: topIds.length,
        screenCount: screens.length,
        bounds,
        sections,
        screens,
      });
    }

    const totalNodes = Object.keys(nodes).length;
    const stats = {
      totalNodes,
      totalPages: pages.length,
      visiblePages: pages.filter((p) => !p.internalOnly).length,
      totalScreens,
      totalImages: Object.keys(this.imagesManifest).length,
    };

    return { summary: { pages }, nodes, children, stats };
  }

  rebuildScreenLookup() {
    this.screenIdSet.clear();
    this.screenMetaById.clear();
    if (!this.summary?.pages) return;
    for (const page of this.summary.pages) {
      // Backfill bounds if loaded from an older v1 summary.json
      if (!page.bounds && page.screens?.length) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const s of page.screens) {
          minX = Math.min(minX, s.x || 0);
          minY = Math.min(minY, s.y || 0);
          maxX = Math.max(maxX, (s.x || 0) + (s.width || 0));
          maxY = Math.max(maxY, (s.y || 0) + (s.height || 0));
        }
        for (const sec of page.sections || []) {
          minX = Math.min(minX, sec.x || 0);
          minY = Math.min(minY, sec.y || 0);
          maxX = Math.max(maxX, (sec.x || 0) + (sec.width || 0));
          maxY = Math.max(maxY, (sec.y || 0) + (sec.height || 0));
        }
        if (Number.isFinite(minX)) {
          page.bounds = {
            minX,
            minY,
            maxX,
            maxY,
            width: Math.round((maxX - minX) * 100) / 100,
            height: Math.round((maxY - minY) * 100) / 100,
          };
        }
      }
      for (const screen of page.screens) {
        this.screenIdSet.add(screen.id);
        this.screenMetaById.set(screen.id, screen);
      }
    }
  }

  async initializeDefaultSelectionAsync() {
    const pages = this.summary?.pages || [];
    const defaultPage = pages.find((p) => !p.internalOnly && p.screens.length > 0) || pages.find((p) => !p.internalOnly) || pages[0];
    this.activePageId = defaultPage ? defaultPage.id : null;
    const defaultScreen = defaultPage?.screens?.find((s) => s.width >= 200 && s.height >= 200) || defaultPage?.screens?.[0] || null;
    if (defaultScreen) {
      await this.selectNodes({ nodeIds: [defaultScreen.id], screenId: defaultScreen.id, pageId: this.activePageId });
    } else {
      this.selectedScreenId = null;
      this.selectedNodeIds = [];
      this.selectedNodesBrief = [];
    }
  }

  async updateRecentList() {
    if (!this.filePath || !this.meta) return;
    await recordRecentDocument(
      {
        filePath: this.filePath,
        fileName: this.meta.fileName,
        docKey: this.docKey,
        fileSize: this.meta.fileSize,
        nodeCount: this.meta.stats?.totalNodes || 0,
        screenCount: this.meta.stats?.totalScreens || 0,
        pageCount: this.meta.stats?.visiblePages || 0,
      },
      this.cacheRoot
    );
  }

  async getRecentDocuments() {
    return listRecentDocuments(this.cacheRoot);
  }

  getStatus() {
    return {
      loaded: Boolean(this.filePath && this.summary),
      filePath: this.filePath,
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      engine: this.useRust ? 'rust-core' : 'js',
      stats: this.meta?.stats || null,
      indexedAt: this.meta?.indexedAt || null,
      activePageId: this.activePageId,
      selectedScreenId: this.selectedScreenId,
      selectedNodeIds: this.selectedNodeIds,
      pages: (this.summary?.pages || []).map((p) => ({
        id: p.id,
        name: p.name,
        internalOnly: p.internalOnly,
        nodeCount: p.nodeCount,
        screenCount: p.screenCount,
        bounds: p.bounds || null,
      })),
    };
  }

  listPages({ includeInternal = false } = {}) {
    if (!this.summary) return [];
    return this.summary.pages
      .filter((p) => includeInternal || !p.internalOnly)
      .map((p) => ({
        id: p.id,
        name: p.name,
        internalOnly: p.internalOnly,
        nodeCount: p.nodeCount,
        screenCount: p.screenCount,
        bounds: p.bounds || null,
        sections: p.sections,
      }));
  }

  /**
   * Returns complete spatial layout data for a single page (sections + all screens + cached render URLs)
   * to power the Figma-style Full Design Canvas view.
   */
  getPageCanvasData({ pageId = null } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const pages = this.summary.pages || [];
    const targetId = pageId || this.activePageId;
    const page = pages.find((p) => p.id === targetId) || pages.find((p) => !p.internalOnly) || pages[0];
    if (!page) throw new Error('No pages found in document.');

    this.activePageId = page.id;

    return {
      docKey: this.docKey,
      page: {
        id: page.id,
        name: page.name,
        internalOnly: page.internalOnly,
        nodeCount: page.nodeCount,
        screenCount: page.screenCount,
        bounds: page.bounds || null,
      },
      sections: page.sections || [],
      screens: (page.screens || []).map((s) => ({
        ...s,
        renderUrl: this.buildRenderUrl(s.id, 1),
      })),
    };
  }

  listScreens({ pageId = null, query = '', offset = 0, limit = 200 } = {}) {
    if (!this.summary) return { total: 0, screens: [] };
    const pages = pageId
      ? this.summary.pages.filter((p) => p.id === pageId)
      : this.summary.pages.filter((p) => !p.internalOnly);

    const q = String(query || '').trim().toLowerCase();
    const collected = [];
    for (const p of pages) {
      for (const s of p.screens) {
        if (q) {
          const hay = `${s.name} ${s.sectionName || ''} ${s.id}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        collected.push(s);
      }
    }

    const start = Math.max(0, Number(offset) || 0);
    const maxCount = Math.min(2000, Math.max(1, Number(limit) || 200));
    return {
      total: collected.length,
      screens: collected.slice(start, start + maxCount).map((s) => ({
        ...s,
        renderUrl: this.buildRenderUrl(s.id, 1),
      })),
    };
  }

  findPageForNode(nodeId) {
    const smeta = this.screenMetaById.get(nodeId);
    if (smeta) return smeta.pageId;
    let cur = nodeId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = this.nodesById[cur];
      if (!node) break;
      if (node.type === 'CANVAS') return node.id;
      cur = node.pid;
    }
    return null;
  }

  findEnclosingScreen(nodeId) {
    if (this.screenIdSet.has(nodeId)) return nodeId;
    let cur = nodeId;
    const seen = new Set();
    let topCandidate = null;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (this.screenIdSet.has(cur)) return cur;
      const node = this.nodesById[cur];
      if (!node) break;
      if (node.type !== 'CANVAS' && node.type !== 'DOCUMENT') {
        topCandidate = cur;
      }
      cur = node.pid;
    }
    return topCandidate || nodeId;
  }

  async resolveLocationForNode(nodeId) {
    if (this.screenMetaById.has(nodeId)) {
      const m = this.screenMetaById.get(nodeId);
      return { screenId: m.id, pageId: m.pageId };
    }
    if (this.useRust) {
      const info = await this.rust.call('get_breadcrumbs', { nodeId });
      return { screenId: info.screenId || nodeId, pageId: info.pageId || this.activePageId };
    }
    const screenId = this.findEnclosingScreen(nodeId);
    const pageId = this.findPageForNode(screenId);
    return { screenId, pageId };
  }

  async getNodeBreadcrumbsAsync(nodeId) {
    if (this.useRust) {
      const info = await this.rust.call('get_breadcrumbs', { nodeId });
      return info.breadcrumbs || [];
    }
    return this.getNodeBreadcrumbs(nodeId);
  }

  getNodeBreadcrumbs(nodeId) {
    const chain = [];
    let cur = nodeId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const n = this.nodesById[cur];
      if (!n || n.type === 'DOCUMENT') break;
      chain.push({ id: n.id, name: n.name, type: n.type });
      cur = n.pid;
    }
    return chain.reverse();
  }

  async getPageTree({ rootId = null, pageId = null, depth = 2, maxChildren = 120 } = {}) {
    if (!this.summary) return null;
    if (this.useRust) {
      return this.rust.call('get_page_tree', { rootId, pageId: pageId || this.activePageId, depth, maxChildren });
    }
    const startId = rootId || pageId || this.activePageId || this.summary.pages[0]?.id;
    const maxDepth = Math.min(8, Math.max(0, Number(depth) || 2));

    const buildNode = (id, level) => {
      const node = this.nodesById[id];
      if (!node) return null;
      const childIds = this.childrenById[id] || [];
      const out = {
        id: node.id,
        name: node.name,
        type: node.type,
        visible: node.vis !== 0,
        width: node.w,
        height: node.h,
        x: node.x,
        y: node.y,
        childCount: childIds.length,
        isScreen: this.screenIdSet.has(node.id),
      };
      if (node.txt) out.text = node.txt;
      if (level < maxDepth && childIds.length > 0) {
        out.children = childIds
          .slice(0, maxChildren)
          .map((cid) => buildNode(cid, level + 1))
          .filter(Boolean);
        if (childIds.length > maxChildren) {
          out.truncatedChildren = childIds.length - maxChildren;
        }
      }
      return out;
    };

    return buildNode(startId, 0);
  }

  async findNodes({ query = '', type = null, pageId = null, rootId = null, includeHidden = false, limit = 50 } = {}) {
    if (!this.summary) return [];
    if (this.useRust) {
      return this.rust.call('find_nodes', { query, type, pageId, rootId, includeHidden, limit });
    }

    const q = String(query || '').trim().toLowerCase();
    const typeFilter = type ? String(type).toUpperCase() : null;
    const maxResults = Math.min(200, Math.max(1, Number(limit) || 50));
    const results = [];

    const visitId = (id) => {
      if (results.length >= maxResults) return;
      const node = this.nodesById[id];
      if (!node) return;
      if (!includeHidden && node.vis === 0) return;

      const matchesType = !typeFilter || node.type === typeFilter;
      const matchesQuery =
        !q ||
        node.id.toLowerCase() === q ||
        node.name.toLowerCase().includes(q) ||
        (node.txt && node.txt.toLowerCase().includes(q));

      if (matchesType && matchesQuery && node.type !== 'DOCUMENT' && node.type !== 'CANVAS') {
        const screenId = this.findEnclosingScreen(node.id);
        const screenMeta = this.screenMetaById.get(screenId);
        results.push({
          id: node.id,
          name: node.name,
          type: node.type,
          width: node.w,
          height: node.h,
          text: node.txt || undefined,
          screenId,
          screenName: screenMeta?.name || this.nodesById[screenId]?.name || null,
          pageId: screenMeta?.pageId || this.findPageForNode(node.id),
          pageName: screenMeta?.pageName || null,
        });
      }
    };

    if (rootId && this.nodesById[rootId]) {
      const stack = [rootId];
      while (stack.length > 0 && results.length < maxResults) {
        const id = stack.pop();
        visitId(id);
        const ch = this.childrenById[id];
        if (ch) {
          for (let i = ch.length - 1; i >= 0; i -= 1) stack.push(ch[i]);
        }
      }
      return results;
    }

    const pagesToScan = pageId
      ? [pageId]
      : this.summary.pages.filter((p) => !p.internalOnly).map((p) => p.id);

    for (const pid of pagesToScan) {
      const stack = [pid];
      while (stack.length > 0 && results.length < maxResults) {
        const id = stack.pop();
        visitId(id);
        const ch = this.childrenById[id];
        if (ch) {
          for (let i = ch.length - 1; i >= 0; i -= 1) stack.push(ch[i]);
        }
      }
      if (results.length >= maxResults) break;
    }

    return results;
  }

  async readReferencedImagesMap(nodeChanges) {
    const referencedHashes = new Set();
    const scanImageHashes = (val) => {
      if (!val || typeof val !== 'object') return;
      if (Array.isArray(val)) {
        for (const item of val) scanImageHashes(item);
        return;
      }
      if (val instanceof Uint8Array) return;
      if (val.hash && (val.hash instanceof Uint8Array || Array.isArray(val.hash))) {
        const hex = Buffer.from(val.hash).toString('hex');
        if (hex) referencedHashes.add(hex);
        return;
      }
      for (const k of Object.keys(val)) {
        if (k === 'derivedSymbolData') continue;
        scanImageHashes(val[k]);
      }
    };

    for (const nc of nodeChanges) {
      scanImageHashes(nc);
    }

    const imagesMap = new Map();
    if (this.cachePaths) {
      await Promise.all(
        [...referencedHashes].map(async (hash) => {
          const safeHash = hash.replace(/[^a-zA-Z0-9_-]/g, '');
          if (!safeHash) return;
          const imgPath = path.join(this.cachePaths.imagesDir, safeHash);
          try {
            const bytes = await fsp.readFile(imgPath);
            imagesMap.set(hash, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          } catch {
            // Optional external image
          }
        })
      );
    }
    return imagesMap;
  }

  /**
   * Collect minimal Kiwi NodeChange dependency closure and materialize a fresh SceneGraph.
   * Returned object holds no closure references to raw blobs once consumed.
   */
  async materializeFreshCopy(targetNodeId) {
    let subset;
    let blobs;

    if (this.useRust) {
      await this.ensureDecompressor();
      const res = await this.rust.call('extract_subset', {
        targetNodeId,
        maxClosureNodes: MAX_CLOSURE_NODES,
      });
      const buf = Buffer.from(res.figKiwiBase64, 'base64');
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const parsed = parseFigBuffer(ab);
      subset = parsed.nodeChanges;
      blobs = parsed.blobs || [];
    } else {
      const archive = await this.ensureArchiveLoaded();
      const { byId, children, byKey } = archive;
      blobs = archive.blobs;
      if (!byId.has(targetNodeId)) {
        throw new Error(`Node "${targetNodeId}" not found in archive.`);
      }

      const needed = new Set(['0:0']);
      const addAncestorsOnly = (id) => {
        let cur = guidKey(byId.get(id)?.parentIndex?.guid);
        while (cur && byId.has(cur) && !needed.has(cur)) {
          needed.add(cur);
          cur = guidKey(byId.get(cur)?.parentIndex?.guid);
        }
      };

      for (const [id, nc] of byId) {
        if (nc.type === 'VARIABLE' || nc.type === 'VARIABLE_SET' || nc.styleType) {
          needed.add(id);
          addAncestorsOnly(id);
        }
      }

      const collectRefs = (val, out) => {
        if (!val || typeof val !== 'object') return;
        if (Array.isArray(val)) {
          for (const item of val) collectRefs(item, out);
          return;
        }
        if (typeof val.sessionID === 'number' && typeof val.localID === 'number') {
          out.push(`${val.sessionID}:${val.localID}`);
          return;
        }
        if (typeof val.key === 'string' && byKey.has(val.key)) {
          out.push(byKey.get(val.key));
        }
        for (const k of Object.keys(val)) {
          if (k === 'parentIndex' || k === 'guid') continue;
          collectRefs(val[k], out);
        }
      };

      needed.add(targetNodeId);
      addAncestorsOnly(targetNodeId);
      const queue = [targetNodeId];
      const expanded = new Set();

      while (queue.length > 0) {
        const id = queue.pop();
        if (expanded.has(id)) continue;
        expanded.add(id);
        if (needed.size > MAX_CLOSURE_NODES) {
          throw new Error(
            `Selection "${targetNodeId}" exceeds safe isolated closure limit (${MAX_CLOSURE_NODES} nodes). Select a smaller screen or section.`
          );
        }
        const hdr = byId.get(id);
        if (!hdr) continue;
        const full = decodeWhole(hdr);

        const ch = children.get(id);
        if (ch) {
          for (const cid of ch) {
            needed.add(cid);
            queue.push(cid);
          }
        }

        const refs = [];
        collectRefs(full, refs);
        for (const refId of refs) {
          if (byId.has(refId)) {
            needed.add(refId);
            addAncestorsOnly(refId);
            if (!expanded.has(refId)) queue.push(refId);
          }
        }
      }

      subset = [];
      for (const id of needed) {
        const hdr = byId.get(id);
        if (!hdr) continue;
        subset.push(decodeWhole(hdr));
      }
    }

    const imagesMap = await this.readReferencedImagesMap(subset);
    const matOpts = {
      images: imagesMap,
      onUnresolvedBinding: () => {},
      onUnsupportedResource: () => {},
      onUnsupportedVariableExpression: () => {},
    };
    const state = materializeDocument(subset, blobs, matOpts);

    return {
      targetNodeId,
      state,
      subsetCount: subset.length,
      builtAt: Date.now(),
    };
  }

  /**
   * Cached pristine materialized SceneGraph (unmutated by Yoga rendering).
   */
  async materializeTarget(targetNodeId) {
    if (this.materializedLru.has(targetNodeId)) {
      const cached = this.materializedLru.get(targetNodeId);
      this.materializedLru.delete(targetNodeId);
      this.materializedLru.set(targetNodeId, cached);
      return cached;
    }

    const entry = await this.materializeFreshCopy(targetNodeId);

    if (this.materializedLru.size >= MAX_MATERIALIZED_LRU) {
      const oldestKey = this.materializedLru.keys().next().value;
      this.materializedLru.delete(oldestKey);
    }
    this.materializedLru.set(targetNodeId, entry);
    return entry;
  }

  /**
   * Ensure the enclosing screen for nodeId is materialized, falling back to nodeId itself.
   */
  async ensureContextForNode(nodeId) {
    const loc = await this.resolveLocationForNode(nodeId);
    const screenId = loc.screenId || nodeId;
    const entry = await this.materializeTarget(screenId);
    let graphNodeId = entry.state.sources.get(nodeId);
    if (!graphNodeId && screenId !== nodeId) {
      const directEntry = await this.materializeTarget(nodeId);
      graphNodeId = directEntry.state.sources.get(nodeId) || nodeId;
      return {
        entry: directEntry,
        screenId: nodeId,
        graphNodeId,
        rootGraphId: directEntry.state.sources.get(nodeId) || nodeId,
      };
    }
    return {
      entry,
      screenId,
      graphNodeId: graphNodeId || nodeId,
      rootGraphId: entry.state.sources.get(screenId) || screenId,
    };
  }

  /**
   * Build calibrated interactive hit-box list from pristine Figma bounds BEFORE Yoga mutation,
   * clipping descendants properly to enclosing `clipsContent` containers and root screen edges.
   */
  buildScreenHitBoxes(graph, rootGraphId) {
    const rootNode = graph.getNode(rootGraphId);
    if (!rootNode) return [];
    const rootAbs = graph.getAbsoluteBounds(rootGraphId);
    const rootW = Math.max(0, Math.round(rootNode.width * 100) / 100);
    const rootH = Math.max(0, Math.round(rootNode.height * 100) / 100);
    const rootClip = rootW > 0 && rootH > 0 ? { x0: 0, y0: 0, x1: rootW, y1: rootH } : null;
    const boxes = [];

    const walk = (graphId, depth = 0, clip = rootClip) => {
      const n = graph.getNode(graphId);
      if (!n || n.visible === false || depth > 30) return;

      const abs = graph.getAbsoluteBounds(graphId);
      let rx = abs.x - rootAbs.x;
      let ry = abs.y - rootAbs.y;
      let rw = abs.width;
      let rh = abs.height;

      // Prevent 0-size rotated hairlines from producing huge axis-aligned bounds
      if ((n.width === 0 || n.height === 0) && n.rotation) {
        rw = Math.max(2, rw);
        rh = Math.max(2, rh);
      }

      if (clip) {
        const cx0 = Math.max(rx, clip.x0);
        const cy0 = Math.max(ry, clip.y0);
        const cx1 = Math.min(rx + rw, clip.x1);
        const cy1 = Math.min(ry + rh, clip.y1);
        if (cx1 <= cx0 || cy1 <= cy0) return;
        // Clip box visually onto ancestor bounds unless root itself
        if (depth > 0) {
          rx = cx0;
          ry = cy0;
          rw = cx1 - cx0;
          rh = cy1 - cy0;
        }
      }

      const w = Math.round(rw * 100) / 100;
      const h = Math.round(rh * 100) / 100;
      if (w > 0 && h > 0) {
        boxes.push({
          id: sourceIdOf(graph, graphId),
          gid: graphId,
          pid: n.parentId ? sourceIdOf(graph, n.parentId) : null,
          name: n.name,
          type: n.type,
          depth,
          x: Math.round(rx * 100) / 100,
          y: Math.round(ry * 100) / 100,
          w,
          h,
          txt: n.type === 'TEXT' ? (n.text || '').slice(0, 100) : undefined,
        });
      }

      let nextClip = clip;
      if (n.clipsContent && w > 0 && h > 0) {
        const nodeClip = { x0: rx, y0: ry, x1: rx + rw, y1: ry + rh };
        nextClip = clip
          ? {
              x0: Math.max(clip.x0, nodeClip.x0),
              y0: Math.max(clip.y0, nodeClip.y0),
              x1: Math.min(clip.x1, nodeClip.x1),
              y1: Math.min(clip.y1, nodeClip.y1),
            }
          : nodeClip;
      }

      for (const cid of n.childIds || []) {
        walk(cid, depth + 1, nextClip);
      }
    };

    walk(rootGraphId, 0, rootClip);
    return boxes;
  }

  /**
   * Render PNG preview + calibrated interactive hit-box map for a screen/frame, cached to disk.
   */
  async getScreenBundle(screenId, { scale = 1, force = false } = {}) {
    const key = `${screenId}@${scale}`;
    if (!force && this.renderInFlight.has(key)) {
      return this.renderInFlight.get(key);
    }

    const run = (async () => {
      const renderPath = this.cachePaths ? getRenderCachePath(this.cachePaths, screenId, scale) : null;
      const detailPath = this.cachePaths ? getScreenDetailCachePath(this.cachePaths, screenId) : null;

      if (!force && renderPath && detailPath && fs.existsSync(renderPath) && fs.existsSync(detailPath)) {
        const detail = await readJsonIfExists(detailPath);
        if (detail && Array.isArray(detail.hitBoxes) && detail.hitBoxVersion === 2) {
          return {
            ...detail,
            pngPath: renderPath,
            scale,
            fromCache: true,
          };
        }
      }

      const entry = await this.materializeTarget(screenId);
      const graphNodeId = entry.state.sources.get(screenId) || screenId;
      const pristineGraph = entry.state.graph;
      const node = pristineGraph.getNode(graphNodeId);
      if (!node) throw new Error(`Screen "${screenId}" did not materialize into SceneGraph.`);

      // Compute clipped hitBoxes BEFORE CanvasKit / Yoga mutates node bounds
      const hitBoxes = this.buildScreenHitBoxes(pristineGraph, graphNodeId);

      // Render on a separate isolated SceneGraph so entry.state stays pristine for inspection
      let pngBytes;
      if (renderPath && !force && fs.existsSync(renderPath)) {
        pngBytes = await fsp.readFile(renderPath);
      } else {
        // Evict temporary extract copy cleanly right after CanvasKit finishes
        const renderEntry = await this.materializeFreshCopy(screenId);
        const rGraphNodeId = renderEntry.state.sources.get(screenId) || screenId;
        const rPageId = renderEntry.state.graph.pageOf(rGraphNodeId);
        pngBytes = await headlessRenderNodes(renderEntry.state.graph, rPageId, [rGraphNodeId], {
          format: 'PNG',
          scale,
        });
        if (!pngBytes || pngBytes.byteLength === 0) {
          throw new Error(`CanvasKit returned empty PNG for "${screenId}".`);
        }
        if (renderPath) {
          await fsp.mkdir(path.dirname(renderPath), { recursive: true });
          await fsp.writeFile(renderPath, pngBytes);
        }
      }

      const detail = {
        hitBoxVersion: 2,
        screenId,
        name: node.name,
        type: node.type,
        width: Math.round(node.width * 100) / 100,
        height: Math.round(node.height * 100) / 100,
        subsetNodes: entry.subsetCount,
        hitBoxes,
        generatedAt: new Date().toISOString(),
      };

      if (detailPath) {
        await writeJsonAtomic(detailPath, detail);
      }

      return {
        ...detail,
        pngPath: renderPath,
        pngBuffer: renderPath ? null : Buffer.from(pngBytes),
        scale,
        fromCache: false,
      };
    })().finally(() => {
      this.renderInFlight.delete(key);
    });

    this.renderInFlight.set(key, run);
    return run;
  }

  /**
   * Update active UI/MCP selection state cleanly (supports single or multi-select).
   */
  async selectNodes({ nodeIds = [], screenId = null, pageId = null } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const rawIds = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : [];

    if (this.useRust) {
      const res = await this.rust.call('resolve_nodes', {
        nodeIds: rawIds,
        screenId: screenId || null,
        pageId: pageId || this.activePageId || null,
      });
      this.activePageId = res.pageId || pageId || this.activePageId;
      this.selectedScreenId = res.screenId || screenId || null;
      this.selectedNodeIds = res.selectedNodeIds || [];
      this.selectedNodesBrief = res.selectedNodes || [];
      return this.getSelectionSummary();
    }

    const ids = rawIds.filter((id) => Boolean(this.nodesById[id]));
    const primaryId = ids[0] || screenId || null;

    if (primaryId) {
      const resolvedScreenId = screenId && this.nodesById[screenId] ? screenId : this.findEnclosingScreen(primaryId);
      const resolvedPageId = pageId || this.findPageForNode(resolvedScreenId) || this.activePageId;
      this.activePageId = resolvedPageId;
      this.selectedScreenId = resolvedScreenId;
      this.selectedNodeIds = ids.length > 0 ? ids : [resolvedScreenId];
    } else if (pageId) {
      this.activePageId = pageId;
    }

    this.selectedNodesBrief = this.selectedNodeIds
      .map((id) => {
        const n = this.nodesById[id];
        if (!n) return null;
        return {
          id: n.id,
          name: n.name,
          type: n.type,
          width: n.w,
          height: n.h,
          x: n.x,
          y: n.y,
          text: n.txt || undefined,
          breadcrumbs: this.getNodeBreadcrumbs(n.id),
        };
      })
      .filter(Boolean);

    return this.getSelectionSummary();
  }

  getSelectionSummary() {
    const page = this.summary?.pages?.find((p) => p.id === this.activePageId) || null;
    const screenNode = this.selectedScreenId
      ? this.screenMetaById.get(this.selectedScreenId) || this.nodesById[this.selectedScreenId]
      : null;

    return {
      filePath: this.filePath,
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      page: page ? { id: page.id, name: page.name } : null,
      screen: screenNode
        ? {
            id: screenNode.id,
            name: screenNode.name,
            type: screenNode.type,
            width: screenNode.width ?? screenNode.w,
            height: screenNode.height ?? screenNode.h,
          }
        : null,
      selectedNodeIds: [...this.selectedNodeIds],
      selectedNodes: [...this.selectedNodesBrief],
    };
  }

  async getNodeContext(nodeId, { includeJsx = true, includeTokens = true, includeMetadata = false, maxJsxChars = 60000 } = {}) {
    const { entry, screenId, graphNodeId } = await this.ensureContextForNode(nodeId);
    const graph = entry.state.graph;
    const assetBuilder = (hash) => this.buildAssetUrl(hash);

    const inspected = inspectSceneNode(graph, graphNodeId, assetBuilder);
    if (!inspected) throw new Error(`Could not inspect materialized node "${nodeId}".`);

    const payload = {
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      pageId: (await this.resolveLocationForNode(screenId)).pageId,
      screenId,
      breadcrumbs: await this.getNodeBreadcrumbsAsync(nodeId),
      node: inspected,
    };

    if (includeJsx) {
      let jsx = sceneNodeToJSX(graphNodeId, graph);
      let truncated = false;
      if (maxJsxChars > 0 && jsx.length > maxJsxChars) {
        jsx = `${jsx.slice(0, maxJsxChars)}\n{/* [FigLens truncated at ${maxJsxChars} chars of ${jsx.length}. Select a nested child node for focused JSX.] */}`;
        truncated = true;
      }
      payload.jsx = jsx;
      payload.jsxTruncated = truncated;
    }

    if (includeTokens) {
      payload.tokens = collectSubtreeTokens(graph, graphNodeId, assetBuilder);
    }

    if (includeMetadata) {
      payload.metadataXml = buildNodeMetadataXml(graph, graphNodeId, 4);
    }

    return payload;
  }

  /**
   * Build aggregated inspection context for multiple marquee/Shift-selected nodes.
   */
  async getMultiNodeContext(nodeIds = [], options = {}) {
    const cleanIds = [...new Set((nodeIds || []).filter(Boolean))].slice(0, 20);
    if (cleanIds.length <= 1) {
      return this.getNodeContext(cleanIds[0], options);
    }

    const perBudget = Math.max(4000, Math.floor((options.maxJsxChars || 60000) / cleanIds.length));
    const contexts = [];
    for (const id of cleanIds) {
      try {
        contexts.push(
          await this.getNodeContext(id, {
            ...options,
            maxJsxChars: perBudget,
          })
        );
      } catch {
        // Skip unmaterializable item if partial failure
      }
    }
    if (contexts.length === 0) {
      throw new Error('Could not materialize any of the selected nodes.');
    }
    if (contexts.length === 1) {
      return contexts[0];
    }

    const primary = contexts[0];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const colorMap = new Map();
    const typoMap = new Map();
    const spacingSet = new Set();
    const radiiSet = new Set();
    const assetsMap = new Map();

    for (const c of contexts) {
      const a = c.node.bounds.absolute || c.node.bounds;
      minX = Math.min(minX, a.x);
      minY = Math.min(minY, a.y);
      maxX = Math.max(maxX, a.x + a.width);
      maxY = Math.max(maxY, a.y + a.height);
      for (const col of c.tokens?.colors || []) {
        colorMap.set(col.hex, (colorMap.get(col.hex) || 0) + col.count);
      }
      for (const sp of c.tokens?.spacing || []) spacingSet.add(sp);
      for (const rd of c.tokens?.radii || []) radiiSet.add(rd);
      for (const ty of c.tokens?.typography || []) {
        const k = `${ty.fontFamily}|${ty.fontSize}|${ty.fontWeight}`;
        const prev = typoMap.get(k);
        typoMap.set(k, prev ? { ...prev, count: prev.count + ty.count } : { ...ty });
      }
      for (const ast of c.node.assets || []) {
        if (ast.hash && !assetsMap.has(ast.hash)) assetsMap.set(ast.hash, ast);
      }
    }

    const jsxParts = contexts.map(
      (c, i) => `{/* [${i + 1}] ${c.node.name} (${c.node.id}) */}\n${c.jsx || ''}`
    );

    return {
      multiSelect: true,
      count: contexts.length,
      fileName: primary.fileName,
      docKey: primary.docKey,
      pageId: primary.pageId,
      screenId: primary.screenId,
      breadcrumbs: primary.breadcrumbs,
      node: {
        ...primary.node,
        name: `${contexts.length} Selected Elements`,
        bounds: {
          ...primary.node.bounds,
          width: Math.round((maxX - minX) * 100) / 100,
          height: Math.round((maxY - minY) * 100) / 100,
        },
        css: contexts.map((c) => `/* ${c.node.name} (${c.node.id}) */\n${c.node.css}`).join('\n\n'),
        assets: [...assetsMap.values()],
      },
      nodes: contexts.map((c) => ({
        id: c.node.id,
        name: c.node.name,
        type: c.node.type,
        bounds: c.node.bounds,
        screenId: c.screenId,
      })),
      jsx: `<>\n${jsxParts.join('\n\n')}\n</>`,
      tokens: {
        colors: [...colorMap.entries()].sort((a, b) => b[1] - a[1]).map(([hex, count]) => ({ hex, count })),
        spacing: [...spacingSet].sort((a, b) => a - b),
        radii: [...radiiSet].sort((a, b) => a - b),
        typography: [...typoMap.values()].sort((a, b) => b.count - a.count),
        variables: [],
      },
    };
  }

  async getNodeMetadata(nodeId, depth = 4) {
    const { entry, graphNodeId } = await this.ensureContextForNode(nodeId);
    return {
      nodeId,
      depth,
      xml: buildNodeMetadataXml(entry.state.graph, graphNodeId, depth),
    };
  }

  async getNodeJsx(nodeId, { depth = undefined } = {}) {
    const { entry, graphNodeId } = await this.ensureContextForNode(nodeId);
    const opts = typeof depth === 'number' ? { maxDepth: depth } : undefined;
    return {
      nodeId,
      jsx: sceneNodeToJSX(graphNodeId, entry.state.graph, opts),
    };
  }

  async getVariableDefs(nodeId = null) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');
    const { entry, graphNodeId } = await this.ensureContextForNode(target);
    const graph = entry.state.graph;
    const tokens = collectSubtreeTokens(graph, graphNodeId, (h) => this.buildAssetUrl(h));

    const allVariables = [];
    for (const v of graph.variables?.values?.() || []) {
      const c = graph.variableCollections?.get(v.collectionId);
      allVariables.push({
        id: v.id,
        name: v.name,
        type: v.type,
        collection: c?.name || null,
        valuesByMode: v.valuesByMode,
      });
    }

    return {
      nodeId: target,
      colors: tokens.colors,
      typography: tokens.typography,
      spacing: tokens.spacing,
      radii: tokens.radii,
      boundVariables: tokens.variables,
      documentVariablesCount: allVariables.length,
      documentVariables: allVariables.slice(0, 120),
    };
  }

  async getNodeScreenshot(nodeId = null, { scale = 1 } = {}) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');

    if (this.screenIdSet.has(target)) {
      const bundle = await this.getScreenBundle(target, { scale });
      const buf = bundle.pngBuffer || (await fsp.readFile(bundle.pngPath));
      return {
        nodeId: target,
        width: bundle.width,
        height: bundle.height,
        scale,
        base64: Buffer.from(buf).toString('base64'),
        pngPath: bundle.pngPath || null,
        mimeType: 'image/png',
      };
    }

    const { entry, screenId, graphNodeId } = await this.ensureContextForNode(target);
    const node = entry.state.graph.getNode(graphNodeId);
    if (!node) throw new Error(`Node "${target}" not found in SceneGraph.`);
    const renderEntry = await this.materializeFreshCopy(screenId);
    const rGraphNodeId = renderEntry.state.sources.get(target) || graphNodeId;
    const renderGraph = renderEntry.state.graph;
    const pageId = renderGraph.pageOf(rGraphNodeId);
    const pngBytes = await headlessRenderNodes(renderGraph, pageId, [rGraphNodeId], {
      format: 'PNG',
      scale,
    });
    if (!pngBytes || pngBytes.byteLength === 0) {
      throw new Error(`CanvasKit could not render PNG for node "${target}".`);
    }

    return {
      nodeId: target,
      width: Math.round(node.width * 100) / 100,
      height: Math.round(node.height * 100) / 100,
      scale,
      base64: Buffer.from(pngBytes).toString('base64'),
      pngPath: null,
      mimeType: 'image/png',
    };
  }

  async readAssetFile(docKey, hash) {
    const safeDocKey = String(docKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const safeHash = String(hash || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeDocKey || !safeHash) return null;
    const paths = getDocCachePaths(safeDocKey, this.cacheRoot);
    const filePath = path.join(paths.imagesDir, safeHash);
    const manifest =
      safeDocKey === this.docKey ? this.imagesManifest : await readJsonIfExists(paths.imagesManifestPath);
    try {
      const data = await fsp.readFile(filePath);
      const mime = manifest?.[safeHash]?.mime || 'application/octet-stream';
      return { data, mime };
    } catch {
      return null;
    }
  }

  async readRenderFile(docKey, fileName) {
    const safeDocKey = String(docKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const safeFile = path.basename(String(fileName || ''));
    if (!safeDocKey || !safeFile.endsWith('.png')) return null;
    const paths = getDocCachePaths(safeDocKey, this.cacheRoot);
    const filePath = path.join(paths.rendersDir, safeFile);
    try {
      return await fsp.readFile(filePath);
    } catch {
      return null;
    }
  }
}
