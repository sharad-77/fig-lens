#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CRATE_DIR="${ROOT_DIR}/native/figlens-core"
OUT_DIR="${ROOT_DIR}/resources/bin"
SYSROOT="${FIGLENS_MUSL_SYSROOT:-${HOME}/.local/share/figlens-rust-sysroot}"
REQUIRE_STATIC_MUSL="${FIGLENS_REQUIRE_STATIC_MUSL:-0}"

build_with_rustup_musl() {
  echo "[build-rust] Using rustup x86_64-unknown-linux-musl target..."
  if ! rustup target list --installed | grep -qx "x86_64-unknown-linux-musl"; then
    rustup target add x86_64-unknown-linux-musl
  fi

  if command -v musl-gcc >/dev/null 2>&1; then
    export CC_x86_64_unknown_linux_musl="musl-gcc"
    export AR_x86_64_unknown_linux_musl="${AR_x86_64_unknown_linux_musl:-ar}"
  elif command -v clang >/dev/null 2>&1 && [[ -d "/usr/include/x86_64-linux-musl" ]]; then
    export CC_x86_64_unknown_linux_musl="clang"
    export CFLAGS_x86_64_unknown_linux_musl="--target=x86_64-linux-musl -isystem /usr/include/x86_64-linux-musl"
  elif [[ "${REQUIRE_STATIC_MUSL}" == "1" ]]; then
    echo "ERROR: musl C compiler not found (install 'musl-tools' on Ubuntu/Debian) needed for static zstd-sys." >&2
    exit 1
  fi

  export RUSTFLAGS="-C target-feature=+crt-static ${RUSTFLAGS:-}"
  (
    cd "${CRATE_DIR}"
    cargo build --release --target x86_64-unknown-linux-musl
  )
  BUILT_BIN="${CRATE_DIR}/target/x86_64-unknown-linux-musl/release/figlens-core"
}

build_with_arch_musl_sysroot() {
  if [[ ! -d "${SYSROOT}/lib/rustlib/x86_64-unknown-linux-musl/lib/self-contained" || ! -d "${SYSROOT}/musl/include" ]]; then
    echo "[build-rust] Bootstrapping matching Arch x86_64-unknown-linux-musl sysroot at ${SYSROOT}..."
    TMP_DIR="$(mktemp -d)"
    trap 'rm -rf "${TMP_DIR}"' EXIT
    URLS="$(pacman -Sp rust-musl musl 2>/dev/null || true)"
    RUST_MUSL_URL="$(printf '%s\n' "${URLS}" | grep 'rust-musl-' | head -n1 || true)"
    MUSL_URL="$(printf '%s\n' "${URLS}" | grep '/musl-' | head -n1 || true)"
    if [[ -z "${RUST_MUSL_URL}" || -z "${MUSL_URL}" ]]; then
      echo "ERROR: Could not resolve Arch rust-musl/musl package URLs via pacman -Sp." >&2
      exit 1
    fi
    curl -sSL "${RUST_MUSL_URL}" -o "${TMP_DIR}/rust-musl.pkg.tar.zst"
    curl -sSL "${MUSL_URL}" -o "${TMP_DIR}/musl.pkg.tar.zst"
    tar --zstd -xf "${TMP_DIR}/rust-musl.pkg.tar.zst" -C "${TMP_DIR}"
    tar --zstd -xf "${TMP_DIR}/musl.pkg.tar.zst" -C "${TMP_DIR}"
    mkdir -p "${SYSROOT}/lib/rustlib"
    rm -rf "${SYSROOT}/lib/rustlib/x86_64-unknown-linux-musl" "${SYSROOT}/musl"
    cp -a "${TMP_DIR}/usr/lib/rustlib/x86_64-unknown-linux-musl" "${SYSROOT}/lib/rustlib/"
    cp -a "${TMP_DIR}/usr/lib/musl" "${SYSROOT}/"
    ln -sfn /usr/lib/rustlib/x86_64-unknown-linux-gnu "${SYSROOT}/lib/rustlib/x86_64-unknown-linux-gnu"
  fi

  chmod +x "${ROOT_DIR}/scripts/musl-cc.sh"
  export FIGLENS_MUSL_SYSROOT="${SYSROOT}"
  export CC_x86_64_unknown_linux_musl="${ROOT_DIR}/scripts/musl-cc.sh"
  export AR_x86_64_unknown_linux_musl="llvm-ar"
  export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER="${ROOT_DIR}/scripts/musl-cc.sh"
  export RUSTFLAGS="--sysroot=${SYSROOT} -C linker=rust-lld -C target-feature=+crt-static"

  echo "[build-rust] Compiling static x86_64-unknown-linux-musl release binary..."
  (
    cd "${CRATE_DIR}"
    cargo build --release --target x86_64-unknown-linux-musl
  )
  BUILT_BIN="${CRATE_DIR}/target/x86_64-unknown-linux-musl/release/figlens-core"
}

if command -v rustup >/dev/null 2>&1; then
  build_with_rustup_musl
elif command -v pacman >/dev/null 2>&1 && [[ -d "/usr/lib/rustlib/x86_64-unknown-linux-gnu" ]]; then
  build_with_arch_musl_sysroot
elif [[ "${REQUIRE_STATIC_MUSL}" == "1" ]]; then
  echo "ERROR: Static musl build requires rustup (Ubuntu/Debian + musl-tools) or Arch pacman rust-musl." >&2
  exit 1
else
  echo "[build-rust] Static musl toolchain not found; building native host release binary..."
  (
    cd "${CRATE_DIR}"
    cargo build --release
  )
  BUILT_BIN="${CRATE_DIR}/target/release/figlens-core"
fi

mkdir -p "${OUT_DIR}"
cp "${BUILT_BIN}" "${OUT_DIR}/figlens-core"
chmod +x "${OUT_DIR}/figlens-core"
if command -v strip >/dev/null 2>&1; then
  strip --strip-debug "${OUT_DIR}/figlens-core" || true
fi

echo "[build-rust] Built binary: ${OUT_DIR}/figlens-core"
file "${OUT_DIR}/figlens-core"
(ldd "${OUT_DIR}/figlens-core" 2>&1 || true)
ls -lh "${OUT_DIR}/figlens-core"
