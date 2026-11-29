import { cloneNodeProps } from '@open-pencil/scene-graph/copy';

/**
 * Copy image assets and variable definitions referenced by a subtree from `srcGraph` into `dstGraph`.
 */
export function copySubtreeResources(srcGraph, srcRootGid, dstGraph) {
  const neededVarIds = new Set();

  const walk = (gid) => {
    const node = srcGraph.getNode(gid);
    if (!node) return;

    for (const paint of [...(node.fills || []), ...(node.strokes || [])]) {
      const hash = paint?.imageHash;
      if (hash && !dstGraph.images.has(hash) && srcGraph.images.has(hash)) {
        dstGraph.images.set(hash, srcGraph.images.get(hash));
      }
    }

    if (node.boundVariables && typeof node.boundVariables === 'object') {
      for (const varId of Object.values(node.boundVariables)) {
        if (varId) neededVarIds.add(varId);
      }
    }

    for (const cid of node.childIds || []) {
      walk(cid);
    }
  };

  walk(srcRootGid);

  for (const varId of neededVarIds) {
    if (!dstGraph.variables.has(varId) && srcGraph.variables.has(varId)) {
      const variable = srcGraph.variables.get(varId);
      if (variable.collectionId && !dstGraph.variableCollections.has(variable.collectionId)) {
        const col = srcGraph.variableCollections.get(variable.collectionId);
        if (col) {
          dstGraph.addCollection(structuredClone(col));
        }
      }
      dstGraph.addVariable(structuredClone(variable));
    }
  }
}

/**
 * Graft a node subtree from `srcGraph` into `dstGraph` under `dstParentGid`,
 * preserving original Figma source IDs in `dstSources` and `node.source.id` so
 * hit-testing, JSX/CSS inspection, and MCP queries keep working seamlessly.
 */
export function graftSubtreeToGraph(srcGraph, srcRootGid, dstGraph, dstParentGid, dstSources, overrides = {}) {
  copySubtreeResources(srcGraph, srcRootGid, dstGraph);

  const graftedSourceIds = [];

  const copyRec = (srcGid, parentGid, isRoot) => {
    const srcNode = srcGraph.getNode(srcGid);
    if (!srcNode) return null;

    const origSourceId = srcNode.source?.id || srcNode.id;
    const props = cloneNodeProps(srcNode, null);
    props.source = srcNode.source?.fig ? { ...srcNode.source, id: origSourceId } : null;

    const finalProps = isRoot ? { ...props, ...overrides } : props;
    const created =
      !props.source && origSourceId && !dstGraph.isEntityIdTaken(origSourceId)
        ? dstGraph.createNodeWithId(origSourceId, srcNode.type, parentGid, finalProps)
        : dstGraph.createNode(srcNode.type, parentGid, finalProps);

    if (dstSources && origSourceId) {
      dstSources.set(origSourceId, created.id);
    }
    graftedSourceIds.push(origSourceId);

    for (const cid of srcNode.childIds || []) {
      copyRec(cid, created.id, false);
    }
    return created;
  };

  const root = copyRec(srcRootGid, dstParentGid, true);
  return { root, graftedSourceIds };
}

/**
 * Collect all source IDs in a subtree of `graph` starting at `rootGid`.
 */
export function collectSubtreeSourceIds(graph, rootGid) {
  const ids = [];
  const stack = [rootGid];
  const seen = new Set();
  while (stack.length > 0) {
    const gid = stack.pop();
    if (!gid || seen.has(gid)) continue;
    seen.add(gid);
    const node = graph.getNode(gid);
    if (!node) continue;
    ids.push(node.source?.id || node.id);
    for (const cid of node.childIds || []) {
      stack.push(cid);
    }
  }
  return ids;
}

/**
 * Tracks non-destructive live edits (created screens, moved/reparented components,
 * undo/redo history) on top of the indexed read-only `.fig` archive.
 */
export class LiveEditStore {
  constructor() {
    this.reset();
  }

  reset() {
    this.version = 0;
    this.nextScreenSeq = 1;
    this.createdScreens = new Map(); // screenId -> screen meta
    this.movedNodes = new Map(); // nodeId -> move record
    this.nodeScreenOverride = new Map(); // nodeId (including descendants of moved subtrees) -> current screenId
    this.screenEditVersion = new Map(); // screenId -> number
    this.undoStack = [];
    this.redoStack = [];
  }

  bumpScreenVersion(screenId) {
    if (!screenId) return;
    this.version += 1;
    this.screenEditVersion.set(screenId, (this.screenEditVersion.get(screenId) || 0) + 1);
  }

  getScreenEditVersion(screenId) {
    return this.screenEditVersion.get(screenId) || 0;
  }

  hasScreenEdits(screenId) {
    return this.createdScreens.has(screenId) || (this.screenEditVersion.get(screenId) || 0) > 0;
  }

