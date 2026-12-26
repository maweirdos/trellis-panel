import { Fragment, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent } from 'react'
import { useCollaborationPlatform, type EffortEmblemStyle } from '@/crux/collaboration-platform-store'
import { prefersReducedMotion } from '@/my/motion'
import { useInteractionActive } from '@/utils/interaction-scope'
import { EffortSurface, type EffortTravel } from './EffortSurface'
import { EffortAxis, EffortSlider } from './EffortSlider'
import { EFFORT_FAMILIES, EFFORT_TONES, effortToneStyle } from './effort-catalog'

const previewChoices = ['低', '中', '高', '超高', '最高'].map(label => ({ value: label, label }))

function moveAcross(event: KeyboardEvent<HTMLElement>): void {
  const step = ({ ArrowLeft: -1, ArrowRight: 1 } as Record<string, number>)[event.key]
  if (!step || !(event.target instanceof HTMLButtonElement)) return
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
  event.preventDefault()
  buttons[(buttons.indexOf(event.target) + step + buttons.length) % buttons.length]?.focus()
}

const swatchStops = 4
const swatchLevel = 3

function EffortSwatch({ kind, name, role, checked, tint, onPick }: {
  kind: EffortEmblemStyle
  name: string
  role: 'menuitemradio' | 'radio'
  checked: boolean
  tint: string
  onPick: () => void
}): JSX.Element {
  const travel = useRef<EffortTravel>({ position: swatchLevel })
  const interactive = useInteractionActive()
  const [attended, setAttended] = useState(false)
  return (
    <button type="button" role={role} aria-checked={checked} data-selected={checked} className="ef-look-style" onClick={onPick}
      onPointerEnter={() => setAttended(true)} onPointerLeave={() => setAttended(false)}
      onFocus={() => setAttended(true)} onBlur={() => setAttended(false)}>
      <span className="ef-rail" data-live="true" data-active={checked} style={{ '--ef-count': swatchStops, '--ef-position': swatchLevel, '--ef-power': 1 } as CSSProperties}>
        <EffortSurface kind={kind} travel={travel} count={swatchStops} scale={swatchStops} level={swatchLevel} target={null}
          awake={attended || checked} running={attended && interactive && !prefersReducedMotion()} handled={attended} active={checked} tint={`${tint}-${checked}`} />
      </span>
      {name}
    </button>
  )
}

/** The single place that edits the slider appearance; used by the runtime console, the model picker and settings. */
export function EffortLook({ role = 'menuitemradio' }: { role?: 'menuitemradio' | 'radio' }): JSX.Element {
  const style = useCollaborationPlatform(state => state.effortEmblemStyle)
  const tone = useCollaborationPlatform(state => state.effortTrackTone)
  const setStyle = useCollaborationPlatform(state => state.setEffortEmblemStyle)
  const setTone = useCollaborationPlatform(state => state.setEffortTrackTone)
  const [sample, setSample] = useState('高')
  const group = role === 'radio' ? 'radiogroup' : 'group'
  return (
    <div className="ef-look ef-tone" data-wide={role === 'radio'} style={effortToneStyle(tone)}>
      <div className="ef-look-sample">
        <EffortSlider label="预览" choices={previewChoices} value={sample} active onSelect={setSample} />
        <EffortAxis choices={previewChoices} lit={previewChoices.findIndex(choice => choice.value === sample)} />
      </div>
      <div className="ef-look-styles" role={group} aria-label="图案" onKeyDown={moveAcross}>
        {EFFORT_FAMILIES.map(family => (
          <Fragment key={family.name}>
            <span className="ef-look-family">{family.name}</span>
            {family.styles.map(({ id, name }) => (
              <EffortSwatch key={id} kind={id} name={name} role={role} checked={id === style} tint={tone} onPick={() => setStyle(id)} />
            ))}
          </Fragment>
        ))}
      </div>
      <div className="ef-look-tones" role={group} aria-label="配色" onKeyDown={moveAcross}>
        {EFFORT_TONES.map(({ id, name }) => (
          <button key={id} type="button" role={role} aria-checked={id === tone} className="ef-look-tone ef-tone" style={effortToneStyle(id)}
            onClick={() => setTone(id)}><i aria-hidden="true" />{name}</button>
        ))}
      </div>
    </div>
  )
}
