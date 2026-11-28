import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const targets = [
  resolve('node_modules/@open-pencil/core/dist/canvas/fills/paint.js'),
  resolve('node_modules/@open-pencil/core/dist/canvas/fills.js'),
  resolve('node_modules/@open-pencil/core/src/canvas/fills.ts')
]

for (const file of targets) {
  if (!existsSync(file)) continue
  const src = readFileSync(file, 'utf8')
  let updated = src

  if (updated.includes('if (!shader) return')) {
    console.log(`[patch-openpencil] Already guarded: ${file}`)
    continue
  }

  // Guard CanvasKit shader.delete() when MakeLinearGradient / MakeRadialGradient returns null (e.g. 0-size line/frame)
  const jsPattern = /const setShader = \(shader\) => \{\s*try \{\s*paint\.setShader\(shader\);\s*\} finally \{\s*shader\.delete\(\);\s*\}\s*\};/
  const jsReplacement = `const setShader = (shader) => {\n\t\tif (!shader) return;\n\t\ttry {\n\t\t\tpaint.setShader(shader);\n\t\t} finally {\n\t\t\tshader.delete();\n\t\t}\n\t};`

  if (jsPattern.test(updated)) {
    updated = updated.replace(jsPattern, jsReplacement)
  } else if (updated.includes('shader.delete()') && !updated.includes('if (!shader) return')) {
    updated = updated.replace('shader.delete()', 'shader?.delete()')
  }

  if (updated !== src) {
    writeFileSync(file, updated, 'utf8')
    console.log(`[patch-openpencil] Patched null-shader guard in ${file}`)
  }
}
