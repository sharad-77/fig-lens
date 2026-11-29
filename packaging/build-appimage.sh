#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
BUILD_DIR="${FIGLENS_APPIMAGE_BUILD_DIR:-/tmp/fig-lens-build-$$}"
APP_DIR="${BUILD_DIR}/FigLens.AppDir"
RUNTIME_DIR="${APP_DIR}/usr/lib/fig-lens"
APP_PAYLOAD="${RUNTIME_DIR}/resources/app"
OUT_APPIMAGE="${DIST_DIR}/FigLens-x86_64.AppImage"

APPIMAGETOOL_BIN="${APPIMAGETOOL:-}"
CACHE_TOOL="${XDG_CACHE_HOME:-${HOME}/.cache}/fig-lens/build-tools/appimagetool-x86_64.AppImage"
LOCAL_TOOL="${ROOT_DIR}/build-tools/appimagetool-x86_64.AppImage"

if [[ -z "${APPIMAGETOOL_BIN}" ]]; then
  if command -v appimagetool >/dev/null 2>&1; then
    APPIMAGETOOL_BIN="$(command -v appimagetool)"
  elif [[ -x "${LOCAL_TOOL}" ]]; then
    APPIMAGETOOL_BIN="${LOCAL_TOOL}"
  elif [[ -x "${CACHE_TOOL}" ]]; then
    APPIMAGETOOL_BIN="${CACHE_TOOL}"
  elif command -v curl >/dev/null 2>&1; then
    echo "[build-appimage] Downloading appimagetool-x86_64.AppImage into ${LOCAL_TOOL}..."
    mkdir -p "$(dirname "${LOCAL_TOOL}")"
    curl -fL --retry 3 \
      "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage" \
      -o "${LOCAL_TOOL}"
    chmod +x "${LOCAL_TOOL}"
    APPIMAGETOOL_BIN="${LOCAL_TOOL}"
  else
    echo "ERROR: appimagetool not found. Install appimagetool or set APPIMAGETOOL=/path/to/appimagetool-x86_64.AppImage" >&2
    exit 1
  fi
fi

if [[ ! -d "${ROOT_DIR}/node_modules/electron/dist" ]]; then
  echo "ERROR: Electron dist missing. Run npm install first." >&2
  exit 1
fi

echo "[build-appimage] Applying OpenPencil runtime safety patch..."
node "${ROOT_DIR}/scripts/patch-openpencil.mjs"

if [[ ! -f "${ROOT_DIR}/resources/icons/fig-lens.png" ]] && command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -w 256 -h 256 "${ROOT_DIR}/resources/icons/fig-lens.svg" -o "${ROOT_DIR}/resources/icons/fig-lens.png"
fi

echo "[build-appimage] Preparing clean AppDir at ${APP_DIR}..."
rm -rf "${BUILD_DIR}"
mkdir -p "${DIST_DIR}" "${RUNTIME_DIR}" "${APP_PAYLOAD}" \
  "${APP_DIR}/usr/share/applications" \
  "${APP_DIR}/usr/share/icons/hicolor/256x256/apps"

echo "[build-appimage] Copying prebuilt Electron runtime (GLIBC_2.25 baseline)..."
cp -a "${ROOT_DIR}/node_modules/electron/dist/." "${RUNTIME_DIR}/"
rm -rf "${RUNTIME_DIR}/resources/default_app.asar"

echo "[build-appimage] Copying FigLens application files..."
cp "${ROOT_DIR}/package.json" "${APP_PAYLOAD}/package.json"
cp -a "${ROOT_DIR}/src" "${APP_PAYLOAD}/"
cp -a "${ROOT_DIR}/scripts" "${APP_PAYLOAD}/"
cp -a "${ROOT_DIR}/resources" "${APP_PAYLOAD}/"

echo "[build-appimage] Copying production node_modules (excluding electron duplicate & sourcemaps)..."
mkdir -p "${APP_PAYLOAD}/node_modules"
if command -v rsync >/dev/null 2>&1; then
  rsync -a \
    --exclude='/electron' \
    --exclude='.cache' \
    --exclude='*.map' \
    "${ROOT_DIR}/node_modules/" "${APP_PAYLOAD}/node_modules/"
else
  cp -a "${ROOT_DIR}/node_modules/." "${APP_PAYLOAD}/node_modules/"
  rm -rf "${APP_PAYLOAD}/node_modules/electron" "${APP_PAYLOAD}/node_modules/.cache"
  find "${APP_PAYLOAD}/node_modules" -type f -name '*.map' -delete
fi

# Strip chromium default_app if present and unused debug locale packs except en-US
if [[ -d "${RUNTIME_DIR}/locales" ]]; then
  find "${RUNTIME_DIR}/locales" -type f -name '*.pak' ! -name 'en-US.pak' -delete || true
fi

echo "[build-appimage] Installing desktop entry, icons, and cross-distro AppRun..."
tr -d '\r' < "${ROOT_DIR}/packaging/fig-lens.desktop" > "${APP_DIR}/fig-lens.desktop"
cp "${APP_DIR}/fig-lens.desktop" "${APP_DIR}/usr/share/applications/fig-lens.desktop"
cp "${ROOT_DIR}/resources/icons/fig-lens.png" "${APP_DIR}/fig-lens.png"
cp "${ROOT_DIR}/resources/icons/fig-lens.png" "${APP_DIR}/.DirIcon"
cp "${ROOT_DIR}/resources/icons/fig-lens.png" "${APP_DIR}/usr/share/icons/hicolor/256x256/apps/fig-lens.png"

cat > "${APP_DIR}/AppRun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

HERE="$(dirname "$(readlink -f "${0}")")"
RUNTIME_DIR="${HERE}/usr/lib/fig-lens"
BIN="${RUNTIME_DIR}/electron"
APP_ENTRY="${RUNTIME_DIR}/resources/app/src/main/main.js"

# Fast-path headless stdio MCP bridge (never touches Chromium or X11 display)
for arg in "$@"; do
  if [[ "${arg}" == "--mcp-stdio" ]]; then
    export ELECTRON_RUN_AS_NODE=1
    exec "${BIN}" --max-old-space-size=6144 "${RUNTIME_DIR}/resources/app/src/mcp/stdio-bin.js" "$@"
  fi
done

export LD_LIBRARY_PATH="${RUNTIME_DIR}:${LD_LIBRARY_PATH:-}"
unset ELECTRON_RUN_AS_NODE
exec "${BIN}" --no-sandbox --disable-dev-shm-usage --ozone-platform-hint=auto --class=FigLens "${RUNTIME_DIR}/resources/app" "$@"
EOF
chmod 0755 "${APP_DIR}/AppRun"

echo "[build-appimage] Building AppImage via ${APPIMAGETOOL_BIN}..."
rm -f "${OUT_APPIMAGE}"
ARCH=x86_64 "${APPIMAGETOOL_BIN}" --appimage-extract-and-run --no-appstream "${APP_DIR}" "${OUT_APPIMAGE}"
chmod 0755 "${OUT_APPIMAGE}"

echo "[build-appimage] Cleaning intermediate AppDir..."
rm -rf "${BUILD_DIR}"

ls -lh "${OUT_APPIMAGE}"
echo "[build-appimage] Built: ${OUT_APPIMAGE}"
