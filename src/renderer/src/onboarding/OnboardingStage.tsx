import {
  AlertCircle,
  ArrowUp,
  Building2,
  Check,
  Folder,
  GitBranch,
  LayoutGrid
} from 'lucide-react'
import type { JSX } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { BrandMark } from '@/my/BrandMark'
import { DisclosureGrid } from '@/my/ui'
import {
  DeepSeekWhaleIcon,
  KimiIcon,
  OllamaIcon,
  OpenAiIcon,
  ZhipuGlmIcon
} from '@/pages/settings/model-brands'
import type { TeamStageVisual } from './TeamOnboardingStep'

export interface StageAgentItem {
  id: string
  brand: string
  kind: 'tool' | 'provider'
  active: boolean
}

export interface StageDirectorySlot {
  id: string
  active: boolean
  agentBrands: readonly string[]
}

export interface OnboardingStageProps {
  step: 'appearance' | 'agents' | 'workspace' | 'directory'
  agentItems: readonly StageAgentItem[]
  directorySlots: readonly StageDirectorySlot[]
  teamVisual: TeamStageVisual
  teamOriginHost: string
  directoryMode: 'personal-managed' | 'personal-dirs' | 'team-repo'
  activeBadgeBrand: string
}

export function OnboardingProviderGlyph({ id, size = 15 }: { id: string; size?: number }): JSX.Element {
  switch (id) {
    case 'deepseek':
      return <DeepSeekWhaleIcon size={size} className="ob-brand-deepseek" />
    case 'zhipu':
      return <ZhipuGlmIcon size={size} className="ob-brand-zhipu" />
    case 'kimi':
      return <KimiIcon size={size} className="text-my-primary" />
    case 'openai':
      return <OpenAiIcon size={size} className="text-my-primary" />
    case 'ollama':
      return <OllamaIcon size={size} className="text-my-primary" />
    default:
      return <ToolBrandIcon brand={id} size={size} />
  }
}

function StageItemIcon({ item, size }: { item: StageAgentItem; size: number }): JSX.Element {
  return item.kind === 'provider'
    ? <OnboardingProviderGlyph id={item.brand} size={size} />
    : <ToolBrandIcon brand={item.brand} size={size} />
}

