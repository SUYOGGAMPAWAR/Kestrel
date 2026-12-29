#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS_DIR="$DATA_DIR/applications"
ICONS_DIR="$DATA_DIR/icons/hicolor/scalable/apps"
BIN_DIR="$HOME/.local/bin"

mkdir -p "$APPS_DIR" "$ICONS_DIR" "$BIN_DIR"

rm -f "$APPS_DIR/dev.mausbot.Desktop.desktop" "$APPS_DIR/dev.kestrel.Desktop.desktop"
cp "$APP_DIR/assets/kestrel.svg" "$ICONS_DIR/dev.kestryn.Desktop.svg"
cp "$APP_DIR/assets/kestrel.svg" "$ICONS_DIR/kestryn.svg"

cat > "$APPS_DIR/dev.kestryn.Desktop.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Kestryn
GenericName=Multi-Agent AI Workspace
Comment=Local-first multi-agent desktop workstation with smart routing, debate rooms, and built-in CLI
Exec=$APP_DIR/bin/mausbot-desktop
Icon=dev.kestryn.Desktop
Terminal=false
Categories=Development;Utility;
Keywords=AI;Agent;CLI;Terminal;LLM;Kestryn;
StartupNotify=true
StartupWMClass=dev.kestryn.Desktop
EOF

chmod +x "$APP_DIR/bin/mausbot-desktop" "$APP_DIR/bin/mausbot.js" "$APP_DIR/src/desktop/mausbot_app.py"
ln -sf "$APP_DIR/bin/mausbot.js" "$BIN_DIR/kestryn"
ln -sf "$APP_DIR/bin/mausbot.js" "$BIN_DIR/kestrel"
ln -sf "$APP_DIR/bin/mausbot.js" "$BIN_DIR/mausbot"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk4-update-icon-cache >/dev/null 2>&1; then
  gtk4-update-icon-cache -f -t "$DATA_DIR/icons/hicolor" >/dev/null 2>&1 || true
elif command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$DATA_DIR/icons/hicolor" >/dev/null 2>&1 || true
fi

echo "Installed Kestryn desktop entry: $APPS_DIR/dev.kestryn.Desktop.desktop"
echo "Installed Kestryn icon: $ICONS_DIR/dev.kestryn.Desktop.svg"
echo "Linked CLI commands: $BIN_DIR/kestryn (with aliases kestrel, mausbot)"
