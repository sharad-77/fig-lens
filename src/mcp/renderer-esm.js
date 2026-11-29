import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as acornParse } from 'acorn';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');

const moduleTextCache = new Map();
const pkgJsonCache = new Map();

function readJsonCached(filePath) {
  if (pkgJsonCache.has(filePath)) return pkgJsonCache.get(filePath);
  let parsed = null;
  try {
    if (fs.existsSync(filePath)) {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    parsed = null;
  }
  pkgJsonCache.set(filePath, parsed);
  return parsed;
}

function findNearestPackageJson(fromDir) {
  let dir = path.resolve(fromDir);
  while (true) {
    const candidate = path.join(dir, 'package.json');
    const pkg = readJsonCached(candidate);
    if (pkg) return { dir, pkg };
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function pickConditionTarget(entry, wildcardMatch = null) {
  if (typeof entry === 'string') {
    return wildcardMatch != null ? entry.replace(/\*/g, wildcardMatch) : entry;
  }
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const picked = pickConditionTarget(item, wildcardMatch);
      if (picked) return picked;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    const order = ['browser', 'import', 'module', 'default'];
    for (const cond of order) {
      if (cond in entry) {
        const picked = pickConditionTarget(entry[cond], wildcardMatch);
        if (picked) return picked;
      }
    }
    for (const [k, v] of Object.entries(entry)) {
      if (k === 'types' || k === 'require' || k === 'node' || k === 'bun') continue;
      const picked = pickConditionTarget(v, wildcardMatch);
      if (picked) return picked;
    }
  }
  return null;
}

function resolveExportsSubpath(exportsField, subpath) {
  if (!exportsField) return null;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? pickConditionTarget(exportsField) : null;
  }
  if (typeof exportsField !== 'object') return null;

  const keys = Object.keys(exportsField);
  const isConditionalRoot = keys.length > 0 && !keys[0].startsWith('.');
  if (isConditionalRoot) {
    return subpath === '.' ? pickConditionTarget(exportsField) : null;
  }

  if (subpath in exportsField) {
    return pickConditionTarget(exportsField[subpath]);
  }

  // Wildcard matching e.g. "./dist/*"
  for (const key of keys) {
    const starIdx = key.indexOf('*');
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
      const target = pickConditionTarget(exportsField[key], matched);
      if (target) return target;
    }
  }
  return null;
}

function resolveExistingFile(candidatePath) {
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
    return candidatePath;
  }
  for (const ext of ['.js', '.mjs', '.cjs', '.json']) {
    if (fs.existsSync(candidatePath + ext) && fs.statSync(candidatePath + ext).isFile()) {
      return candidatePath + ext;
    }
  }
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isDirectory()) {
    for (const idx of ['index.js', 'index.mjs', 'index.cjs']) {
      const idxPath = path.join(candidatePath, idx);
      if (fs.existsSync(idxPath) && fs.statSync(idxPath).isFile()) return idxPath;
    }
  }
  return null;
}

function parseBarePackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2) return null;
    const pkgName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join('/');
    return { pkgName, subpath: rest ? `./${rest}` : '.' };
  }
  const slash = spec.indexOf('/');
  if (slash === -1) return { pkgName: spec, subpath: '.' };
  return { pkgName: spec.slice(0, slash), subpath: `./${spec.slice(slash + 1)}` };
}

