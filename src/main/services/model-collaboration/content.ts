import { DaemonError } from '../../platform/errors'

export function assertTeamContent(text: string): void {
  const credential = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:td|ts|ti)_[\w-]{43}|\b(?:bearer\s+|(?:sk|gh[opusr]|github_pat|xox[abp])[_-])[\w.+/=-]{12,}|https?:\/\/[^/\s"]+:[^/\s"]+@|(?:api[_-]?key|password|access[_-]?token|secret)["'\\ ]*\s*[:=]\s*["'\\ ]*[\w+./=-]{8,}/i
  if (credential.test(text)) throw new DaemonError('E_DENIED', '协作内容可能包含密钥或凭据，请先检查原材料和成果。')
}
