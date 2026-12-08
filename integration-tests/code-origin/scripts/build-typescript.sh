#!/usr/bin/env sh

BUN=./node_modules/.bin/bun
MINIMUM_RELEASE_AGE=$("$BUN" -p "require('./bunfig.toml').install.minimumReleaseAge")
"$BUN" x --minimum-release-age "$MINIMUM_RELEASE_AGE" --package=typescript \
  tsc --sourceMap integration-tests/code-origin/typescript.ts
