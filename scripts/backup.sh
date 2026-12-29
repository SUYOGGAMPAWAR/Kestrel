#!/usr/bin/env bash
set -euo pipefail
SRC_DIR="${1:-${KESTREL_HOME:-$HOME/.kestrel}}"
OUT_FILE="${2:-kestryn-backup-$(date +%Y%m%d-%H%M%S).tar.gz}"
if [ ! -d "$SRC_DIR" ]; then
  echo "Source directory not found: $SRC_DIR" >&2
  exit 1
fi
tar -czf "$OUT_FILE" -C "$(dirname "$SRC_DIR")" "$(basename "$SRC_DIR")"
echo "Backup written to $OUT_FILE"
