import type { CSSProperties } from 'react'
import type { EffortEmblemStyle, EffortTrackTone } from '@/crux/collaboration-platform-store'

export const EFFORT_FAMILIES: ReadonlyArray<{ name: string; styles: ReadonlyArray<{ id: EffortEmblemStyle; name: string }> }> = [
  {
    name: '像素',
    styles: [
      { id: 'logo', name: 'Crux' },
      { id: 'crux', name: '南十字' },
      { id: 'moon', name: '潮汐' },
      { id: 'tachometer', name: '脉冲' },
      { id: 'layers', name: '归序' },
      { id: 'classic', name: '极简' }
    ]
  },
  {
    name: '质感',
    styles: [
      { id: 'fluid', name: '流体' },
      { id: 'aurora', name: '极光' },
      { id: 'strings', name: '琴弦' },
      { id: 'movement', name: '机芯' },
      { id: 'gravity', name: '引力' },
      { id: 'prism', name: '棱镜' }
    ]
  }
]

/** Low-chroma tones shared with the Agent avatar palette; kept apart from the saturated status colours. */
export const EFFORT_TONES: ReadonlyArray<{ id: EffortTrackTone; name: string; light: string; dark: string; mist: string }> = [
  { id: 'obsidian', name: '墨', light: '#2f3542', dark: '#dfe3ea', mist: '#7d8ba8' },
  { id: 'glacier', name: '雾蓝', light: '#4c6d97', dark: '#a3bfe0', mist: '#78a9e2' },
  { id: 'jade', name: '鼠尾草', light: '#567c6b', dark: '#a5c9b7', mist: '#7dbb9f' },
  { id: 'amber', name: '陶土', light: '#a3694f', dark: '#dfb09a', mist: '#e29c7b' }
]

export function effortToneStyle(id: EffortTrackTone): CSSProperties {
  const { light, dark, mist } = EFFORT_TONES.find(tone => tone.id === id) ?? EFFORT_TONES[0]
  return { '--ef-light': light, '--ef-dark': dark, '--ef-mist': mist } as CSSProperties
}
