# Benchmarks

GitLab CI configuration for the benchmarks that run on the
[Benchmarking Platform](https://datadoghq.atlassian.net/wiki/spaces/APMINT/pages/2419261562/Benchmarking+Platform).

## Layout

- `gitlab-ci.yml`: sirun microbenchmarks.
    - `benchmark` runs them via `bp-runner`, splitting across Node major versions and groups,
      then analyzes and converts results.
    - `benchmark-serverless` triggers a downstream pipeline in `serverless-tools`.
    - `benchmark-serverless-pr-performance` starts optional, asynchronous Lambda PR measurements.
      It forwards the commit and branch; serverless-tools resolves the PR through GitHub.
      Its failures do not block the PR, and existing regression checks keep their failure policy.
    - `benchmarks-pr-comment` posts the results as a PR comment.
    - `check-big-regressions` fails on regressions above the threshold defined on
      `bp-runner.fail-on-regression.yml`.
- `bp-runner.yml`: defines the `Run benchmarks` and `Analyze results` steps, run against
  `benchmark/sirun`.
- `container/`: base CI image for the benchmark jobs, built by `build-benchmark-ci-images`.
  See [Benchmark CI image](#benchmark-ci-image).
- `node-express-realworld-parallel` and `node-hapi-redis-parallel` stages: included in the root
  `.gitlab-ci.yml` from
  [apm-sdks-benchmarks](https://github.com/DataDog/apm-sdks-benchmarks/tree/main/.gitlab).
    - Change them there.
- `speedlab-*` jobs in the `benchmarks` stage: Speedlab macrobenchmarks included in the root
  `.gitlab-ci.yml`. See [Macrobenchmarks: Speedlab](#macrobenchmarks-speedlab).

## Macrobenchmarks: Speedlab

The root `.gitlab-ci.yml` includes the Speedlab macrobenchmark jobs from
[`DataDog/apm-reliability/speedlab`](https://gitlab.ddbuild.io/DataDog/apm-reliability/speedlab)
in the `benchmarks` stage, next to the `node-express-realworld-parallel` and
`node-hapi-redis-parallel` suites. They measure this pipeline's commit: each benchmark job
builds the workload against `CI_COMMIT_SHA` on its own EC2 host, and its convert job turns the
results into Benchmarking Platform format.

| Include | Workload |
| --- | --- |
| `ci-sdk-node-express-realworld.yml` | Express RealWorld app backed by Postgres, against a no-tracer baseline |
| `ci-sdk-node-hapi-redis.yml` | Hapi app backed by Redis, against a no-tracer baseline, runtime metrics on and off |

The jobs are allowed to fail. Setting `SPEEDLAB_RUN=true` on a pipeline starts them;
`SPEEDLAB_RUN_JOBS`, a job-name regex, limits that to matching jobs and leaves the others
manual. The `workflow:rules` in `.gitlab-ci.yml` set these variables per pipeline:

| Pipeline | Benchmark jobs started |
| --- | --- |
| `master`, daily schedule (02:30 UTC) | all |
| `vX.Y.Z-proposal` branches | all |
| `master`, any other pipeline (e.g. push) | `speedlab-node-express-realworld` |
| PRs and other branches, merge queue, `v*.x`, tags | none (manual) |

Convert jobs run after their benchmark job succeeds. Speedlab commits no thresholds for these
suites, so there is no check job.

To start them on another pipeline, run it with the pipeline variable `SPEEDLAB_RUN=true`,
optionally with `SPEEDLAB_RUN_JOBS=/regex/` to start only the matching jobs. Pipeline variables
take precedence over the `workflow:rules` ones; on `master`, such a pipeline still gets the
`SPEEDLAB_RUN_JOBS` subset above unless it also sets `SPEEDLAB_RUN_JOBS=/.*/`.

Suites and conditions are maintained in Speedlab; see its `docs/sdk-ci.md`.

## Merge queue

Merge queue runs (`mq-working-branch-master-*`) apply the same regression check as the queued PR,
on top of the latest `master`.

- `.benchmarks` sets `BASELINE_BRANCH: master`, which bp-runner uses as the `run_microbenchmarks`
  baseline branch. Without it, bp-runner finds the baseline by looking up the branch's PR, and
  merge queue branches have none, so the run has no baseline. The baseline is now the merge-base
  with `master`.
- `check-big-regressions` honors the queued PR's `performance/ignore-performance-regression`
  label. `github-should-ignore-regression` falls back to the PR in `DDCI_PULL_REQUEST_NUMBER` (the
  queued PR) when the branch has no PR. This needs `BP_TOOLS_REF` at or after
  benchmarking-platform-tools #399 (one-request PR lookup) and #401 (the fallback).
- `benchmarks-pr-comment` doesn't run, since there is no PR to comment on and its PR lookup would
  repeat the same search.

When several PRs are queued together, the baseline is still `master`, so the run also measures
the PRs ahead of it, and only the last PR's label applies.

## Benchmark CI image

`build-benchmark-ci-images` runs in every pipeline. It hashes `container/` and builds
`registry.ddbuild.io/ci/benchmarking-platform:dd-trace-js-<hash>` only when that tag is
missing; otherwise it reuses the image. Either way it tags the image
`dd-trace-js-$CI_PIPELINE_ID`, which the benchmark and reporting jobs run on
(`MICROBENCHMARKS_CI_IMAGE`). Nothing needs repinning: a change under `container/` gets
a new image in its own pipeline.

The Benchmarking Platform tools (bp-runner, benchmark-analyzer, github-tools) are
installed from the commit in `BP_TOOLS_REF` (`container/install-base-deps.sh`). It must
include benchmarking-platform-tools #453: older `bp-install` ignores the pin. Bumps
arrive as a PR from the `campaigner/bump-benchmarking-platform-tools` branch, opened
when benchmarking-platform-tools merges to main; a later merge updates the same PR.
Review and merge it like any other PR once its benchmarks pass. To make a fix, push to
a separate branch: the campaign overwrites its own.

## Marking a benchmark as flaky

Add it to `FLAKY_BENCHMARKS_REGEX` in `.benchmarks` (the shared template in `gitlab-ci.yml`).

The benchmark still runs and reports, but doesn't fail performance quality gates:
`check-big-regressions` (percentage-based) and the `*-check-slo-breaches` jobs of the
apm-sdks-benchmarks suites (SLO-based).

- The regex matches anywhere in the scenario name.
    - `debugger-line-probe-with-snapshot` quarantines every variant of that scenario.
    - Anchor with `^...$` to target one scenario.

```yaml
FLAKY_BENCHMARKS_REGEX: "debugger-line-probe-with-snapshot|^debugger-enabled-but-breakpoint-not-hit-24$"
```

Open a ticket to fix or remove it. See
[Flaky Benchmarks Monitoring](https://datadoghq.atlassian.net/wiki/spaces/APMINT/pages/7223313012/Flaky+Benchmarks+Monitoring).

## Asynchronous Lambda PR measurements

`benchmark-serverless-pr-performance` starts a separate serverless-tools pipeline
with `PR_BENCHMARK_ENABLED` and `PR_BENCHMARK_ONLY` set to `"true"`. The trigger has
no `strategy`, so it finishes after dispatch, and `allow_failure: true` keeps a
failed dispatch from failing PR checks. The downstream lookup/build/publish job is
also allowed to fail. Results are collected by the deployed Lambda pool afterward.

Codesync creates `push` pipelines for this mirror. The job runs on non-default
branch pushes, forwarding `CI_COMMIT_SHA` and `CI_COMMIT_BRANCH` for GitHub API
lookup. It also passes `UPSTREAM_GITHUB_SOURCE_REPOSITORY=DataDog/dd-trace-js`, so
the lookup accepts only PRs whose source branch is in that repository, excluding
fork PRs. Every subsequent mirrored branch push can dispatch another measurement.

Default-branch, tag, external-PR, native GitLab MR, scheduled, manual, and
`graphite-base/*` pipelines do not launch this job. Selecting only push pipelines
avoids dispatching twice if an external-PR integration is enabled later. No PR
number is hardcoded or inferred from a GitLab MR IID. Pushes without a matching
open PR skip downstream before building; ambiguous matches and API errors remain
visible in the optional downstream job. Opening a PR without a new codesync push
pipeline does not itself dispatch a benchmark; a subsequent push can do so.

`SLS_PR_BENCHMARK_CI_BRANCH` selects the serverless-tools branch/tag for this feature
and defaults to its `main` branch. Merge the downstream publisher before enabling
this trigger. `SLS_CI_BRANCH` independently selects the version for existing
regression tests. The jobs avoid automatic interruption once started, but this
remains best-effort measurement: failed or cancelled jobs can miss commits.
