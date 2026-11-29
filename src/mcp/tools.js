import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';

function jsonText(value) {
  return { type: 'text', text: JSON.stringify(value, null, 2) };
}

function errorResult(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

async function resolveTargetNodeId(bridge, explicitNodeId) {
  if (explicitNodeId && String(explicitNodeId).trim()) {
    return String(explicitNodeId).trim();
  }
  const selection = await bridge.call('getSelection');
  if (!selection || !selection.filePath) {
    throw new Error('No .fig document is loaded in FigLens yet. Open a .fig file in the FigLens window first.');
  }
  const id = selection.selectedNodeIds?.[0] || selection.screen?.id;
  if (!id) {
    throw new Error('Nothing is currently selected in FigLens. Click an element or screen in FigLens, or pass nodeId.');
  }
  return id;
}

/**
 * Create a Figma-MCP / OpenPencil-compatible McpServer bound to the FigLens worker bridge.
 */
export function createFigLensMcpServer(bridge) {
  const server = new McpServer(
    {
      name: 'fig-lens',
      version: '1.0.0',
    },
    {
      instructions:
        'FigLens inspects massive local .fig files with instant targeted isolation. Call get_selection first when the user asks about what they clicked in FigLens, or use list_screens / find_nodes to locate a specific component/screen, then call get_design_context or get_screenshot on that nodeId.',
    }
  );

  server.registerTool(
    'get_selection',
    {
      title: 'Get Current FigLens Selection',
      description:
        'Returns the currently loaded .fig document summary and the exact node(s)/screen selected in the FigLens desktop UI (IDs, names, bounds, breadcrumbs). Call this first when the user says "this card/section/screen".',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {},
        additionalProperties: false,
      }),
    },
    async () => {
      try {
        const selection = await bridge.call('getSelection');
        return { content: [jsonText(selection)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_design_context',
    {
      title: 'Get Targeted Design Context',
      description:
        'Returns complete implementation context ONLY for the requested nodeId (or current FigLens selection if omitted): component JSX markup, computed CSS, layout/spacing/typography/colors, variable tokens, image asset URLs, and optionally an embedded PNG screenshot.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: {
            type: 'string',
            description: 'Target Figma node ID (e.g. "2026:8076"). Omit to use the currently selected node in FigLens.',
          },
          includeScreenshot: {
            type: 'boolean',
            description: 'Include rendered PNG image block of the target node (default true).',
          },
          includeJsx: {
            type: 'boolean',
            description: 'Include structured JSX component code (default true).',
          },
          includeTokens: {
            type: 'boolean',
            description: 'Include extracted color/typography/spacing/variable tokens (default true).',
          },
          maxJsxChars: {
            type: 'integer',
            description: 'Cap JSX output characters (default 60000).',
          },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, includeScreenshot = true, includeJsx = true, includeTokens = true, maxJsxChars = 60000 } = {}) => {
      try {
        let context;
        let resolvedId;
        if (nodeId && String(nodeId).trim()) {
          resolvedId = String(nodeId).trim();
          context = await bridge.call('getNodeContext', {
            nodeId: resolvedId,
            includeJsx,
            includeTokens,
            includeMetadata: true,
            maxJsxChars,
          });
        } else {
          const selection = await bridge.call('getSelection');
          const selIds = selection?.selectedNodeIds || [];
          resolvedId = selIds[0] || selection?.screen?.id;
          if (!resolvedId) {
            throw new Error('Nothing is currently selected in FigLens. Click an element or screen in FigLens, or pass nodeId.');
          }
          if (selIds.length > 1) {
            context = await bridge.call('getMultiNodeContext', {
              nodeIds: selIds,
              includeJsx,
              includeTokens,
              includeMetadata: false,
              maxJsxChars,
            });
          } else {
            context = await bridge.call('getNodeContext', {
              nodeId: resolvedId,
              includeJsx,
              includeTokens,
              includeMetadata: true,
              maxJsxChars,
            });
          }
        }

        const content = [jsonText(context)];
        if (includeScreenshot) {
          try {
            const shot = await bridge.call('getNodeScreenshot', { nodeId: resolvedId, scale: 1 });
            if (shot?.base64) {
              content.push({
                type: 'image',
                data: shot.base64,
                mimeType: shot.mimeType || 'image/png',
              });
            }
          } catch (shotErr) {
            content.push({
              type: 'text',
              text: `Screenshot warning: ${shotErr instanceof Error ? shotErr.message : String(shotErr)}`,
            });
          }
        }
        return { content };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_screenshot',
    {
      title: 'Render Node Screenshot',
      description: 'Renders and returns a crisp PNG image of a specific node or screen (defaults to current FigLens selection).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
          scale: { type: 'number', description: 'Export scale factor, e.g. 1 or 2 (default 1).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, scale = 1 } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const shot = await bridge.call('getNodeScreenshot', { nodeId: resolvedId, scale });
        return {
          content: [
            jsonText({ nodeId: shot.nodeId, width: shot.width, height: shot.height, scale: shot.scale }),
            {
              type: 'image',
              data: shot.base64,
              mimeType: shot.mimeType || 'image/png',
            },
          ],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_svg',
    {
      title: 'Export Node / Icon as Vector SVG',
      description: 'Exports crisp vector SVG markup for an icon, vector graphic, component, or screen (defaults to current selection).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
          layerIds: { type: 'boolean', description: 'Include layer names as SVG id attributes (default true).' },
          xmlDeclaration: { type: 'boolean', description: 'Include XML header declaration (default false).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, layerIds = true, xmlDeclaration = false } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('getNodeSvg', { nodeId: resolvedId, layerIds, xmlDeclaration });
        return {
          content: [
            jsonText({ nodeId: res.nodeId, name: res.name, width: res.width, height: res.height }),
            { type: 'text', text: res.svg },
          ],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'export_tokens',
    {
      title: 'Export Design Tokens & CSS Variables',
      description: 'Exports design tokens (colors, typography, spacing, radii, and Figma variables) as structured JSON or CSS custom properties.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
          format: { type: 'string', enum: ['json', 'css'], description: 'Output format: "json" or "css" (default "json").' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, format = 'json' } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('exportTokens', { nodeId: resolvedId, format });
        return {
          content: [format === 'css' ? { type: 'text', text: res.css } : jsonText(res)],
        };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_assets',
    {
      title: 'List Embedded Images & Vector Asset Candidates',
      description: 'Lists embedded raster images (hash, mime, byte size, HTTP asset URL) and SVG-exportable vector/icon nodes for a node/screen or the full document.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Target node/screen ID (omit for selection or full document manifest).' },
          includeBase64: { type: 'boolean', description: 'Include base64 image payloads for up to 12 images (default false).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId = null, includeBase64 = false } = {}) => {
      try {
        const res = await bridge.call('getAssets', { nodeId, includeBase64 });
        return { content: [jsonText(res)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_font_status',
    {
      title: 'Inspect Font Resolution & Fallback Status',
      description: 'Reports font families used in a node/screen and how each resolved (local system/org font, web font, saved Figma glyph outlines, or fallback).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('getFontStatus', { nodeId: resolvedId });
        return { content: [jsonText(res)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_node',
    {
      title: 'Inspect Single Node Properties & CSS',
      description: 'Returns exact bounds, layout rules, fills, strokes, effects, typography, bound variables, assets, computed CSS, and immediate children for a node.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const ctx = await bridge.call('getNodeContext', {
          nodeId: resolvedId,
          includeJsx: false,
          includeTokens: false,
          includeMetadata: false,
        });
        return { content: [jsonText(ctx)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_jsx',
    {
      title: 'Get Node JSX Markup',
      description: 'Exports OpenPencil Design-JSX component code ONLY for the specified nodeId (or current selection).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
          depth: { type: 'integer', description: 'Optional max nesting depth.' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, depth } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('getNodeJsx', { nodeId: resolvedId, depth });
        return { content: [{ type: 'text', text: res.jsx }] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_metadata',
    {
      title: 'Get Sparse XML Metadata Outline',
      description: 'Returns compact XML layer hierarchy with node IDs, names, types, positions, and sizes (Figma MCP get_metadata parity).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
          depth: { type: 'integer', description: 'Tree depth limit (default 4).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId, depth = 4 } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('getNodeMetadata', { nodeId: resolvedId, depth });
        return { content: [{ type: 'text', text: res.xml }] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_variable_defs',
    {
      title: 'Get Design Tokens & Variable Definitions',
      description: 'Returns colors, typography styles, spacing gaps, border radii, and Figma variable collections used in the target node/screen.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Figma node ID (omit for current selection).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ nodeId } = {}) => {
      try {
        const resolvedId = await resolveTargetNodeId(bridge, nodeId);
        const res = await bridge.call('getVariableDefs', { nodeId: resolvedId });
        return { content: [jsonText(res)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'find_nodes',
    {
      title: 'Find Nodes Across Indexed .fig',
      description: 'Fast search over the full indexed .fig document by layer name, text content, node ID, or node type.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring to match against name, text content, or node ID.' },
          type: { type: 'string', description: 'Optional node type filter, e.g. TEXT, FRAME, COMPONENT, INSTANCE.' },
          pageId: { type: 'string', description: 'Limit search to one CANVAS page ID.' },
          rootId: { type: 'string', description: 'Limit search to descendants of one node ID.' },
          limit: { type: 'integer', description: 'Max matches to return (default 40, max 200).' },
        },
        additionalProperties: false,
      }),
    },
    async (args = {}) => {
      try {
        const matches = await bridge.call('findNodes', args);
        return { content: [jsonText({ count: matches.length, matches })] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List Document Pages',
      description: 'Lists canvas pages in the open .fig document with node and screen counts.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          includeInternal: { type: 'boolean', description: 'Include Figma internal canvases (default false).' },
        },
        additionalProperties: false,
      }),
    },
    async ({ includeInternal = false } = {}) => {
      try {
        const pages = await bridge.call('listPages', { includeInternal });
        return { content: [jsonText({ pages })] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'list_screens',
    {
      title: 'List Top-Level Screens & Sections',
      description: 'Lists screens/frames on a page without loading the full node tree.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'Filter by page ID.' },
          query: { type: 'string', description: 'Filter screen or section names.' },
          offset: { type: 'integer' },
          limit: { type: 'integer', description: 'Max screens to return (default 100).' },
        },
        additionalProperties: false,
      }),
    },
    async (args = {}) => {
      try {
        const res = await bridge.call('listScreens', args);
        return { content: [jsonText(res)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'get_page_tree',
    {
      title: 'Get Lightweight Layer Tree',
      description: 'Returns a shallow structural tree for a page, screen, or node without materializing CanvasKit.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          rootId: { type: 'string', description: 'Starting node ID (default: active page).' },
          pageId: { type: 'string', description: 'Canvas page ID if rootId omitted.' },
          depth: { type: 'integer', description: 'Levels to expand (default 2, max 8).' },
          maxChildren: { type: 'integer', description: 'Max children per node (default 120).' },
        },
        additionalProperties: false,
      }),
    },
    async (args = {}) => {
      try {
        const tree = await bridge.call('getPageTree', args);
        return { content: [jsonText(tree)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'select_nodes',
    {
      title: 'Select & Focus Nodes in FigLens UI',
      description: 'Highlights and navigates to the given node ID(s) inside the running FigLens desktop viewport.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Node IDs to select in FigLens.',
          },
          screenId: {
            type: 'string',
            description: 'Optional screen ID to focus.',
          },
        },
        required: ['nodeIds'],
        additionalProperties: false,
      }),
    },
    async ({ nodeIds, screenId } = {}) => {
      try {
        const selection = await bridge.call('selectNodes', { nodeIds, screenId });
        return { content: [jsonText(selection)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'create_screen',
    {
      title: 'Create New Screen Frame',
      description: 'Draws/creates a new Screen (FRAME) on the active page at (x, y) with width and height so components can be moved into it.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          pageId: { type: 'string', description: 'Optional page ID (defaults to active page).' },
          name: { type: 'string', description: 'Optional screen name (e.g. "Checkout_Screen").' },
          x: { type: 'number', description: 'World X position on the page (default 0).' },
          y: { type: 'number', description: 'World Y position on the page (default 0).' },
          width: { type: 'number', description: 'Width in px (default 390).' },
          height: { type: 'number', description: 'Height in px (default 844).' },
        },
        additionalProperties: false,
      }),
    },
    async (args = {}) => {
      try {
        const res = await bridge.call('createScreen', args);
        return { content: [jsonText(res.screen)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'move_node',
    {
      title: 'Move / Reparent Component Node',
      description: 'Moves or reparents a component node to another parent container or screen (including newly drawn screens) at local (x, y).',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: 'Component/layer node ID to move.' },
          targetParentId: { type: 'string', description: 'Destination parent container or screen ID.' },
          targetScreenId: { type: 'string', description: 'Destination screen ID (optional if targetParentId is provided).' },
          x: { type: 'number', description: 'New local X coordinate inside targetParentId.' },
          y: { type: 'number', description: 'New local Y coordinate inside targetParentId.' },
        },
        required: ['nodeId'],
        additionalProperties: false,
      }),
    },
    async (args = {}) => {
      try {
        const res = await bridge.call('moveNode', args);
        return { content: [jsonText({ moved: res.moved, nodeId: res.nodeId, targetScreenId: res.targetScreenId, targetParentId: res.targetParentId, x: res.x, y: res.y })] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  server.registerTool(
    'open_file',
    {
      title: 'Open Local .fig File in FigLens',
      description: 'Opens and indexes a local .fig or .jam file inside the running FigLens session and displays it in the GUI window.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: 'Absolute path to a local .fig or .jam file.',
          },
        },
        required: ['filePath'],
        additionalProperties: false,
      }),
    },
    async ({ filePath } = {}) => {
      try {
        const status = await bridge.call('openFile', { filePath });
        return { content: [jsonText(status)] };
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    }
  );

  return server;
}
