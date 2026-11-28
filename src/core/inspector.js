/**
 * Convert normalized Figma color { r, g, b, a } (0..1 floats) to #RRGGBB or #RRGGBBAA hex.
 */
export function colorToHex(color, opacityMultiplier = 1) {
  if (!color || typeof color !== 'object') return null;
  const r = Math.max(0, Math.min(255, Math.round((color.r ?? 0) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((color.g ?? 0) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((color.b ?? 0) * 255)));
  const a = Math.max(0, Math.min(1, (color.a ?? 1) * opacityMultiplier));
  const hex2 = (n) => n.toString(16).padStart(2, '0').toUpperCase();
  if (a < 0.999) {
    return `#${hex2(r)}${hex2(g)}${hex2(b)}${hex2(Math.round(a * 255))}`;
  }
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

export function colorToCss(color, opacityMultiplier = 1) {
  if (!color || typeof color !== 'object') return null;
  const r = Math.max(0, Math.min(255, Math.round((color.r ?? 0) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((color.g ?? 0) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((color.b ?? 0) * 255)));
  const a = Number(((color.a ?? 1) * opacityMultiplier).toFixed(3));
  if (a >= 0.999) return colorToHex(color, 1);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function sourceIdOf(graph, graphNodeId) {
  const node = graph.getNode(graphNodeId);
  if (!node) return graphNodeId;
  return node.source?.id || node.id;
}

export function normalizePaint(paint, assetUrlBuilder) {
  if (!paint || typeof paint !== 'object') return null;
  const base = {
    type: paint.type || 'SOLID',
    visible: paint.visible !== false,
    opacity: paint.opacity ?? 1,
  };
  if (paint.type === 'SOLID' && paint.color) {
    base.hex = colorToHex(paint.color, base.opacity);
    base.css = colorToCss(paint.color, base.opacity);
  } else if (paint.type?.startsWith('GRADIENT_') && Array.isArray(paint.gradientStops)) {
    base.stops = paint.gradientStops.map((stop) => ({
      position: Number((stop.position ?? 0).toFixed(4)),
      hex: colorToHex(stop.color),
      css: colorToCss(stop.color),
    }));
  } else if (paint.type === 'IMAGE') {
    const hash = paint.imageHash || paint.image?.hash || null;
    if (hash) {
      base.imageHash = hash;
      if (assetUrlBuilder) base.assetUrl = assetUrlBuilder(hash);
    }
    base.scaleMode = paint.imageScaleMode || 'FILL';
  }
  return base;
}

function formatTextLength(len) {
  if (!len) return null;
  if (typeof len === 'number') return `${len}px`;
  if (len.unit === 'PERCENT') return `${Math.round(len.value * 10) / 10}%`;
  return `${Math.round(len.value * 100) / 100}px`;
}

/**
 * Generate clean CSS declaration string for a SceneNode.
 */
export function computeNodeCss(node, assetUrlBuilder) {
  if (!node) return '';
  const lines = [];

  lines.push(`width: ${Math.round(node.width * 100) / 100}px;`);
  lines.push(`height: ${Math.round(node.height * 100) / 100}px;`);

  if (node.layoutMode && node.layoutMode !== 'NONE') {
    if (node.layoutMode === 'GRID') {
      lines.push('display: grid;');
      if (node.gridColumnGap) lines.push(`column-gap: ${node.gridColumnGap}px;`);
      if (node.gridRowGap) lines.push(`row-gap: ${node.gridRowGap}px;`);
    } else {
      lines.push('display: flex;');
      lines.push(`flex-direction: ${node.layoutMode === 'HORIZONTAL' ? 'row' : 'column'};`);
      if (node.layoutWrap === 'WRAP') lines.push('flex-wrap: wrap;');
      const alignMap = {
        MIN: 'flex-start',
        CENTER: 'center',
        MAX: 'flex-end',
        SPACE_BETWEEN: 'space-between',
        STRETCH: 'stretch',
        BASELINE: 'baseline',
      };
      if (node.primaryAxisAlign && alignMap[node.primaryAxisAlign]) {
        lines.push(`justify-content: ${alignMap[node.primaryAxisAlign]};`);
      }
      if (node.counterAxisAlign && alignMap[node.counterAxisAlign]) {
        lines.push(`align-items: ${alignMap[node.counterAxisAlign]};`);
      }
      if (node.itemSpacing) lines.push(`gap: ${node.itemSpacing}px;`);
    }
    const p = [node.paddingTop || 0, node.paddingRight || 0, node.paddingBottom || 0, node.paddingLeft || 0];
    if (p.some((v) => v !== 0)) {
      lines.push(`padding: ${p.join('px ')}px;`);
    }
  }

  const visibleFills = (node.fills || []).filter((f) => f.visible !== false);
  if (node.type === 'TEXT') {
    if (node.fontFamily) lines.push(`font-family: "${node.fontFamily}", sans-serif;`);
    if (node.fontSize) lines.push(`font-size: ${node.fontSize}px;`);
    if (node.fontWeight) lines.push(`font-weight: ${node.fontWeight};`);
    if (node.italic) lines.push('font-style: italic;');
    const lh = formatTextLength(node.lineHeight);
    if (lh) lines.push(`line-height: ${lh};`);
    if (node.letterSpacing?.value) lines.push(`letter-spacing: ${formatTextLength(node.letterSpacing)};`);
    if (node.textAlignHorizontal && node.textAlignHorizontal !== 'LEFT') {
      lines.push(`text-align: ${node.textAlignHorizontal.toLowerCase()};`);
    }
    if (visibleFills[0]?.color) {
      lines.push(`color: ${colorToCss(visibleFills[0].color, visibleFills[0].opacity ?? 1)};`);
    }
  } else if (visibleFills.length > 0) {
    const first = visibleFills[0];
    if (first.type === 'SOLID' && first.color) {
      lines.push(`background: ${colorToCss(first.color, first.opacity ?? 1)};`);
    } else if (first.type === 'GRADIENT_LINEAR' && first.gradientStops?.length) {
      const stops = first.gradientStops
        .map((s) => `${colorToCss(s.color)} ${Math.round((s.position ?? 0) * 100)}%`)
        .join(', ');
      lines.push(`background: linear-gradient(90deg, ${stops});`);
    } else if (first.type === 'IMAGE') {
      const hash = first.imageHash;
      const url = assetUrlBuilder && hash ? assetUrlBuilder(hash) : `asset://${hash || 'image'}`;
      lines.push(`background-image: url("${url}");`);
      lines.push(`background-size: ${first.imageScaleMode === 'FIT' ? 'contain' : 'cover'};`);
    }
  }

  if (node.independentCorners) {
    const r = [node.topLeftRadius || 0, node.topRightRadius || 0, node.bottomRightRadius || 0, node.bottomLeftRadius || 0];
    if (r.some((v) => v > 0)) lines.push(`border-radius: ${r.join('px ')}px;`);
  } else if (node.cornerRadius > 0) {
    lines.push(`border-radius: ${Math.round(node.cornerRadius * 100) / 100}px;`);
  }

  const visibleStrokes = (node.strokes || []).filter((s) => s.visible !== false);
  if (visibleStrokes.length > 0 && visibleStrokes[0].color) {
    const st = visibleStrokes[0];
    const weight = st.weight ?? node.strokeWeight ?? 1;
    lines.push(`border: ${weight}px solid ${colorToCss(st.color, st.opacity ?? 1)};`);
  }

  const shadows = (node.effects || []).filter((e) => e.visible !== false && (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'));
  if (shadows.length > 0) {
    const shadowParts = shadows.map((s) => {
      const inset = s.type === 'INNER_SHADOW' ? 'inset ' : '';
      return `${inset}${s.offset?.x || 0}px ${s.offset?.y || 0}px ${s.radius || 0}px ${s.spread || 0}px ${colorToCss(s.color)}`;
    });
    lines.push(`box-shadow: ${shadowParts.join(', ')};`);
  }

  const blur = (node.effects || []).find((e) => e.visible !== false && e.type === 'LAYER_BLUR');
  if (blur) lines.push(`filter: blur(${blur.radius || 0}px);`);
  const bgBlur = (node.effects || []).find((e) => e.visible !== false && e.type === 'BACKGROUND_BLUR');
  if (bgBlur) lines.push(`backdrop-filter: blur(${bgBlur.radius || 0}px);`);

  if (typeof node.opacity === 'number' && node.opacity < 0.999) {
    lines.push(`opacity: ${Number(node.opacity.toFixed(3))};`);
  }
  if (node.clipsContent) lines.push('overflow: hidden;');

  return lines.join('\n');
}

/**
 * Inspect a materialized SceneNode into a clean, agent- & UI-ready structured payload.
 */
export function inspectSceneNode(graph, graphNodeId, assetUrlBuilder) {
  const node = graph.getNode(graphNodeId);
  if (!node) return null;

  const abs = graph.getAbsoluteBounds(graphNodeId);
  const fills = (node.fills || []).map((f) => normalizePaint(f, assetUrlBuilder)).filter(Boolean);
  const strokes = (node.strokes || []).map((s) => ({
    ...normalizePaint(s, assetUrlBuilder),
    weight: s.weight ?? node.strokeWeight ?? 1,
    align: s.align ?? node.strokeAlign ?? 'INSIDE',
  }));
  const effects = (node.effects || []).map((e) => ({
    type: e.type,
    visible: e.visible !== false,
    colorHex: colorToHex(e.color),
    offset: e.offset || { x: 0, y: 0 },
    radius: e.radius || 0,
    spread: e.spread || 0,
  }));

  const boundVariables = {};
  if (node.boundVariables && typeof node.boundVariables === 'object') {
    for (const [field, varId] of Object.entries(node.boundVariables)) {
      const variable = graph.variables?.get(varId);
      const collection = variable ? graph.variableCollections?.get(variable.collectionId) : null;
      boundVariables[field] = {
        id: varId,
        name: variable?.name || varId,
        collection: collection?.name || null,
        type: variable?.type || null,
        resolved: graph.resolveVariableForNode ? graph.resolveVariableForNode(graphNodeId, varId) : undefined,
      };
    }
  }

  const assets = new Map();
  const collectAssets = (id, depth = 0) => {
    const n = graph.getNode(id);
    if (!n || n.visible === false || depth > 25) return;
    for (const f of [...(n.fills || []), ...(n.strokes || [])]) {
      const hash = f?.imageHash;
      if (hash && !assets.has(hash)) {
        assets.set(hash, {
          hash,
          nodeName: n.name,
          nodeId: sourceIdOf(graph, id),
          url: assetUrlBuilder ? assetUrlBuilder(hash) : null,
        });
      }
    }
    for (const cid of n.childIds || []) collectAssets(cid, depth + 1);
  };
  collectAssets(graphNodeId);

  const result = {
    id: sourceIdOf(graph, graphNodeId),
    graphId: graphNodeId,
    name: node.name,
    type: node.type,
    visible: node.visible !== false,
    locked: Boolean(node.locked),
    opacity: node.opacity ?? 1,
    clipsContent: Boolean(node.clipsContent),
    bounds: {
      x: Math.round(node.x * 100) / 100,
      y: Math.round(node.y * 100) / 100,
      width: Math.round(node.width * 100) / 100,
      height: Math.round(node.height * 100) / 100,
      rotation: node.rotation || 0,
      absolute: {
        x: Math.round(abs.x * 100) / 100,
        y: Math.round(abs.y * 100) / 100,
        width: Math.round(abs.width * 100) / 100,
        height: Math.round(abs.height * 100) / 100,
      },
    },
    corners: {
      cornerRadius: node.cornerRadius || 0,
      independentCorners: Boolean(node.independentCorners),
      topLeft: node.topLeftRadius || 0,
      topRight: node.topRightRadius || 0,
      bottomRight: node.bottomRightRadius || 0,
      bottomLeft: node.bottomLeftRadius || 0,
    },
    layout: node.layoutMode && node.layoutMode !== 'NONE'
      ? {
          mode: node.layoutMode,
          wrap: node.layoutWrap || 'NO_WRAP',
          primaryAxisAlign: node.primaryAxisAlign,
          counterAxisAlign: node.counterAxisAlign,
          primaryAxisSizing: node.primaryAxisSizing,
          counterAxisSizing: node.counterAxisSizing,
          itemSpacing: node.itemSpacing || 0,
          counterAxisSpacing: node.counterAxisSpacing ?? null,
          padding: {
            top: node.paddingTop || 0,
            right: node.paddingRight || 0,
            bottom: node.paddingBottom || 0,
            left: node.paddingLeft || 0,
          },
        }
      : null,
    fills,
    strokes,
    effects,
    typography: node.type === 'TEXT'
      ? {
          text: node.text || '',
          fontFamily: node.fontFamily || '',
          fontSize: node.fontSize || 14,
          fontWeight: node.fontWeight || 400,
          italic: Boolean(node.italic),
          fontStyle: node.fontStyle || null,
          lineHeight: node.lineHeight || null,
          letterSpacing: node.letterSpacing || null,
          textAlignHorizontal: node.textAlignHorizontal,
          textAlignVertical: node.textAlignVertical,
          textCase: node.textCase,
          textDecoration: node.textDecoration,
        }
      : null,
    boundVariables,
    assets: [...assets.values()],
    css: computeNodeCss(node, assetUrlBuilder),
    children: (node.childIds || []).map((cid) => {
      const c = graph.getNode(cid);
      if (!c) return null;
      return {
        id: sourceIdOf(graph, cid),
        graphId: cid,
        name: c.name,
        type: c.type,
        visible: c.visible !== false,
        width: Math.round(c.width * 100) / 100,
        height: Math.round(c.height * 100) / 100,
        text: c.type === 'TEXT' ? (c.text || '').slice(0, 120) : undefined,
      };
    }).filter(Boolean),
  };

  return result;
}

/**
 * Aggregate colors, typography styles, spacing tokens, variables, and image assets
 * used within a subtree (great for get_variable_defs & inspector token tabs).
 */
export function collectSubtreeTokens(graph, rootGraphId, assetUrlBuilder) {
  const colorCounts = new Map();
  const textStyles = new Map();
  const gaps = new Set();
  const radii = new Set();
  const variables = new Map();
  const assets = new Map();

  const visit = (id, depth = 0) => {
    const node = graph.getNode(id);
    if (!node || node.visible === false || depth > 40) return;

    for (const fill of node.fills || []) {
      if (fill.visible === false) continue;
      if (fill.type === 'SOLID' && fill.color) {
        const hex = colorToHex(fill.color, fill.opacity ?? 1);
        if (hex) colorCounts.set(hex, (colorCounts.get(hex) || 0) + 1);
      } else if (fill.type === 'IMAGE' && fill.imageHash && !assets.has(fill.imageHash)) {
        assets.set(fill.imageHash, {
          hash: fill.imageHash,
          url: assetUrlBuilder ? assetUrlBuilder(fill.imageHash) : null,
          nodeName: node.name,
        });
      }
    }

    for (const stroke of node.strokes || []) {
      if (stroke.visible === false) continue;
      if (stroke.type === 'SOLID' && stroke.color) {
        const hex = colorToHex(stroke.color, stroke.opacity ?? 1);
        if (hex) colorCounts.set(hex, (colorCounts.get(hex) || 0) + 1);
      }
    }

    if (node.type === 'TEXT' && node.fontFamily) {
      const key = `${node.fontFamily}/${node.fontWeight}/${node.fontSize}`;
      if (!textStyles.has(key)) {
        textStyles.set(key, {
          fontFamily: node.fontFamily,
          fontWeight: node.fontWeight,
          fontSize: node.fontSize,
          lineHeight: node.lineHeight,
          count: 0,
        });
      }
      textStyles.get(key).count += 1;
    }

    if (node.itemSpacing > 0) gaps.add(Math.round(node.itemSpacing));
    if (node.cornerRadius > 0) radii.add(Math.round(node.cornerRadius));

    if (node.boundVariables) {
      for (const [field, varId] of Object.entries(node.boundVariables)) {
        if (!variables.has(varId)) {
          const v = graph.variables?.get(varId);
          if (v) {
            const c = graph.variableCollections?.get(v.collectionId);
            variables.set(varId, {
              id: varId,
              name: v.name,
              type: v.type,
              collection: c?.name || null,
              valuesByMode: v.valuesByMode,
              usedOnFields: [field],
            });
          }
        } else {
          const existing = variables.get(varId);
          if (!existing.usedOnFields.includes(field)) existing.usedOnFields.push(field);
        }
      }
    }

    for (const cid of node.childIds || []) visit(cid, depth + 1);
  };

  visit(rootGraphId);

  return {
    colors: [...colorCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 32)
      .map(([hex, count]) => ({ hex, count })),
    typography: [...textStyles.values()].sort((a, b) => b.count - a.count).slice(0, 24),
    spacing: [...gaps].sort((a, b) => a - b),
    radii: [...radii].sort((a, b) => a - b),
    variables: [...variables.values()],
    assets: [...assets.values()],
  };
}

/**
 * Produce a Figma MCP `get_metadata`-style compact XML outline from any materialized node.
 */
export function buildNodeMetadataXml(graph, rootGraphId, maxDepth = 4) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const lines = [];
  const walk = (id, depth) => {
    const node = graph.getNode(id);
    if (!node || node.visible === false) return;
    const indent = '  '.repeat(depth);
    const sid = sourceIdOf(graph, id);
    const attrs = [
      `id="${esc(sid)}"`,
      `name="${esc(node.name)}"`,
      `x="${Math.round(node.x)}"`,
      `y="${Math.round(node.y)}"`,
      `width="${Math.round(node.width)}"`,
      `height="${Math.round(node.height)}"`,
    ];
    if (node.type === 'TEXT' && node.text) {
      attrs.push(`text="${esc(node.text.replace(/\s+/g, ' ').slice(0, 80))}"`);
    }
    const children = node.childIds || [];
    if (children.length === 0 || depth >= maxDepth) {
      if (children.length > 0 && depth >= maxDepth) {
        attrs.push(`childCount="${children.length}"`);
      }
      lines.push(`${indent}<${node.type} ${attrs.join(' ')} />`);
      return;
    }
    lines.push(`${indent}<${node.type} ${attrs.join(' ')}>`);
    for (const cid of children) walk(cid, depth + 1);
    lines.push(`${indent}</${node.type}>`);
  };

  walk(rootGraphId, 0);
  return lines.join('\n');
}
