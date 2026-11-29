import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SceneGraph } from '@open-pencil/scene-graph';
import { exportFigFile } from '@open-pencil/core/io/formats/fig';
import { FigDocumentService } from '../src/core/fig-service.js';
import { resolveRustBinaryPath } from '../src/core/rust-bridge.js';
import { startMcpHttpServer } from '../src/mcp/http-server.js';

const EXTERNAL_FIG = process.env.FIG_LENS_TEST_FILE || '';

async function createSyntheticFigFixture(targetDir) {
  const graph = new SceneGraph();
  const [page] = graph.getPages();
  graph.updateNode(page.id, { name: 'Dashboard_UI' });

  const sec1 = graph.createNode('SECTION', page.id, {
    name: 'Overview Section',
    x: 0,
    y: 0,
    width: 1200,
    height: 760,
  });

  const homeScreen = graph.createNode('FRAME', sec1.id, {
    name: 'Home_Screen',
    x: 40,
    y: 60,
    width: 800,
    height: 600,
    clipsContent: true,
    fills: [{ type: 'SOLID', color: { r: 0.97, g: 0.98, b: 0.99, a: 1 }, opacity: 1, visible: true }],
  });

  const headerRow = graph.createNode('FRAME', homeScreen.id, {
    name: 'Header Row',
    x: 20,
    y: 20,
    width: 760,
    height: 50,
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }],
  });
  // Rotated thin divider inside 50px row verifies Yoga re-layout never mutates pristine Figma bounds
  graph.createNode('RECTANGLE', headerRow.id, {
    name: 'Vertical Divider',
    x: 200,
    y: 25,
    width: 24,
    height: 0,
    rotation: 90,
  });
  graph.createNode('TEXT', headerRow.id, {
    name: 'Title Label',
    x: 16,
    y: 14,
    width: 160,
    height: 22,
    text: 'Overview Metrics',
  });

  const statsCard = graph.createNode('FRAME', homeScreen.id, {
    name: 'Revenue Card',
    x: 20,
    y: 96,
    width: 360,
    height: 200,
    fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 }, opacity: 1, visible: true }],
  });
  graph.createNode('TEXT', statsCard.id, {
    name: 'Card Heading',
    x: 20,
    y: 20,
    width: 200,
    height: 24,
    text: 'Monthly Revenue',
  });

  const sec2 = graph.createNode('SECTION', page.id, {
    name: 'Settings Section',
    x: 1300,
    y: 0,
    width: 600,
    height: 760,
  });
  const profileScreen = graph.createNode('FRAME', sec2.id, {
    name: 'Profile_Screen',
    x: 40,
    y: 60,
    width: 400,
    height: 600,
    clipsContent: true,
  });
  graph.createNode('TEXT', profileScreen.id, {
    name: 'Profile Title',
    x: 24,
    y: 24,
    width: 180,
    height: 24,
    text: 'User Profile',
  });

  const figBytes = await exportFigFile(graph, { documentName: 'Synthetic Demo' });
  const figPath = path.join(targetDir, 'synthetic-demo.fig');
  await fsp.writeFile(figPath, figBytes);
  return figPath;
}

