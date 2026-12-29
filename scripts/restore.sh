#!/usr/bin/env bash
set -euo pipefail
ARCHIVE="${1:-}"
DEST_PARENT="$(dirname "${2:-${KESTREL_HOME:-$HOME/.kestrel}}")"
if [ -z "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ]; then
  echo "Usage: $0 <backup.tar.gz> [target_dir]" >&2
  exit 1
fi
tar -tzf "$ARCHIVE" >/dev/null
mkdir -p "$DEST_PARENT"
tar -xzf "$ARCHIVE" -C "$DEST_PARENT"
echo "Restored archive into $DEST_PARENT"
