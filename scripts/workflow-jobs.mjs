import { decodeRecoveries, RECOVERY_ANNOTATION_COUNT, RECOVERY_CHECK_SUFFIX } from './test-recovery-evidence.mjs'

/**
 * @typedef {{
 *   name: string,
 *   conclusion?: string | null,
 *   started_at?: string | null,
 *   completed_at?: string | null,
 * }} WorkflowStep
 */

/**
 * @typedef {{
 *   name: string,
 *   html_url: string | null,
 *   conclusion?: string | null,
 *   started_at?: string | null,
 *   completed_at?: string | null,
 *   steps?: WorkflowStep[],
 * }} WorkflowJob
 */

/** @typedef {{ id: number, node_id: string, run_attempt?: number }} WorkflowRun */

/**
 * @typedef {{
 *   databaseId?: number,
 *   name: string,
 *   detailsUrl: string | null,
 *   conclusion?: string | null,
 *   startedAt?: string | null,
 *   completedAt?: string | null,
 * }} CheckRun
 */

/**
 * @typedef {{
 *   node?: {
 *     runAttempt: number,
 *     checkSuite: {
 *       checkRuns: {
 *         nodes: CheckRun[],
 *         pageInfo: { hasNextPage: boolean, endCursor?: string | null },
 *       },
 *       recoveryChecks?: {
 *         nodes: Array<{ annotations?: { nodes?: Array<{ message: string }> } }>,
 *       },
 *     },
 *   } | null,
 * }} ChecksResponse
 */

const CHECK_RUNS_QUERY = `
  query WorkflowJobs(
    $id: ID!, $after: String, $filter: CheckRunFilter!, $failedOnly: Boolean!,
    $includeRecoveries: Boolean!, $recoveryCheckName: String
  ) {
    node(id: $id) {
      ... on WorkflowRun {
        runAttempt
        checkSuite {
          checkRuns(first: 100, after: $after, filterBy: $filter) {
            pageInfo { hasNextPage endCursor }
            nodes {
              databaseId @include(if: $failedOnly)
              name
              detailsUrl @skip(if: $failedOnly)
              conclusion @skip(if: $failedOnly)
              startedAt @skip(if: $failedOnly)
              completedAt @skip(if: $failedOnly)
            }
          }
          recoveryChecks: checkRuns(first: 50, filterBy: {
            checkName: $recoveryCheckName, checkType: ALL, conclusions: [SUCCESS]
          }) @include(if: $includeRecoveries) {
            nodes { annotations(last: ${RECOVERY_ANNOTATION_COUNT}) { nodes { message } } }
          }
        }
      }
    }
  }
`

/**
 * @param {Pick<import('octokit').Octokit, 'graphql'>} api
 * @param {WorkflowRun} run
 * @param {string} [recoveryCheckName] Request failed checks and this workflow's recovery check.
 * @yields {{
 *   runAttempt: number,
 *   nodes: CheckRun[],
 *   recoveryChecks?: NonNullable<ChecksResponse['node']>['checkSuite']['recoveryChecks'],
 * }} The checks on the page and optional test recovery evidence.
 */
async function * getCheckRunPages (api, run, recoveryCheckName) {
  const attempt = run.run_attempt ?? 1
  const failedOnly = recoveryCheckName !== undefined
  let after

  for (;;) {
    /** @type {ChecksResponse} */
    let response
    try {
      // eslint-disable-next-line no-await-in-loop -- each page requires the preceding cursor
      response = await api.graphql(CHECK_RUNS_QUERY, {
        id: run.node_id,
        after,
        failedOnly,
        includeRecoveries: failedOnly && after === undefined,
        recoveryCheckName,
        filter: {
          checkType: failedOnly ? 'ALL' : 'LATEST',
          conclusions: failedOnly ? ['FAILURE'] : undefined,
        },
      })
    } catch (error) {
      if (!error.data || !error.errors?.length || !error.errors.every(({ path }) =>
        path?.[0] === 'node' && path[1] === 'checkSuite' && path[2] === 'recoveryChecks')) {
        throw error
      }
      // The recovery field is optional. The failed check IDs on this page still belong to the report.
      response = error.data
    }
    const node = response.node
    const checks = node?.checkSuite?.checkRuns
    if (!node || !Array.isArray(checks?.nodes)) {
      throw new TypeError(`Unexpected check runs response for workflow run ${run.id}.`)
    }
    if (!Number.isSafeInteger(node.runAttempt) || node.runAttempt < attempt) {
      throw new Error(`Unexpected attempt for workflow run ${run.id}.`)
    }

    yield { runAttempt: node.runAttempt, nodes: checks.nodes, recoveryChecks: node.checkSuite.recoveryChecks }

    if (!checks.pageInfo.hasNextPage) return
    if (!checks.pageInfo.endCursor || checks.pageInfo.endCursor === after) {
      throw new Error(`Missing next check runs page for workflow run ${run.id}.`)
    }
    after = checks.pageInfo.endCursor
  }
}

