#!/usr/bin/env sh

set -e

./node_modules/.bin/bun x uglify-js@3.19.3 \
  integration-tests/debugger/target-app/source-map-support/minify.js \
  -o integration-tests/debugger/target-app/source-map-support/minify.min.js \
  --v8 \
  --source-map url=minify.min.js.map
