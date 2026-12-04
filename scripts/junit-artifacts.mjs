/** @typedef {{ id?: number, attempt?: number, uploadRetry?: boolean }} ArtifactUpload */

/**
 * @param {string} artifactName
 */
export function parseJunitArtifactName (artifactName) {
  const match = /^(junit-.+)-attempt-(\d+)-check-run-(\d+)(?:-(passed|failed))?(-retry)?$/.exec(artifactName)
  if (match) {
    return {
      name: match[1],
      attempt: Number(match[2]),
      jobId: Number(match[3]),
      outcome: match[4],
      uploadRetry: match[5] !== undefined,
    }
  }
}

/**
 * @param {ArtifactUpload} left
 * @param {ArtifactUpload} right
 */
export function compareArtifactUploads (left, right) {
  return (left.attempt ?? 0) - (right.attempt ?? 0) ||
    Number(left.uploadRetry ?? false) - Number(right.uploadRetry ?? false) ||
    (left.id ?? 0) - (right.id ?? 0)
}
