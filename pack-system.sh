#!/bin/sh
set -eu
profile=${1:-debug}
case "$profile" in debug|release) ;; *) exit 2 ;; esac
mkdir -p dist
stage=$(mktemp -d dist/build.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/system/bin"
cp extensions/system/widgets.js "$stage/system/"
target=$(rustc -vV | sed -n 's/^host: //p')
sed "s/^x86_64-unknown-linux-gnu = /$target = /" extensions/system/extension.toml > "$stage/system/extension.toml"
cp "target/$profile/dextop-system" "$stage/system/bin/"
strip "$stage/system/bin/dextop-system"
"target/$profile/dextop" ext pack "$stage/system" "$stage/system.dext"
mv -f "$stage/system.dext" dist/system.dext
