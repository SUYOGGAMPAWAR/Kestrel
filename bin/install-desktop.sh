#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/home/suggu/Documents/antigravity/blissful-turing"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
APPS_DIR="$DATA_DIR/applications"
ICONS_DIR="$DATA_DIR/icons/hicolor/scalable/apps"
BIN_DIR="$HOME/.local/bin"

mkdir -p "$APPS_DIR" "$ICONS_DIR" "$BIN_DIR"

rm -f "$APPS_DIR/dev.mausbot.Desktop.desktop"
cp "$APP_DIR/assets/kestrel.svg" "$ICONS_DIR/dev.kestrel.Desktop.svg"
cp "$APP_DIR/assets/kestrel.svg" "$ICONS_DIR/kestrel.svg"

cat > "$APPS_DIR/dev.kestrel.Desktop.desktop" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Kestrel
GenericName=Multi-Agent AI Workspace
Comment=Local-first multi-agent desktop workstation with smart routing, debate rooms, and built-in CLI
Exec=$APP_DIR/bin/mausbot-desktop
Icon=dev.kestrel.Desktop
Terminal=false
Categories=Development;Utility;
Keywords=AI;Agent;CLI;Terminal;LLM;Kestrel;MausBot;
StartupNotify=true
StartupWMClass=dev.kestrel.Desktop
EOF

chmod +x "$APP_DIR/bin/mausbot-desktop" "$APP_DIR/bin/mausbot.js" "$APP_DIR/src/desktop/mausbot_app.py"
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

echo "Installed Kestrel desktop entry: $APPS_DIR/dev.kestrel.Desktop.desktop"
echo "Installed Kestrel icon: $ICONS_DIR/dev.kestrel.Desktop.svg"
echo "Linked CLI commands: $BIN_DIR/kestrel and $BIN_DIR/mausbot"