export function OnboardingStage({
  step,
  agentItems,
  directorySlots,
  teamVisual,
  teamOriginHost,
  directoryMode,
  activeBadgeBrand
}: OnboardingStageProps): JSX.Element {
  const activeAgent = agentItems.find((item) => item.active) ?? agentItems[0]
  const auth = teamVisual === 'team-auth' || teamVisual === 'team-register'
  const workspaceScene = auth ? 'team-auth' : teamVisual
  const scene = step === 'workspace' ? workspaceScene : step === 'directory' ? directoryMode : step

  return (
    <div key={scene} className="ob-stage-scene">
      {step === 'appearance' && (
        <div className="ob-scene-workbench">
          <div className="ob-sw-side">
            <div className="ob-sw-brand">
              <BrandMark size={16} />
              <span className="ob-abs-bar is-hi ob-w-42" />
            </div>
            <span className="ob-abs-bar is-hi ob-w-76" />
            <span className="ob-abs-bar ob-w-56" />
            <span className="ob-abs-bar ob-w-68" />
            <span className="ob-abs-bar ob-w-46 ob-mt-auto" />
          </div>
          <div className="ob-sw-main">
            <div className="ob-sw-thread">
              <span className="ob-sw-bubble" />
              <div className="ob-sw-lines">
                <span className="ob-abs-bar is-hi ob-w-86" />
                <span className="ob-abs-bar ob-w-68" />
                <span className="ob-abs-bar ob-w-52" />
              </div>
            </div>
            <div className="ob-sw-comp">
              <span className="ob-abs-bar ob-w-46" />
              <span className="ob-send-dot">
                <ArrowUp size={12} strokeWidth={2.2} />
              </span>
            </div>
          </div>
        </div>
      )}

      {step === 'agents' && (
        <div className="ob-scene-agents">
          <div className="ob-sa-comp">
            <div className="ob-sa-head">
              <BrandMark size={22} />
              <span className="ob-abs-bar is-hi ob-w-124" />
            </div>
            <span className="ob-abs-bar ob-w-72" />
            <div className="ob-sa-foot">
              <span className="ob-sa-chip">
                {activeAgent && <StageItemIcon item={activeAgent} size={14} />}
                <span className="ob-abs-bar is-hi ob-w-56" />
              </span>
              <span className="ob-send-dot">
                <ArrowUp size={12} strokeWidth={2.2} />
              </span>
            </div>
          </div>
          {agentItems.length > 0 && (
            <div className="ob-sa-pop my-fade">
              {agentItems.slice(0, 4).map((item) => (
                <div key={item.id} className={`ob-sa-pop-row${item.active ? ' is-active' : ''}`}>
                  <StageItemIcon item={item} size={16} />
                  <span className={`ob-abs-bar${item.active ? ' is-hi ob-w-98' : ' ob-w-72'}`} />
                  {item.active && (
                    <span className="ob-sa-check">
                      <Check className="my-check-draw" size={13} strokeWidth={2.2} />
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {step === 'workspace' && teamVisual === 'personal' && (
        <div className="ob-scene-ready">
          <BrandMark size={38} />
          <span className="ob-abs-bar is-hi ob-w-132" />
          <span className="ob-abs-bar ob-w-94" />
          <div className="ob-sr-pill">
            <ToolBrandIcon brand={activeBadgeBrand} size={15} />
            <span className="ob-abs-bar is-hi ob-w-58" />
            <span className="ob-sr-dot" />
          </div>
        </div>
      )}

      {step === 'workspace' && (auth || teamVisual === 'team-connected' || teamVisual === 'team-offline') && (
        <div className="ob-scene-team">
          <div className="ob-st-chrome">
            <span className="ob-st-dots">
              <span />
              <span />
              <span />
            </span>
            <span className="ob-st-url">{teamOriginHost}</span>
            <span className="ob-st-spacer" />
          </div>
          <div className="ob-st-body">
            <BrandMark size={34} />
            {teamVisual === 'team-connected' && (
              <>
                <span className="ob-st-ok">
                  <Check size={14} strokeWidth={2.2} />
                </span>
                <span className="ob-abs-bar is-hi ob-w-124" />
                <div className="ob-st-tiles">
                  <span />
                  <span />
                  <span />
                </div>
              </>
            )}
            {teamVisual === 'team-offline' && (
              <>
                <span className="ob-st-warn">
                  <AlertCircle size={14} strokeWidth={2.2} />
                </span>
                <span className="ob-abs-bar is-hi ob-w-124" />
                <div className="ob-st-tiles is-dim">
                  <span />
                  <span />
                  <span />
                </div>
              </>
            )}
            {auth && (
              <>
                <div className="w-full">
                  <span className="ob-st-field" />
                  <span className="ob-st-field" />
                  <DisclosureGrid open={teamVisual === 'team-register'}>
                    <span className="ob-st-field" />
                    <span className="ob-st-field" />
                  </DisclosureGrid>
                </div>
                <span className="ob-st-cta" />
              </>
            )}
          </div>
        </div>
      )}

      {step === 'workspace' && teamVisual === 'team-orgs' && (
        <div className="ob-scene-dirs">
          <div className="ob-sd-head">
            <BrandMark size={18} />
            <span className="ob-abs-bar is-hi ob-w-98" />
          </div>
          <div className="ob-sd-row is-on">
            <Building2 size={15} className="ob-sd-folder" />
            <span className="ob-abs-bar is-hi ob-w-124" />
            <span className="ob-sa-check"><Check size={13} strokeWidth={2.2} /></span>
          </div>
          <div className="ob-sd-row">
            <Building2 size={15} className="ob-sd-folder" />
            <span className="ob-abs-bar ob-w-88" />
          </div>
          <div className="ob-sd-row">
            <Building2 size={15} className="ob-sd-folder" />
            <span className="ob-abs-bar ob-w-94" />
          </div>
        </div>
      )}

      {step === 'workspace' && (teamVisual === 'space-init-software' || teamVisual === 'space-init-general') && (
        <div className="ob-scene-space">
          <div className="ob-ss-head">
            <BrandMark size={18} />
            <span className="ob-abs-bar is-hi ob-w-98" />
            <span className="ob-ss-pill">
              {teamVisual === 'space-init-software' ? <GitBranch size={12} /> : <LayoutGrid size={12} />}
            </span>
          </div>
          <div className="ob-ss-cols">
            <div className="ob-ss-col">
              <span className="ob-abs-bar is-hi ob-w-56" />
              <span className="ob-ss-card" />
              <span className="ob-ss-card is-short" />
            </div>
            <div className="ob-ss-col">
              <span className="ob-abs-bar is-hi ob-w-46" />
              <span className="ob-ss-card is-short" />
              <span className="ob-ss-card" />
            </div>
            <div className="ob-ss-col">
              <span className="ob-abs-bar ob-w-48" />
              <span className="ob-ss-card is-short" />
            </div>
          </div>
        </div>
      )}

      {step === 'directory' && directoryMode === 'personal-managed' && (
        <div className="ob-scene-ready">
          <BrandMark size={38} />
          <span className="ob-abs-bar is-hi ob-w-132" />
          <span className="ob-abs-bar ob-w-94" />
          <div className="ob-sr-pill">
            <ToolBrandIcon brand={activeBadgeBrand} size={15} />
            <span className="ob-abs-bar is-hi ob-w-58" />
            <span className="ob-sr-dot" />
          </div>
        </div>
      )}

      {step === 'directory' && (directoryMode === 'personal-dirs' || directoryMode === 'team-repo') && (
        <div className="ob-scene-dirs">
          <div className="ob-sd-head">
            <BrandMark size={18} />
            <span className="ob-abs-bar is-hi ob-w-98" />
            {directoryMode === 'team-repo' && (
              <span className="ob-ss-pill">
                <GitBranch size={12} />
              </span>
            )}
          </div>
          {directorySlots.slice(0, 3).map((slot) => (
            <div key={slot.id} className={`ob-sd-row${slot.active ? ' is-on' : ''}`}>
              {directoryMode === 'team-repo'
                ? <GitBranch size={15} className="ob-sd-folder" />
                : <Folder size={15} className="ob-sd-folder" />}
              <span className={`ob-abs-bar${slot.active ? ' is-hi ob-w-124' : ' ob-w-88'}`} />
              <span className="ob-sd-agents">
                {slot.agentBrands.slice(0, 2).map((brand) => (
                  <ToolBrandIcon key={brand} brand={brand} size={14} />
                ))}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