  isCreatedScreen(screenId) {
    return this.createdScreens.has(screenId);
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  snapshotState() {
    return {
      createdScreens: new Map([...this.createdScreens.entries()].map(([k, v]) => [k, structuredClone(v)])),
      movedNodes: new Map([...this.movedNodes.entries()].map(([k, v]) => [k, structuredClone(v)])),
      nodeScreenOverride: new Map(this.nodeScreenOverride),
    };
  }

  restoreSnapshot(snap, affectedScreenIds = []) {
    const allAffected = new Set(affectedScreenIds);
    for (const id of this.createdScreens.keys()) allAffected.add(id);
    for (const m of this.movedNodes.values()) {
      allAffected.add(m.originScreenId);
      allAffected.add(m.targetScreenId);
    }
    this.createdScreens = snap.createdScreens;
    this.movedNodes = snap.movedNodes;
    this.nodeScreenOverride = snap.nodeScreenOverride;
    for (const id of this.createdScreens.keys()) allAffected.add(id);
    for (const m of this.movedNodes.values()) {
      allAffected.add(m.originScreenId);
      allAffected.add(m.targetScreenId);
    }
    for (const sid of allAffected) {
      this.bumpScreenVersion(sid);
    }
    return [...allAffected];
  }

  pushUndo(beforeSnap, label, affectedScreenIds) {
    this.undoStack.push({ snap: beforeSnap, label, affectedScreenIds: [...new Set(affectedScreenIds.filter(Boolean))] });
    if (this.undoStack.length > 60) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  undo() {
    if (!this.undoStack.length) return null;
    const entry = this.undoStack.pop();
    const currentSnap = this.snapshotState();
    this.redoStack.push({ snap: currentSnap, label: entry.label, affectedScreenIds: entry.affectedScreenIds });
    const affected = this.restoreSnapshot(entry.snap, entry.affectedScreenIds);
    return { label: entry.label, affectedScreenIds: affected };
  }

  redo() {
    if (!this.redoStack.length) return null;
    const entry = this.redoStack.pop();
    const currentSnap = this.snapshotState();
    this.undoStack.push({ snap: currentSnap, label: entry.label, affectedScreenIds: entry.affectedScreenIds });
    const affected = this.restoreSnapshot(entry.snap, entry.affectedScreenIds);
    return { label: entry.label, affectedScreenIds: affected };
  }

  createScreen({ pageId, pageName, name, x, y, width, height }) {
    const beforeSnap = this.snapshotState();
    const seq = this.nextScreenSeq++;
    const id = `figlens:screen:${seq}`;
    const screen = {
      id,
      name: (name && String(name).trim()) || `Screen ${seq}`,
      type: 'FRAME',
      pageId,
      pageName: pageName || 'Page',
      sectionId: null,
      sectionName: null,
      x: Math.round(Number(x) || 0),
      y: Math.round(Number(y) || 0),
      width: Math.max(16, Math.round(Number(width) || 390)),
      height: Math.max(16, Math.round(Number(height) || 844)),
      nodeCount: 1,
      directChildren: 0,
      isCreated: true,
      fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }],
      strokes: [{ type: 'SOLID', color: { r: 0.78, g: 0.82, b: 0.88, a: 1 }, opacity: 1, visible: true, weight: 1 }],
      clipsContent: true,
    };
    this.createdScreens.set(id, screen);
    this.bumpScreenVersion(id);
    this.pushUndo(beforeSnap, `Draw ${screen.name}`, [id]);
    return screen;
  }

  recordMove({
    nodeId,
    originScreenId,
    fromScreenId,
    targetScreenId,
    targetParentId,
    x,
    y,
    subtreeIds = [],
    label = 'Move component',
  }) {
    const beforeSnap = this.snapshotState();
    const existing = this.movedNodes.get(nodeId);
    const canonicalOrigin = existing?.originScreenId || originScreenId;
    const order = (existing?.order) || ++this.version;

    const record = {
      nodeId,
      originScreenId: canonicalOrigin,
      targetScreenId,
      targetParentId,
      x: Math.round(Number(x) * 100) / 100,
      y: Math.round(Number(y) * 100) / 100,
      order,
    };
    this.movedNodes.set(nodeId, record);

    const idsToOverride = subtreeIds.length > 0 ? subtreeIds : [nodeId];
    for (const sid of idsToOverride) {
      this.nodeScreenOverride.set(sid, targetScreenId);
    }

    const affected = [canonicalOrigin, fromScreenId, targetScreenId];
    for (const sid of new Set(affected.filter(Boolean))) {
      this.bumpScreenVersion(sid);
    }
    this.pushUndo(beforeSnap, label, affected);
    return { record, affectedScreenIds: [...new Set(affected.filter(Boolean))] };
  }

  getMovesForScreen(screenId) {
    const leaving = [];
    const arriving = [];
    const localMoves = [];
    for (const m of this.movedNodes.values()) {
      if (m.originScreenId === screenId && m.targetScreenId !== screenId) {
        leaving.push(m);
      } else if (m.targetScreenId === screenId && m.originScreenId !== screenId) {
        arriving.push(m);
      } else if (m.targetScreenId === screenId && m.originScreenId === screenId) {
        localMoves.push(m);
      }
    }
    arriving.sort((a, b) => a.order - b.order);
    localMoves.sort((a, b) => a.order - b.order);
    return { leaving, arriving, localMoves };
  }
}
