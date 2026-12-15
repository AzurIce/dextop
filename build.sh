#!/bin/sh
set -eu
# Nix 编译器与系统动态库混用时，让构建脚本和产物使用编译器对应的 libc。
if [ -z "${RUSTFLAGS:-}" ] && command -v cc >/dev/null; then
    libc=$(cc -print-file-name=libc.so.6)
    case "$libc" in
        /nix/store/*) export RUSTFLAGS="-C link-arg=-Wl,-rpath,${libc%/*}" ;;
    esac
fi
npm ci
npm run build
cargo test --workspace --locked
