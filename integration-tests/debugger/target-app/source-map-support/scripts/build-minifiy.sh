#!/usr/bin/env sh

BUN=./node_modules/.bin/bun
MINIMUM_RELEASE_AGE=$("$BUN" -p "require('./bunfig.toml').install.minimumReleaseAge")
"$BUN" x --minimum-release-age "$MINIMUM_RELEASE_AGE" \
  uglify-js integration-tests/debugger/target-app/source-map-support/minify.js \
  -o integration-tests/debugger/target-app/source-map-support/minify.min.js \
  --v8 \
  --source-map url=minify.min.js.map