/**
 * @param {Pick<import('octokit').Octokit, 'graphql' | 'rest'>} api
 * @param {WorkflowRun} run
 * @returns {Promise<WorkflowJob[]>}
 */
export async function getCheckRuns (api, run) {
  const attempt = run.run_attempt ?? 1
  const jobs = []

  for await (const { runAttempt, nodes } of getCheckRunPages(api, run)) {
    if (runAttempt > attempt) return getRestJobs(api, run)

    for (const check of nodes) {
      jobs.push({
        name: check.name,
        html_url: check.detailsUrl,
        conclusion: check.conclusion?.toLowerCase(),
        started_at: check.startedAt,
        completed_at: check.completedAt,
      })
    }
  }
  return jobs
}

/**
 * @param {Pick<import('octokit').Octokit, 'graphql'>} api
 * @param {WorkflowRun & { name: string }} run
 */
export async function getFailedJobs (api, run) {
  const recoveryCheckName = run.name + RECOVERY_CHECK_SUFFIX
  const jobIds = []
  const evidence = []

  for await (const { nodes, recoveryChecks } of getCheckRunPages(api, run, recoveryCheckName)) {
    for (const { databaseId, name } of nodes) {
      if (name === recoveryCheckName) {
        continue
      }
      if (!Number.isSafeInteger(databaseId)) {
        throw new TypeError(`Missing failed job ID for workflow run ${run.id}.`)
      }
      jobIds.push(/** @type {number} */ (databaseId))
    }
    if (!recoveryChecks?.nodes) {
      continue
    }
    for (const check of recoveryChecks.nodes) {
      const report = decodeRecoveries(check?.annotations?.nodes ?? [])
      if (report) {
        evidence.push(report)
      }
    }
  }
  return { jobIds, evidence }
}

/**
 * @param {Pick<import('octokit').Octokit, 'rest'>} api
 * @param {WorkflowRun} run
 * @returns {Promise<WorkflowJob[]>}
 */
export async function getRestJobs (api, run) {
  const perPage = 100
  const jobs = []
  const attempt = run.run_attempt ?? 1
  let expectedTotal

  for (let page = 1; ; page++) {
    // eslint-disable-next-line no-await-in-loop -- the response determines whether another page is needed
    const response = await api.rest.actions.listJobsForWorkflowRunAttempt({
      owner: 'DataDog',
      repo: 'dd-trace-js',
      run_id: run.id,
      attempt_number: attempt,
      per_page: perPage,
      page,
    })

    const batch = response?.data?.jobs
    const total = response?.data?.total_count
    if (!Array.isArray(batch) || !Number.isSafeInteger(total) || total < 0 ||
        (expectedTotal !== undefined && total !== expectedTotal)) {
      throw new TypeError(
        `Unexpected jobs response for workflow run ${run.id}, attempt ${attempt}, ` +
        `page ${page}, per_page ${perPage} (HTTP ${response?.status}).`
      )
    }
    expectedTotal ??= total

    jobs.push(...batch)
    if (jobs.length === total) return jobs
    if (batch.length < perPage || jobs.length > total) {
      throw new Error(
        `Expected ${total} jobs for workflow run ${run.id}, attempt ${attempt}, ` +
        `but received ${jobs.length} by page ${page}.`
      )
    }
  }
}
