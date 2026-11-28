#!/usr/bin/env bash
set -euo pipefail

# Per-user Linux installer for FigLens AppImage (Ubuntu 20.04/22.04/24.04+ and Manjaro/Arch).
# Installs to ~/Applications/FigLens.AppImage, registers desktop entry + icon + ~/.local/bin/fig-lens,
# and configures Agy MCP if the `agy` CLI is present (disable with --no-mcp).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_APPIMAGE=""
CONFIGURE_MCP=1

for arg in "$@"; do
  case "${arg}" in
    --no-mcp) CONFIGURE_MCP=0 ;;
    *.AppImage) SOURCE_APPIMAGE="${arg}" ;;
  esac
done

if [[ -z "${SOURCE_APPIMAGE}" ]]; then
  if [[ -f "${ROOT_DIR}/dist/FigLens-x86_64.AppImage" ]]; then
    SOURCE_APPIMAGE="${ROOT_DIR}/dist/FigLens-x86_64.AppImage"
  elif [[ -f "./FigLens-x86_64.AppImage" ]]; then
    SOURCE_APPIMAGE="./FigLens-x86_64.AppImage"
  else
    echo "ERROR: Could not find FigLens-x86_64.AppImage. Build it with 'npm run build:appimage' or pass its path." >&2
    exit 1
  fi
fi

APPS_DIR="${HOME}/Applications"
BIN_DIR="${HOME}/.local/bin"
DESKTOP_DIR="${HOME}/.local/share/applications"
ICON_ROOT="${HOME}/.local/share/icons"
ICON_256="${ICON_ROOT}/hicolor/256x256/apps"

TARGET_APPIMAGE="${APPS_DIR}/FigLens.AppImage"
TARGET_BIN="${BIN_DIR}/fig-lens"
TARGET_DESKTOP="${DESKTOP_DIR}/fig-lens.desktop"

mkdir -p "${APPS_DIR}" "${BIN_DIR}" "${DESKTOP_DIR}" "${ICON_256}"

echo "[install] Installing ${SOURCE_APPIMAGE} -> ${TARGET_APPIMAGE}"
cp -f "${SOURCE_APPIMAGE}" "${TARGET_APPIMAGE}"
chmod 0755 "${TARGET_APPIMAGE}"

ln -sf "${TARGET_APPIMAGE}" "${TARGET_BIN}"

if [[ -f "${ROOT_DIR}/resources/icons/fig-lens.png" ]]; then
  cp -f "${ROOT_DIR}/resources/icons/fig-lens.png" "${ICON_ROOT}/fig-lens.png"
  cp -f "${ROOT_DIR}/resources/icons/fig-lens.png" "${ICON_256}/fig-lens.png"
fi

cat > "${TARGET_DESKTOP}" <<EOF
[Desktop Entry]
Name=FigLens
Comment=Fast visual .fig inspector and MCP bridge for huge Figma exports
GenericName=Figma Design Inspector
Exec=${TARGET_APPIMAGE} %U
Icon=${ICON_ROOT}/fig-lens.png
Terminal=false
Type=Application
Categories=Graphics;2DGraphics;
MimeType=application/x-fig;application/x-jam;
StartupNotify=true
StartupWMClass=FigLens
Keywords=figma;fig;mcp;design;inspector;claude;agy;
EOF
chmod 0644 "${TARGET_DESKTOP}"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${DESKTOP_DIR}" || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1 && [[ -d "${ICON_ROOT}/hicolor" ]]; then
  gtk-update-icon-cache -f -t "${ICON_ROOT}/hicolor" >/dev/null 2>&1 || true
fi

if [[ "${CONFIGURE_MCP}" -eq 1 ]] && command -v agy >/dev/null 2>&1; then
  echo "[install] Registering FigLens MCP with Agy CLI..."
  agy mcp add -t stdio fig-lens -- "${TARGET_APPIMAGE}" --mcp-stdio || true
fi

echo "[install] Done!"
echo "  AppImage : ${TARGET_APPIMAGE}"
echo "  CLI      : ${TARGET_BIN}"
echo "  Desktop  : ${TARGET_DESKTOP}"