export function resolveModuleSpecifier(specifier, parentFile) {
  if (!specifier || typeof specifier !== 'string') return null;
  if (specifier.startsWith('node:') || specifier === 'module' || specifier === 'fs' || specifier === 'path' || specifier === 'url') {
    return { kind: 'node-stub', specifier };
  }

  const baseDir = parentFile ? path.dirname(parentFile) : APP_ROOT;

  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
    const candidate = specifier.startsWith('/')
      ? path.resolve(APP_ROOT, `.${specifier}`)
      : path.resolve(baseDir, specifier);
    const resolved = resolveExistingFile(candidate);
    if (!resolved) {
      throw new Error(`Cannot resolve relative import "${specifier}" from "${parentFile}"`);
    }
    return { kind: 'file', filePath: resolved };
  }

  if (specifier.startsWith('#')) {
    const nearest = findNearestPackageJson(baseDir);
    if (nearest?.pkg?.imports) {
      const target = resolveExportsSubpath(nearest.pkg.imports, specifier);
      if (target) {
        const resolved = resolveExistingFile(path.resolve(nearest.dir, target));
        if (resolved) return { kind: 'file', filePath: resolved };
      }
    }
    throw new Error(`Cannot resolve package import "${specifier}" from "${parentFile}"`);
  }

  const parsed = parseBarePackageName(specifier);
  if (!parsed) throw new Error(`Invalid package specifier "${specifier}"`);

  let dir = baseDir;
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', parsed.pkgName);
    const pkg = readJsonCached(path.join(pkgDir, 'package.json'));
    if (pkg) {
      if (pkg.exports) {
        const target = resolveExportsSubpath(pkg.exports, parsed.subpath);
        if (target) {
          const resolved = resolveExistingFile(path.resolve(pkgDir, target));
          if (resolved) return { kind: 'file', filePath: resolved };
        }
      }
      if (parsed.subpath === '.') {
        const entry = pkg.module || pkg.browser || pkg.main || 'index.js';
        if (typeof entry === 'string') {
          const resolved = resolveExistingFile(path.resolve(pkgDir, entry));
          if (resolved) return { kind: 'file', filePath: resolved };
        }
      } else {
        const resolved = resolveExistingFile(path.resolve(pkgDir, parsed.subpath));
        if (resolved) return { kind: 'file', filePath: resolved };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(`Cannot find package "${specifier}" from "${parentFile}"`);
}

function walkAstForImports(ast, replacements, parentFile) {
  let hasEsmSyntax = false;

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration' ||
      node.type === 'ExportDefaultDeclaration'
    ) {
      hasEsmSyntax = true;
    }
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration' ||
        node.type === 'ImportExpression') &&
      node.source &&
      node.source.type === 'Literal' &&
      typeof node.source.value === 'string'
    ) {
      const target = resolveModuleSpecifier(node.source.value, parentFile);
      const url =
        target.kind === 'node-stub'
          ? '/renderer-esm/node-stub'
          : `/renderer-esm/mod?file=${encodeURIComponent(target.filePath)}`;
      replacements.push({
        start: node.source.start,
        end: node.source.end,
        text: JSON.stringify(url),
      });
    }
    for (const k of Object.keys(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'type') continue;
      visit(node[k]);
    }
  };

  visit(ast);
  return { hasEsmSyntax };
}

