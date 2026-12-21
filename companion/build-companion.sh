#!/usr/bin/env bash
# 一键编译原生 macOS 双态悬浮陪伴精灵 -> dist/RayaCompanion.app
set -euo pipefail

COMPANION_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RAYA_ROOT="$(cd "$COMPANION_DIR/.." && pwd)"
APP_DIR="$RAYA_ROOT/dist/RayaCompanion.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RES_ASSETS_DIR="$APP_DIR/Contents/Resources/assets"
SRC_FILE="$COMPANION_DIR/RayaCompanion.swift"
ASSETS_SRC="$COMPANION_DIR/assets"

REQUIRED_ASSETS=(
  "raya_dock_resting.png"
  "raya_dock_blink.png"
  "raya_edge_peeking.png"
  "raya_edge_blink.png"
)

for img in "${REQUIRED_ASSETS[@]}"; do
  if [ ! -f "$ASSETS_SRC/$img" ]; then
    echo "[build-companion] ERROR: 缺少必需透明素材 $ASSETS_SRC/$img" >&2
    exit 1
  fi
done

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[build-companion] ERROR: 未找到 swiftc，请安装 Xcode Command Line Tools" >&2
  exit 1
fi

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RES_ASSETS_DIR"

SRC_FILES=(
  "$COMPANION_DIR/Models.swift"
  "$COMPANION_DIR/NotchGeometry.swift"
  "$COMPANION_DIR/IslandPanelController.swift"
  "$COMPANION_DIR/NudgeCard.swift"
  "$COMPANION_DIR/RayaClient.swift"
  "$COMPANION_DIR/RayaCompanion.swift"
)

echo "[build-companion] 编译原生 Swift 顶部灵动岛与陪伴精灵 ..."
swiftc \
  -O \
  -swift-version 5 \
  -framework Cocoa \
  -framework WebKit \
  -o "$MACOS_DIR/RayaCompanion" \
  "${SRC_FILES[@]}"

for img in "${REQUIRED_ASSETS[@]}"; do
  cp "$ASSETS_SRC/$img" "$RES_ASSETS_DIR/$img"
done

cat > "$APP_DIR/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>RayaCompanion</string>
  <key>CFBundleIdentifier</key>
  <string>ai.raya.companion</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>RayaCompanion</string>
  <key>CFBundleDisplayName</key>
  <string>Raya 灵动岛与陪伴精灵</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>4.0.0</string>
  <key>CFBundleVersion</key>
  <string>400</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

chmod +x "$MACOS_DIR/RayaCompanion"
echo "[build-companion] PASS: 已生成 $APP_DIR"
ls -lh "$MACOS_DIR/RayaCompanion" "$RES_ASSETS_DIR"
