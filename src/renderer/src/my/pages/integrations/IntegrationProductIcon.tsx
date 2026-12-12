import type { JSX } from 'react'
import { clsx } from 'clsx'
import { Plug } from 'lucide-react'
import type { ProviderId } from '../../../../../shared/integrations'
import jira from '../../../assets/integrations/jira.svg'
import github from '../../../assets/integrations/github.svg?url'
import gitlab from '../../../assets/integrations/gitlab.svg'
import gitee from '../../../assets/integrations/gitee.ico'
import dingtalk from '../../../assets/integrations/dingtalk.png'
import feishu from '../../../assets/integrations/feishu.ico'
import weknora from '../../../assets/integrations/weknora.ico'

const ARTWORK: Partial<Record<ProviderId, string>> = { jira, github, gitlab, gitee, dingtalk, feishu, weknora }

const SIZE_CLASSES = {
  sm: 'h-4 w-4',
  md: 'h-8 w-8',
  lg: 'h-10 w-10'
} as const

/** Product identity is independent of editor/Agent brands. All art ships offline. */
export function IntegrationProductIcon({
  provider,
  size = 'md'
}: {
  provider: ProviderId
  size?: keyof typeof SIZE_CLASSES
}): JSX.Element {
  const className = clsx(SIZE_CLASSES[size], 'inline-block shrink-0 object-contain')
  if (!ARTWORK[provider]) return <Plug aria-hidden="true" className={className} />
  if (provider === 'github') {
    return (
      <span
        aria-hidden="true"
        className={clsx(className, 'bg-current text-my-primary')}
        style={{
          maskImage: `url("${ARTWORK[provider]}")`,
          WebkitMaskImage: `url("${ARTWORK[provider]}")`,
          maskSize: 'contain',
          WebkitMaskSize: 'contain',
          maskRepeat: 'no-repeat',
          WebkitMaskRepeat: 'no-repeat',
          maskPosition: 'center',
          WebkitMaskPosition: 'center'
        }}
      />
    )
  }
  return (
    <img
      src={ARTWORK[provider]}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={provider === 'weknora' ? clsx(className, 'integration-brand-plate') : className}
    />
  )
}