function bundleCommonJsAsEsm(entryFilePath) {
  const modules = [];
  const indexByFile = new Map();

  const collect = (filePath) => {
    const abs = path.resolve(filePath);
    if (indexByFile.has(abs)) return indexByFile.get(abs);
    const id = modules.length;
    indexByFile.set(abs, id);
    const slot = { id, filePath: abs, code: '', deps: {} };
    modules.push(slot);

    const raw = fs.readFileSync(abs, 'utf8');
    const reqRegex = /\brequire\(\s*(['"])([^'"]+)\1\s*\)/g;
    let match;
    while ((match = reqRegex.exec(raw)) !== null) {
      const spec = match[2];
      try {
        const res = resolveModuleSpecifier(spec, abs);
        if (res && res.kind === 'file') {
          slot.deps[spec] = collect(res.filePath);
        }
      } catch {
        // Ignore unreferenced optional require
      }
    }
    slot.code = raw;
    return id;
  };

  collect(entryFilePath);

  const entries = modules.map((m) => {
    const depMap = JSON.stringify(m.deps);
    return `${m.id}: [function(require, module, exports) {\n${m.code}\n}, ${depMap}]`;
  });

  return [
    `const __cjsModules = {\n${entries.join(',\n')}\n};`,
    `const __cjsCache = {};`,
    `function __cjsRequire(id) {`,
    `  if (__cjsCache[id]) return __cjsCache[id].exports;`,
    `  const entry = __cjsModules[id];`,
    `  if (!entry) return {};`,
    `  const module = { exports: {} };`,
    `  __cjsCache[id] = module;`,
    `  const [fn, depMap] = entry;`,
    `  fn(function(spec) {`,
    `    const depId = depMap[spec];`,
    `    return depId === undefined ? {} : __cjsRequire(depId);`,
    `  }, module, module.exports);`,
    `  return module.exports;`,
    `}`,
    `const __exported = __cjsRequire(0);`,
    `export default __exported;`,
  ].join('\n');
}

export function transformModuleFileForBrowser(filePath) {
  const abs = path.resolve(filePath);
  if (moduleTextCache.has(abs)) return moduleTextCache.get(abs);

  const allowedRoot = path.join(APP_ROOT, 'node_modules');
  const resolvedReal = fs.realpathSync(abs);
  const allowedReal = fs.realpathSync(allowedRoot);
  if (resolvedReal !== allowedReal && !resolvedReal.startsWith(allowedReal + path.sep)) {
    throw new Error(`Forbidden ESM path outside node_modules: ${abs}`);
  }

  if (abs.endsWith('.json')) {
    const rawJson = fs.readFileSync(abs, 'utf8');
    const out = `export default ${rawJson};`;
    moduleTextCache.set(abs, out);
    return out;
  }

  const raw = fs.readFileSync(abs, 'utf8');
  let ast;
  try {
    ast = acornParse(raw, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  } catch {
    const out = bundleCommonJsAsEsm(abs);
    moduleTextCache.set(abs, out);
    return out;
  }
  const replacements = [];
  const { hasEsmSyntax } = walkAstForImports(ast, replacements, abs);

  let transformed;
  if (!hasEsmSyntax && (raw.includes('module.exports') || raw.includes('exports.') || raw.includes('require('))) {
    transformed = bundleCommonJsAsEsm(abs);
  } else {
    replacements.sort((a, b) => b.start - a.start);
    transformed = raw;
    for (const rep of replacements) {
      transformed = transformed.slice(0, rep.start) + rep.text + transformed.slice(rep.end);
    }
  }

  moduleTextCache.set(abs, transformed);
  return transformed;
}

export function buildRendererEntryModule() {
  const specs = {
    canvaskit: resolveModuleSpecifier('@open-pencil/core/canvaskit', path.join(APP_ROOT, 'package.json')).filePath,
    canvas: resolveModuleSpecifier('@open-pencil/core/canvas', path.join(APP_ROOT, 'package.json')).filePath,
    text: resolveModuleSpecifier('@open-pencil/core/text', path.join(APP_ROOT, 'package.json')).filePath,
    sceneGraph: resolveModuleSpecifier('@open-pencil/scene-graph', path.join(APP_ROOT, 'package.json')).filePath,
  };

  return [
    `export { getCanvasKit, setCanvasKitLocator } from ${JSON.stringify(`/renderer-esm/mod?file=${encodeURIComponent(specs.canvaskit)}`)};`,
    `export { SkiaRenderer } from ${JSON.stringify(`/renderer-esm/mod?file=${encodeURIComponent(specs.canvas)}`)};`,
    `export { fontManager, prepareGraphFonts } from ${JSON.stringify(`/renderer-esm/mod?file=${encodeURIComponent(specs.text)}`)};`,
    `export { SceneGraph } from ${JSON.stringify(`/renderer-esm/mod?file=${encodeURIComponent(specs.sceneGraph)}`)};`,
  ].join('\n');
}

export function getCanvasKitWasmPath() {
  const res = resolveModuleSpecifier('@open-pencil/canvaskit/dist/canvaskit.wasm', path.join(APP_ROOT, 'package.json'));
  return res?.filePath || path.join(APP_ROOT, 'node_modules', '@open-pencil', 'canvaskit', 'dist', 'canvaskit.wasm');
}
