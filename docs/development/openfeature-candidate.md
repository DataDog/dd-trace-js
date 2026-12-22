# OpenFeature SDK Validation

## Published SDK

The vendor dependencies include the released building blocks. Install the locked root dependencies, then run
the normal vendor build with the repository's pinned Bun version:

```sh
bun install --frozen-lockfile
cd vendor
bun install --config=../bunfig.toml --frozen-lockfile
cd ..
npm run test:openfeature
npm run test:integration:openfeature
npm pack --pack-destination /path/to/local-artifacts
```

The vendor install runs its build automatically and removes local candidate bundles and provenance metadata.
Use this published-dependency path for release validation. The public intake scenario below can also verify
an independently installed tracer tarball.

## Local SDK Candidate

Use this development path to test unreleased building blocks through the tracer's actual vendored entrypoints.
It does not change dependency pins or lockfiles. Do not publish an artifact built this way.

1. Build `@datadog/flagging-core` and `@datadog/openfeature-node-server` in an `openfeature-js-client` checkout,
    following that repository's build instructions.
2. Install this repository's locked root and vendor dependencies with its pinned Bun version.
3. Build the candidate bundles:

```sh
node scripts/prepare-openfeature-candidate.js --sdk-path /path/to/openfeature-js-client
npm run test:openfeature
npm run test:integration:openfeature -- --grep 'building blocks through the public'
npm pack --ignore-scripts --pack-destination /path/to/local-artifacts
```

The script rebuilds only the two generated OpenFeature vendor bundles and copies their declarations. Other
vendor bundles are retained. `vendor/dist/@datadog/openfeature-node-server/local-candidate.js` records the SDK
revision, dirty-worktree status, package versions, and bundle hashes. This metadata is included in a packed tracer.
The SDK checkout path is not included. Rebuild both SDK packages before rerunning this script after SDK changes.

Use `--ignore-scripts` when packing this development candidate: the normal prepare script reinstalls and rebuilds
the published vendor dependencies, which would replace the candidate. This is not the release packaging workflow.

Install the resulting tracer tarball in the dogfooding application instead of installing standalone SDK tarballs.
The tracer loads its vendored SDK, not a sibling `@datadog/openfeature-node-server` installation. Use the public
`dd-trace/openfeature/rules-based` imports described in [the API guide](../API.md#feature-flag-core-provider).

To exercise the intake scenario against an independently installed tarball, set `DD_TRACE_PACKAGE_PATH` to its
installed `node_modules/dd-trace` directory and run:

```sh
node integration-tests/openfeature/app/building-blocks.js
```

That scenario uses a local HTTP receiver, no credentials, and the public provider and tracking APIs. It checks
offline readiness, ten local evaluations, one deduplicated exposure, evaluation delivery, and token exclusion.

After candidate testing, rebuild normally from the published vendor pins before packaging a release artifact.
