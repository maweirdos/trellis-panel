import { Fragment, useState, type CSSProperties, type JSX, type KeyboardEvent } from 'react'
import { useCollaborationPlatform, type EffortEmblemStyle } from '@/crux/collaboration-platform-store'
import { EffortSurface } from './EffortSurface'
import { EffortSlider } from './EffortSlider'
import { EFFORT_FAMILIES, EFFORT_TONES, effortToneStyle } from './effort-catalog'

const previewChoices = ['低', '中', '高', '超高', '最高'].map(label => ({ value: label, label }))

function moveAcross(event: KeyboardEvent<HTMLElement>): void {
  if (!(event.target instanceof HTMLButtonElement) || event.nativeEvent.isComposing || event.keyCode === 229 ||
    event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return
  if (!['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
  const index = buttons.indexOf(event.target)
  const row = buttons.findIndex(button => button.offsetTop !== buttons[0].offsetTop)
  const columns = row > 0 ? row : 1
  const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns } as Record<string, number>)[event.key]
  const next = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1)
    : buttons[(index + step + buttons.length) % buttons.length]
  event.preventDefault()
  event.stopPropagation()
  next?.focus()
  if (next?.getAttribute('role') === 'radio' && next.getAttribute('aria-checked') !== 'true') next.click()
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
  const [attended, setAttended] = useState(false)
  return (
    <button type="button" role={role} aria-checked={checked} data-selected={checked} className="ef-look-style" onClick={onPick}
      tabIndex={role === 'radio' && !checked ? -1 : 0}
      onPointerEnter={() => setAttended(true)} onPointerLeave={event => setAttended(event.currentTarget.matches(':focus-visible'))}
      onFocus={event => setAttended(event.currentTarget.matches(':focus-visible, :hover'))}
      onBlur={event => setAttended(event.currentTarget.matches(':hover'))}>
      <span className="ef-rail" data-live="true" data-active={checked} style={{ '--ef-count': swatchStops, '--ef-index': swatchLevel } as CSSProperties}>
        <EffortSurface kind={kind} count={swatchStops} scale={swatchStops} level={swatchLevel} target={null}
          awake={attended || checked} running={attended} handled={attended} active={checked} tint={tint} />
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
        <EffortSlider label="预览" choices={previewChoices} value={sample} active inlineAxis onSelect={setSample} />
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
            tabIndex={role === 'radio' && id !== tone ? -1 : 0} onClick={() => setTone(id)}><i aria-hidden="true" />{name}</button>
        ))}
      </div>
    </div>
  )
}
