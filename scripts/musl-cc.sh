#!/usr/bin/env bash
set -euo pipefail

SYSROOT="${FIGLENS_MUSL_SYSROOT:-${HOME}/.local/share/figlens-rust-sysroot}"
exec clang --target=x86_64-linux-musl \
  --sysroot="${SYSROOT}" \
  -isystem "${SYSROOT}/musl/include" \
  "$@"
