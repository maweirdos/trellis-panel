import { z } from 'zod'
import { recordOf, rowsOf } from '@main/services/integrations/transport'
import { jenkinsDeliveryResultSchema, type JenkinsBinding, type JenkinsDeliveryInput, type JenkinsDeliveryResult } from '@shared/jenkins-delivery'
import { requireJenkinsMatch, type JenkinsJob } from './jenkins-job'

const label = jenkinsDeliveryResultSchema.shape.build.unwrap().shape.artifact.unwrap()
const sha = jenkinsDeliveryResultSchema.shape.sha
// Honsky's release-summary.json reports the application checkout separately from
// the Jenkinsfile checkout. An optional verified service URL can accompany it.
const releaseSummary = z.object({
  sourceGitSha: sha, buildNumber: z.union([z.string(), z.number()]),
  environment: z.string(), branch: z.string(), result: z.literal('SUCCESS'),
  verified: z.boolean(), image: label.nullish(),
  application: label.optional(), deploymentUrl: jenkinsDeliveryResultSchema.shape.url.optional(),
})
const buildSummary = z.object({
  version: z.literal(1), phase: z.literal('build'), status: z.literal('SUCCESS'),
  buildId: label, sourceSha: sha,
})

function unknown(result: JenkinsDeliveryResult, warning: string) {
  result.status = 'unknown'
  result.warnings.push(warning)
}

export function readJenkinsEvidence(
  input: JenkinsDeliveryInput, binding: JenkinsBinding, result: JenkinsDeliveryResult,
  { build, receipt, url }: Awaited<ReturnType<JenkinsJob['build']>>,
) {
  const id = String(result.buildNumber)
  const base = { job: binding.job, id, url, head: input.sha }
  if (!binding.receiptArtifact) {
    const checkouts = new Set(rowsOf(build.actions ?? []).map(action => recordOf(action.lastBuiltRevision).SHA1)
      .filter(value => value !== undefined))
    if (checkouts.size === 1) {
      const checkout = sha.safeParse(checkouts.values().next().value)
      if (checkout.success) result.checkoutSha = checkout.data
    }
  }
  const exactCheckout = result.checkoutSha === input.sha
  if (build.building === true || build.result === null) {
    result.status = 'running'
    if (exactCheckout) result.build = { ...base, state: 'running' }
    return
  }
  if (build.building !== false) return unknown(result, '无法核对作业是否已结束。')
  if (['FAILURE', 'UNSTABLE', 'ABORTED', 'NOT_BUILT'].includes(String(build.result))) {
    result.status = 'failed'
    if (exactCheckout) result.build = { ...base, state: 'failed' }
    return
  }
  if (build.result !== 'SUCCESS') return unknown(result, '无法核对 Jenkins 最终状态。')
  if (binding.receiptArtifact) {
    const release = releaseSummary.safeParse(receipt)
    const compiled = buildSummary.safeParse(receipt)
    if (release.success) {
      const data = release.data
      const application = binding.parameters?.APP_NAME?.split(' ')[0]
      requireJenkinsMatch(String(data.buildNumber) === id && data.sourceGitSha === input.sha &&
        data.branch === input.branch && data.environment === input.environment &&
        (!application || application === data.application))
      result.checkoutSha = data.sourceGitSha
      result.build = { ...base, state: 'passed', ...(data.image && { artifact: data.image }) }
      if (binding.mode === 'deploy' && data.verified && data.image) {
        result.deployment = {
          id, head: input.sha, environment: input.environment, artifact: data.image,
          state: 'passed', url: data.deploymentUrl, reachable: data.deploymentUrl ? 'confirmed' : 'unknown',
        }
      }
    } else if (compiled.success) {
      requireJenkinsMatch(compiled.data.sourceSha === input.sha &&
        compiled.data.buildId === `jenkins-${binding.job.replaceAll('/', '-')}-${id}`)
      result.checkoutSha = compiled.data.sourceSha
      result.build = { ...base, state: 'passed' }
    } else return unknown(result, '归档回执缺失或格式不匹配，请核对原构建。')
  } else {
    if (!exactCheckout) return unknown(result, result.checkoutSha
      ? `构建 #${id} 实际检出 ${result.checkoutSha}，与请求提交不一致。`
      : '无法确定作业实际检出的提交，请核对构建回执。')
    result.build = { ...base, state: 'passed' }
  }
  if (binding.mode === 'deploy' && !result.deployment) return unknown(result, '已构建，缺少匹配的部署验证和产物。')
  result.status = 'passed'
}
