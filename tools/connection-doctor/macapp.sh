#!/usr/bin/env bash
# Builds the universal ChatGoose Doctor.app for macOS 13 and newer and packs it.
# Runs on a Mac; build the page first (ui/). The signature is ad hoc: Apple has not
# seen the program, so a person allows it by hand once.
#
#   EDGE=198.51.100.10 TAGS=production,noawg,nofx ./macapp.sh 1.1.0 /tmp/ChatGoose-Doctor-v1.1.0-mac.zip
set -euo pipefail
version=${1:?version, e.g. 1.1.0}
zip=${2:?path of the archive}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version: $version" >&2; exit 1; }
[[ $zip == /* ]] || zip=$PWD/$zip
cd "$(dirname "$0")"
[[ -f internal/ui/dist/index.html ]] || { echo "build the page first: pnpm --dir ui build" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/ChatGoose Doctor.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/icon.iconset"

# Without these flags the C parts are built for the system of this very Mac.
export CGO_ENABLED=1 GOOS=darwin CGO_CFLAGS="-O2 -mmacosx-version-min=13.0" CGO_LDFLAGS="-mmacosx-version-min=13.0"
for arch in arm64 amd64; do
  GOARCH=$arch go build -trimpath -buildvcs=false -tags "${TAGS:?}" \
    -ldflags "-s -w -X main.version=$version -X main.edgeIPv4=${EDGE:?} -extldflags=-mmacosx-version-min=13.0" -o "$work/$arch" ./cmd/doctor
done
lipo -create -output "$app/Contents/MacOS/ChatGoose-Doctor" "$work/arm64" "$work/amd64"

sed "s/__VERSION__/$version/g" cmd/doctor/macos/Info.plist >"$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
png=cmd/doctor/winres
cp $png/icon16.png "$work/icon.iconset/icon_16x16.png"
cp $png/icon32.png "$work/icon.iconset/icon_16x16@2x.png"
cp $png/icon32.png "$work/icon.iconset/icon_32x32.png"
cp $png/icon64.png "$work/icon.iconset/icon_32x32@2x.png"
cp $png/icon256.png "$work/icon.iconset/icon_128x128@2x.png"
cp $png/icon256.png "$work/icon.iconset/icon_256x256.png"
iconutil -c icns -o "$app/Contents/Resources/icon.icns" "$work/icon.iconset"

codesign --force --deep -s - "$app"
codesign --verify --deep --strict "$app"
rm -f "$zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