async function rpcCall(mcpUrl, id, method, params = {}) {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    }),
  });
  assert.equal(res.status, 200, `Expected HTTP 200 for ${method}, got ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('text/event-stream')) {
    const raw = await res.text();
    const lines = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    assert.ok(lines.length > 0, `Empty SSE response for ${method}`);
    return JSON.parse(lines[lines.length - 1]);
  }
  return res.json();
}

async function run() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fig-lens-smoke-'));
  const tempCache = path.join(tempRoot, 'cache');
  await fsp.mkdir(tempCache, { recursive: true });
  console.log(`[smoke] Using test cache dir: ${tempCache}`);

  let server = null;
  let svc1 = null;
  let svcWarm = null;

  try {
    const useExternal = Boolean(EXTERNAL_FIG && fs.existsSync(EXTERNAL_FIG));
    const testFig = useExternal ? EXTERNAL_FIG : await createSyntheticFigFixture(tempRoot);
    console.log(
      useExternal
        ? `[smoke] Running extended stress suite on ${testFig}`
        : `[smoke] Running self-contained CI suite on generated fixture`
    );

    const expectedEngine = resolveRustBinaryPath() ? 'rust-core' : 'js-fallback';

    // 1. Cold open & full index
    svc1 = new FigDocumentService({ cacheRoot: tempCache });
    const tOpen0 = performance.now();
    const openRes1 = await svc1.openFile(testFig, () => {});
    const tOpen1 = performance.now();

    assert.equal(openRes1.loaded, true);
    assert.equal(openRes1.fromCache, false);
    assert.equal(openRes1.engine, expectedEngine);
    assert.ok(openRes1.stats.totalNodes >= 10, `Unexpected node count: ${openRes1.stats.totalNodes}`);
    console.log(
      `[smoke] PASS ${expectedEngine} cold index in ${Math.round(tOpen1 - tOpen0)} ms (${openRes1.stats.totalNodes} nodes, ${openRes1.stats.totalScreens} screens, ${openRes1.stats.totalImages} images)`
    );

    // 1b. Verify Full Design View Spatial Page Data
    const canvasData = svc1.getPageCanvasData();
    assert.ok(canvasData.sections.length >= 2, `Expected >=2 sections, got ${canvasData.sections.length}`);
    assert.ok(canvasData.screens.length >= 2, `Expected >=2 screens, got ${canvasData.screens.length}`);
    assert.ok(canvasData.page.bounds?.width > 0 && canvasData.page.bounds?.height > 0);
    console.log(
      `[smoke] PASS Full Design View page layout: "${canvasData.page.name}" (${canvasData.sections.length} sections, ${canvasData.screens.length} screens)`
    );

    // 2. Render primary screen via dependency closure + CanvasKit
    const targetScreen =
      canvasData.screens.find((s) => s.id === '2026:8076') ||
      canvasData.screens.find((s) => s.name === 'Home_Screen') ||
      canvasData.screens[0];
    assert.ok(targetScreen, 'Expected at least one screen to render');

    const tRender0 = performance.now();
    const bundle1 = await svc1.getScreenBundle(targetScreen.id, { scale: 1 });
    const tRender1 = performance.now();
    assert.equal(bundle1.screenId, targetScreen.id);
    assert.ok(bundle1.width > 0 && bundle1.height > 0);
    assert.ok(bundle1.hitBoxes.length >= 3, `Expected >=3 hitBoxes, got ${bundle1.hitBoxes.length}`);
    assert.ok(bundle1.pngPath && fs.existsSync(bundle1.pngPath), 'Rendered PNG file missing');
    const pngSig = fs.readFileSync(bundle1.pngPath).subarray(0, 4);
    assert.deepEqual([...pngSig], [0x89, 0x50, 0x4e, 0x47], 'Invalid PNG magic bytes');
    console.log(
      `[smoke] PASS screen render in ${Math.round(tRender1 - tRender0)} ms (${bundle1.hitBoxes.length} interactive hit-boxes)`
    );

    // 3. Cached screen bundle reload speed
    const tBundleCache0 = performance.now();
    const bundleCached = await svc1.getScreenBundle(targetScreen.id, { scale: 1 });
    const tBundleCache1 = performance.now();
    assert.equal(bundleCached.fromCache, true);
    assert.ok(tBundleCache1 - tBundleCache0 < 500, 'Expected cached bundle in <500ms');

    // 4. Find & isolate a nested child element + verify Multi-Select Context
    const textMatches = await svc1.findNodes({ rootId: targetScreen.id, type: 'TEXT', limit: 10 });
    assert.ok(textMatches.length > 0, 'Expected TEXT matches inside screen');
    const nestedChild = textMatches[0];
    const nestedFrameMatches = await svc1.findNodes({ rootId: targetScreen.id, type: 'FRAME', limit: 15 });
    const subFrame = nestedFrameMatches.find((m) => m.id !== targetScreen.id && m.width > 50 && m.height > 30) || nestedChild;

    await svc1.selectNodes({ nodeIds: [subFrame.id, nestedChild.id], screenId: targetScreen.id });
    const multiCtx = await svc1.getMultiNodeContext([subFrame.id, nestedChild.id]);
    assert.equal(multiCtx.multiSelect, true);
    assert.equal(multiCtx.count, 2);

    await svc1.selectNodes({ nodeIds: [subFrame.id], screenId: targetScreen.id });
    const screenCtx = await svc1.getNodeContext(targetScreen.id, { maxJsxChars: 0 });
    const focusedCtx = await svc1.getNodeContext(subFrame.id);
    assert.equal(focusedCtx.node.id, subFrame.id);
    assert.ok(focusedCtx.jsx.length > 0, 'Expected focused JSX');
    assert.ok(
      focusedCtx.jsx.length < screenCtx.jsx.length,
      `Focused JSX (${focusedCtx.jsx.length}) should be smaller than whole screen (${screenCtx.jsx.length})`
    );
    console.log(
      `[smoke] PASS targeted isolation & multi-select: ${subFrame.name} (${subFrame.id}) JSX=${focusedCtx.jsx.length} chars vs full screen ${screenCtx.jsx.length} chars`
    );

    // Verify pristine Figma bounds are preserved after CanvasKit/Yoga pass
    if (!useExternal) {
      const headerBox = bundle1.hitBoxes.find((b) => b.name === 'Header Row');
      assert.ok(headerBox && headerBox.h === 50, `Expected pristine height=50 on Header Row, got ${headerBox?.h}`);
      console.log(`[smoke] PASS pristine Figma hitbox bounds on Header Row (${headerBox.w}x${headerBox.h})`);
    }

    // 5. Warm cache reopen on a fresh FigDocumentService instance
    svcWarm = new FigDocumentService({ cacheRoot: tempCache });
    const tWarm0 = performance.now();
    const openResWarm = await svcWarm.openFile(testFig, () => {});
    const tWarm1 = performance.now();
    assert.equal(openResWarm.fromCache, true);
    assert.equal(openResWarm.stats.totalNodes, openRes1.stats.totalNodes);
    const warmShot = await svcWarm.getScreenBundle(targetScreen.id, { scale: 1 });
    assert.equal(warmShot.fromCache, true);
    console.log(`[smoke] PASS warm cache reload in ${Math.round(tWarm1 - tWarm0)} ms`);

    if (useExternal && canvasData.screens.some((s) => s.id === '3826:57505')) {
      const modalBundle = await svcWarm.getScreenBundle('3826:57505', { scale: 1 });
      const headerRow = modalBundle.hitBoxes.find((b) => b.id === '3826:58986');
      assert.ok(headerRow && headerRow.h === 50, `Expected pristine height=50 on 3826:58986, got ${headerRow?.h}`);
      console.log(`[smoke] PASS pristine Figma hitbox bounds on 3826:58986 (${headerRow.w}x${headerRow.h})`);
    }

    // 6. Start HTTP MCP Server & verify JSON-RPC + asset/render endpoints
    const mcpBridge = {
      async call(method, params = {}) {
        switch (method) {
          case 'getStatus':
            return svcWarm.getStatus();
          case 'getSelection':
            return svcWarm.getSelectionSummary();
          case 'selectNodes':
            return svcWarm.selectNodes(params);
          case 'listPages':
            return svcWarm.listPages(params);
          case 'listScreens':
            return svcWarm.listScreens(params);
          case 'getPageTree':
            return svcWarm.getPageTree(params);
          case 'findNodes':
            return svcWarm.findNodes(params);
          case 'getNodeContext':
            return svcWarm.getNodeContext(params.nodeId, params);
          case 'getMultiNodeContext':
            return svcWarm.getMultiNodeContext(params.nodeIds, params);
          case 'getNodeMetadata':
            return svcWarm.getNodeMetadata(params.nodeId, params.depth);
          case 'getNodeJsx':
            return svcWarm.getNodeJsx(params.nodeId, params);
          case 'getVariableDefs':
            return svcWarm.getVariableDefs(params.nodeId);
          case 'getNodeScreenshot':
            return svcWarm.getNodeScreenshot(params.nodeId, params);
          case 'getNodeSvg':
            return svcWarm.getNodeSvg(params.nodeId, params);
          case 'exportTokens':
            return svcWarm.exportTokens(params);
          case 'getAssets':
            return svcWarm.getAssets(params);
          case 'getFontStatus':
            return svcWarm.getFontStatus(params.nodeId);
          case 'getScreenRegionRender':
            return svcWarm.getScreenRegionRender(params.screenId, params);
          case 'createScreen':
            return svcWarm.createScreen(params);
          case 'moveNode':
            return svcWarm.moveNode(params);
          case 'undoEdit':
            return svcWarm.undoEdit();
          case 'redoEdit':
            return svcWarm.redoEdit();
          case 'readAssetFile': {
            const a = await svcWarm.readAssetFile(params.docKey, params.hash);
            return a ? { mime: a.mime, base64: Buffer.from(a.data).toString('base64') } : null;
          }
          case 'readRenderFile': {
            const r = await svcWarm.readRenderFile(params.docKey, params.fileName);
            return r ? { mime: 'image/png', base64: Buffer.from(r).toString('base64') } : null;
          }
          default:
            throw new Error(`Unknown bridge method: ${method}`);
        }
      },
    };

    server = await startMcpHttpServer(mcpBridge, { port: 7699 });
    svcWarm.setAssetBaseUrl(server.baseUrl);

    const healthRes = await fetch(server.healthUrl);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'fig-lens');

    const initResp = await rpcCall(server.mcpUrl, 1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'figlens-smoke', version: '2.0.0' },
    });
    assert.ok(initResp.result?.serverInfo?.name === 'fig-lens');

    const toolsResp = await rpcCall(server.mcpUrl, 2, 'tools/list', {});
    const toolNames = (toolsResp.result?.tools || []).map((t) => t.name);
    for (const expected of [
      'get_selection',
      'get_design_context',
      'get_screenshot',
      'get_svg',
      'export_tokens',
      'get_assets',
      'get_font_status',
      'get_node',
      'get_jsx',
      'get_metadata',
      'get_variable_defs',
      'find_nodes',
      'list_pages',
      'list_screens',
      'get_page_tree',
      'select_nodes',
      'create_screen',
      'move_node',
      'open_file',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool: ${expected}`);
    }

    const selectResp = await rpcCall(server.mcpUrl, 3, 'tools/call', {
      name: 'select_nodes',
      arguments: { nodeIds: [subFrame.id], screenId: targetScreen.id },
    });
    assert.ok(!selectResp.result?.isError, `select_nodes failed: ${JSON.stringify(selectResp)}`);

    const selRead = await rpcCall(server.mcpUrl, 4, 'tools/call', {
      name: 'get_selection',
      arguments: {},
    });
    const selData = JSON.parse(selRead.result.content[0].text);
    assert.equal(selData.selectedNodeIds[0], subFrame.id);

    const ctxResp = await rpcCall(server.mcpUrl, 5, 'tools/call', {
      name: 'get_design_context',
      arguments: { includeScreenshot: true },
    });
    assert.ok(!ctxResp.result?.isError, `get_design_context failed: ${JSON.stringify(ctxResp)}`);
    const ctxJson = JSON.parse(ctxResp.result.content[0].text);
    assert.equal(ctxJson.node.id, subFrame.id);
    assert.ok(ctxResp.result.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));

    // Multi-select MCP verification
    const multiSelResp = await rpcCall(server.mcpUrl, 6, 'tools/call', {
      name: 'select_nodes',
      arguments: { nodeIds: [subFrame.id, nestedChild.id], screenId: targetScreen.id },
    });
    assert.ok(!multiSelResp.result?.isError, `multi select_nodes failed`);
    const multiCtxResp = await rpcCall(server.mcpUrl, 7, 'tools/call', {
      name: 'get_design_context',
      arguments: { includeScreenshot: false },
    });
    assert.ok(!multiCtxResp.result?.isError, `multi get_design_context failed`);
    const multiCtxJson = JSON.parse(multiCtxResp.result.content[0].text);
    assert.equal(multiCtxJson.multiSelect, true);
    assert.equal(multiCtxJson.count, 2);

    const safeFileName = `${targetScreen.id.replace(/[:/\\]/g, '_')}.png`;
    const renderHttp = await fetch(`${server.baseUrl}/renders/${openResWarm.docKey}/${safeFileName}`);
    assert.equal(renderHttp.status, 200);
    assert.equal(renderHttp.headers.get('content-type'), 'image/png');

    // 7. Verify zoomed-out thumbnail (0.25x), high-DPI (2x), and max-zoom 8x viewport region render
    const thumbBundle = await svcWarm.getScreenBundle(targetScreen.id, { scale: 0.25 });
    assert.ok(thumbBundle.pngPath && fs.existsSync(thumbBundle.pngPath), 'Expected 0.25x thumbnail PNG');
    const hdRegion = await svcWarm.getScreenRegionRender(targetScreen.id, {
      rx0: 10,
      ry0: 10,
      rx1: Math.min(targetScreen.width, 160),
      ry1: Math.min(targetScreen.height, 140),
      scale: 8,
    });
    const regionBytes = Buffer.from(hdRegion.base64, 'base64');
    assert.deepEqual([...regionBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'Invalid region PNG magic');
    console.log(`[smoke] PASS zoomed-out 0.25x thumbnail & crisp 8x region crop (${regionBytes.byteLength} bytes)`);

    // 8. Verify Draw Screen + Drag/Move Child Component Across Screens + Undo/Redo + Live MCP Sync
    const createScreenResp = await rpcCall(server.mcpUrl, 8, 'tools/call', {
      name: 'create_screen',
      arguments: { name: 'Custom_Target_Screen', x: 2200, y: 80, width: 420, height: 800 },
    });
    assert.ok(!createScreenResp.result?.isError, `create_screen failed: ${JSON.stringify(createScreenResp)}`);
    const newScreen = JSON.parse(createScreenResp.result.content[0].text);
    assert.equal(newScreen.name, 'Custom_Target_Screen');

    const moveResp = await rpcCall(server.mcpUrl, 9, 'tools/call', {
      name: 'move_node',
      arguments: {
        nodeId: subFrame.id,
        targetParentId: newScreen.id,
        targetScreenId: newScreen.id,
        x: 24,
        y: 36,
      },
    });
    assert.ok(!moveResp.result?.isError, `move_node failed: ${JSON.stringify(moveResp)}`);

    const newScreenBundle = await svcWarm.getScreenBundle(newScreen.id, { scale: 1 });
    assert.ok(newScreenBundle.pngBuffer && newScreenBundle.pngBuffer.byteLength > 0, 'Expected live PNG for newly drawn screen');
    assert.ok(
      newScreenBundle.hitBoxes.some((b) => b.id === subFrame.id && Math.round(b.x) === 24 && Math.round(b.y) === 36),
      'Moved component should appear inside new screen hitBoxes at (24, 36)'
    );

    const oldScreenAfterMove = await svcWarm.getScreenBundle(targetScreen.id, { scale: 1 });
    assert.ok(
      !oldScreenAfterMove.hitBoxes.some((b) => b.id === subFrame.id),
      'Moved component should no longer appear in source screen hitBoxes'
    );

    const movedCtxResp = await rpcCall(server.mcpUrl, 10, 'tools/call', {
      name: 'get_design_context',
      arguments: { nodeId: subFrame.id, includeScreenshot: true },
    });
    assert.ok(!movedCtxResp.result?.isError, 'get_design_context on moved node failed');
    const movedCtx = JSON.parse(movedCtxResp.result.content[0].text);
    assert.equal(movedCtx.screenId, newScreen.id);

    const undoRes = await svcWarm.undoEdit();
    assert.equal(undoRes.changed, true);
    const oldScreenAfterUndo = await svcWarm.getScreenBundle(targetScreen.id, { scale: 1 });
    assert.ok(
      oldScreenAfterUndo.hitBoxes.some((b) => b.id === subFrame.id),
      'Undo should restore moved component back to source screen'
    );

    const redoRes = await svcWarm.redoEdit();
    assert.equal(redoRes.changed, true);
    const newScreenAfterRedo = await svcWarm.getScreenBundle(newScreen.id, { scale: 1 });
    assert.ok(
      newScreenAfterRedo.hitBoxes.some((b) => b.id === subFrame.id),
      'Redo should re-apply moved component into new screen'
    );
    console.log('[smoke] PASS Draw Screen, cross-screen component move/reparent, Undo/Redo, and live MCP sync');

    // 9. Verify SVG export, Design Tokens CSS/JSON, Assets manifest, and Font Status MCP tools
    const svgResp = await rpcCall(server.mcpUrl, 11, 'tools/call', {
      name: 'get_svg',
      arguments: { nodeId: subFrame.id },
    });
    assert.ok(!svgResp.result?.isError, `get_svg failed: ${JSON.stringify(svgResp)}`);
    const svgText = svgResp.result.content.find((c) => c.type === 'text' && c.text.includes('<svg'))?.text || '';
    assert.ok(svgText.includes('<svg') && svgText.includes('</svg>'), 'Expected valid SVG markup');

    const tokensCssResp = await rpcCall(server.mcpUrl, 12, 'tools/call', {
      name: 'export_tokens',
      arguments: { nodeId: targetScreen.id, format: 'css' },
    });
    assert.ok(!tokensCssResp.result?.isError, 'export_tokens css failed');
    assert.ok(tokensCssResp.result.content[0].text.includes(':root {'), 'Expected CSS :root variables block');

    const assetsResp = await rpcCall(server.mcpUrl, 13, 'tools/call', {
      name: 'get_assets',
      arguments: { nodeId: targetScreen.id },
    });
    assert.ok(!assetsResp.result?.isError, 'get_assets failed');
    const assetsJson = JSON.parse(assetsResp.result.content[0].text);
    assert.ok(typeof assetsJson.totalDocumentImages === 'number');

    const fontStatusResp = await rpcCall(server.mcpUrl, 14, 'tools/call', {
      name: 'get_font_status',
      arguments: { nodeId: targetScreen.id },
    });
    assert.ok(!fontStatusResp.result?.isError, 'get_font_status failed');
    const fontStatusJson = JSON.parse(fontStatusResp.result.content[0].text);
    assert.ok(fontStatusJson.totalTextNodes >= 1, 'Expected text nodes in font status');
    console.log(
      `[smoke] PASS get_svg (${svgText.length} chars), export_tokens, get_assets (${assetsJson.imagesCount} imgs, ${assetsJson.vectorCandidatesCount} vectors), get_font_status (${fontStatusJson.localFamiliesIndexed} local font families)`
    );

    // 10. Verify WebGL2 renderer scene payload & ESM / CanvasKit WASM HTTP endpoints
    const scenePayload = await svcWarm.getScreenScenePayload(newScreen.id, { includeHitBoxes: true });
    assert.equal(scenePayload.screenId, newScreen.id);
    assert.ok(scenePayload.scene?.nodes?.length >= 2, 'Expected serialized SceneGraph nodes for GL canvas');
    assert.ok(
      scenePayload.hitBoxes.some((b) => b.id === subFrame.id),
      'Expected moved component inside GL scene payload'
    );

    const entryRes = await fetch(`${server.baseUrl}/renderer-esm/entry.js`);
    assert.equal(entryRes.status, 200, 'Expected 200 on /renderer-esm/entry.js');
    const entryJs = await entryRes.text();
    assert.ok(entryJs.includes('SkiaRenderer') && entryJs.includes('getCanvasKit'));

    const modMatch = entryJs.match(/\/renderer-esm\/mod\?file=[^"']+/);
    assert.ok(modMatch, 'Expected rewritten /renderer-esm/mod URL in entry.js');
    const modRes = await fetch(`${server.baseUrl}${modMatch[0]}`);
    assert.equal(modRes.status, 200, 'Expected 200 on /renderer-esm/mod');

    const wasmRes = await fetch(`${server.baseUrl}/renderer-esm/canvaskit.wasm`);
    assert.equal(wasmRes.status, 200, 'Expected 200 on /renderer-esm/canvaskit.wasm');
    const wasmBytes = new Uint8Array(await wasmRes.arrayBuffer());
    assert.deepEqual([...wasmBytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], 'Expected valid WASM magic bytes');

    const fontCatalog = await svcWarm.getHostFontCatalog();
    assert.ok(Array.isArray(fontCatalog), 'Expected host font catalog array');
    console.log(
      `[smoke] PASS WebGL2 scene payload (${scenePayload.scene.nodes.length} nodes), ESM module server & canvaskit.wasm (${Math.round(wasmBytes.byteLength / 1024)} KB)`
    );

    // 11. Battle tests: path traversal guard, empty created screen SVG/tokens, multi-hop child move, undo selection prune, & MCP concurrency
    const trav1 = await fetch(`${server.baseUrl}/renderer-esm/mod?file=${encodeURIComponent('/etc/passwd')}`);
    assert.equal(trav1.status, 404, 'Path traversal outside node_modules must return 404');
    const trav2 = await fetch(`${server.baseUrl}/renderer-esm/mod?file=${encodeURIComponent(path.join(process.cwd(), 'package.json'))}`);
    assert.equal(trav2.status, 404, 'Root package.json outside node_modules must return 404');

    const { screen: emptyScreen } = await svcWarm.createScreen({
      name: 'Battle_Empty_Screen',
      x: 3400,
      y: 0,
      width: 320,
      height: 640,
    });
    const emptySvg = await svcWarm.getNodeSvg(emptyScreen.id);
    assert.ok(emptySvg.svg.includes('<svg'), 'Expected SVG export on empty created screen');
    const emptyTokens = await svcWarm.exportTokens({ nodeId: emptyScreen.id, format: 'css' });
    assert.ok(emptyTokens.css.includes(':root {'), 'Expected CSS tokens on empty created screen');

    // Move nested child out of already-moved parent subFrame (multi-hop cross-screen reparenting)
    const nestedInsideSub = newScreenAfterRedo.hitBoxes.find((b) => b.id !== newScreen.id && b.id !== subFrame.id);
    if (nestedInsideSub) {
      await svcWarm.moveNode({
        nodeId: nestedInsideSub.id,
        targetParentId: emptyScreen.id,
        targetScreenId: emptyScreen.id,
        x: 16,
        y: 20,
      });
      const emptyPayload = await svcWarm.getScreenScenePayload(emptyScreen.id, { includeHitBoxes: true });
      assert.ok(
        emptyPayload.hitBoxes.some((b) => b.id === nestedInsideSub.id),
        'Multi-hop child moved out of grafted parent must appear in destination screen'
      );
      const sourcePayloadAfterHop = await svcWarm.getScreenScenePayload(newScreen.id, { includeHitBoxes: true });
      assert.ok(
        !sourcePayloadAfterHop.hitBoxes.some((b) => b.id === nestedInsideSub.id),
        'Multi-hop child must be pruned from intermediate moved parent screen'
      );
      await svcWarm.undoEdit(); // undo multi-hop move
    }

    // Undo creation of emptyScreen and verify stale selection is pruned cleanly
    const undoCreate = await svcWarm.undoEdit();
    assert.equal(undoCreate.changed, true);
    assert.ok(
      !undoCreate.selection.selectedNodeIds.includes(emptyScreen.id),
      'Undo of createScreen must prune deleted screen ID from active selection'
    );

    // Parallel MCP HTTP JSON-RPC concurrency burst
    const parallelCalls = await Promise.all([
      rpcCall(server.mcpUrl, 21, 'tools/call', { name: 'get_svg', arguments: { nodeId: subFrame.id } }),
      rpcCall(server.mcpUrl, 22, 'tools/call', { name: 'export_tokens', arguments: { nodeId: targetScreen.id, format: 'css' } }),
      rpcCall(server.mcpUrl, 23, 'tools/call', { name: 'get_assets', arguments: { nodeId: targetScreen.id } }),
      rpcCall(server.mcpUrl, 24, 'tools/call', { name: 'get_font_status', arguments: { nodeId: targetScreen.id } }),
      rpcCall(server.mcpUrl, 25, 'tools/call', { name: 'get_design_context', arguments: { nodeId: subFrame.id } }),
      rpcCall(server.mcpUrl, 26, 'tools/call', { name: 'get_screenshot', arguments: { nodeId: targetScreen.id } }),
    ]);
    for (const r of parallelCalls) {
      assert.ok(!r.error && !r.result?.isError, `Parallel MCP call failed: ${JSON.stringify(r)}`);
    }
    console.log('[smoke] PASS Battle tests: path guard, empty screen export, multi-hop move, undo selection prune, & 6x parallel MCP calls');

    console.log(`[smoke] PASS MCP HTTP JSON-RPC (${toolNames.length} tools), image screenshots, and warm lazy context`);
    console.log('[smoke] ALL CHECKS PASSED');
  } finally {
    svc1?.shutdown();
    svcWarm?.shutdown();
    if (server) await server.close().catch(() => {});
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
