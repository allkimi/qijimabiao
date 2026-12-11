#!/usr/bin/env bash
# 把根目录的 index.html 同步到 worker/public/，部署前跑一次
set -e
cd "$(dirname "$0")"
mkdir -p public
cp ../index.html public/index.html
echo "worker/public/index.html $(wc -c < public/index.html) bytes"
