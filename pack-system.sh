#!/bin/sh
set -eu
profile=${1:-debug}
output=dist
target=$(rustc -vV | sed -n 's/^host: //p')
case "$profile" in
    debug|release) ;;
    debian13)
        test "$target" = x86_64-unknown-linux-gnu
        profile=release
        output=dist/debian13/dist
        ;;
    *) exit 2 ;;
esac
mkdir -p "$output"
stage=$(mktemp -d dist/build.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/system/bin"
cp extensions/system/widgets.js "$stage/system/"
sed "s/^x86_64-unknown-linux-gnu = /$target = /" extensions/system/extension.toml > "$stage/system/extension.toml"
cp "target/$profile/dextop-system" "$stage/system/bin/"
strip "$stage/system/bin/dextop-system"
if [ "$output" != dist ]; then
    cp target/release/dextop "$stage/"
    strip "$stage/dextop"
    for elf in "$stage/dextop" "$stage/system/bin/dextop-system"; do
        patchelf --remove-rpath --set-interpreter /lib64/ld-linux-x86-64.so.2 "$elf"
        test -z "$(patchelf --print-rpath "$elf")"
        patchelf --print-needed "$elf" > "$stage/needed"
        if grep -Ev '^(libgcc_s.so.1|libm.so.6|libc.so.6|ld-linux-x86-64.so.2)$' "$stage/needed"; then
            echo "Unexpected dynamic dependency in $elf" >&2
            exit 1
        fi
        readelf -V "$elf" > "$stage/versions"
        highest=$(grep -o 'GLIBC_[0-9.]*' "$stage/versions" | sort -Vu | tail -1)
        echo "$elf requires $highest"
        test "$(printf '%s\n' "$highest" GLIBC_2.41 | sort -V | tail -1)" = GLIBC_2.41
    done
fi
"target/$profile/dextop" ext pack "$stage/system" "$stage/system.dext"
if [ "$output" != dist ]; then
    mv -f "$stage/dextop" dist/debian13/dextop
fi
mv -f "$stage/system.dext" "$output/system.dext"
