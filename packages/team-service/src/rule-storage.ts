import type { GovernanceVersion } from '../../../src/shared/team-governance'
import { privateRuleBody, workflowBodyDigests } from '../../../src/shared/team-rule-safety'
import type { GovernanceHost } from './governance'

/** Only return matches among known digests. Withdrawal never makes an earlier private publication public. */
export function restrictedRuleDigests(host: Pick<GovernanceHost, 'all'>, projectId: string, digests: string[]): Set<string> {
  const rows = host.all(`SELECT DISTINCT v.bodyDigest FROM governance_packages p
    JOIN governance_versions v ON v.packageId=p.packageId
    JOIN governance_publications pub ON pub.packageId=v.packageId AND pub.versionId=v.versionId
    WHERE p.projectId=? AND v.bodyDigest IN (SELECT value FROM json_each(?))
      AND json_extract(v.recordJson,'$.settings.kind')='rule'
      AND (json_extract(v.recordJson,'$.settings.storage')='private/v1'
        OR json_extract(v.recordJson,'$.correctionLessonId') IS NOT NULL
        OR json_extract(v.recordJson,'$.lessonOrigin') IS NOT NULL)`, projectId, JSON.stringify(digests))
  return new Set(rows.map(row => String(row.bodyDigest)))
}

/** The legacy source-materials index also serializes the adopted version's title and settings. */
export function workcopyRestricted(host: Pick<GovernanceHost, 'all'>, projectId: string, version: GovernanceVersion,
  digest: (text: string) => string): boolean {
  if (privateRuleBody(version)) return true
  const { settings } = version
  const digests = new Set([version.bodyDigest, digest(version.title)])
  if (settings.kind === 'workflow-template') {
    if (settings.execution) {
      for (const value of workflowBodyDigests(settings.execution, digest)) digests.add(value)
    }
    for (const node of settings.nodes) digests.add(digest(node.label))
    for (const step of settings.collaboration?.steps ?? []) {
      digests.add(digest(step.name))
      digests.add(digest(step.instruction))
    }
  } else {
    const { modules, paths, repos, actions, exclusions } = settings.applicability
    for (const text of [settings.conflictKey, ...modules, ...paths, ...(repos ?? []), ...(actions ?? []), ...(exclusions ?? [])]) {
      digests.add(digest(text))
    }
  }
  return restrictedRuleDigests(host, projectId, [...digests]).size > 0
}
