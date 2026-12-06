import { useSyncExternalStore } from 'react'
import mintBob from '@/assets/avatars/user/mint-bob.webp'
import blueHoodie from '@/assets/avatars/user/blue-hoodie.webp'
import highPonytail from '@/assets/avatars/user/high-ponytail.webp'
import roundFrames from '@/assets/avatars/user/round-frames.webp'
import peachCurls from '@/assets/avatars/user/peach-curls.webp'
import baseballCap from '@/assets/avatars/user/baseball-cap.webp'
import sideBraids from '@/assets/avatars/user/side-braids.webp'
import sageHeadphones from '@/assets/avatars/user/sage-headphones.webp'
import coralBraid from '@/assets/avatars/user/coral-braid.webp'
import tealCrop from '@/assets/avatars/user/teal-crop.webp'
import lilacBand from '@/assets/avatars/user/lilac-band.webp'
import amberJacket from '@/assets/avatars/user/amber-jacket.webp'
import freckledPixie from '@/assets/avatars/user/freckled-pixie.webp'
import copperZip from '@/assets/avatars/user/copper-zip.webp'
import anonymous from '@/assets/avatars/user/anonymous.webp'
import { useCrux } from '../crux/store'
import { useApp } from '../store'

export type UserAvatarTone = 'emerald' | 'indigo' | 'yellow' | 'purple' | 'orange' | 'pink' | 'grey'

export const USER_AVATARS = {
  'mint-bob': { label: '薄荷发夹', src: mintBob, tone: 'emerald' as UserAvatarTone },
  'blue-hoodie': { label: '蓝色连帽衫', src: blueHoodie, tone: 'indigo' as UserAvatarTone },
  'high-ponytail': { label: '高马尾', src: highPonytail, tone: 'yellow' as UserAvatarTone },
  'round-frames': { label: '透明圆框', src: roundFrames, tone: 'purple' as UserAvatarTone },
  'peach-curls': { label: '蜜桃卷发', src: peachCurls, tone: 'orange' as UserAvatarTone },
  'baseball-cap': { label: '反戴棒球帽', src: baseballCap, tone: 'indigo' as UserAvatarTone },
  'side-braids': { label: '双辫', src: sideBraids, tone: 'pink' as UserAvatarTone },
  'sage-headphones': { label: '浅绿耳机', src: sageHeadphones, tone: 'emerald' as UserAvatarTone },
  'coral-braid': { label: '泡泡辫', src: coralBraid, tone: 'orange' as UserAvatarTone },
  'teal-crop': { label: '短寸球衣', src: tealCrop, tone: 'emerald' as UserAvatarTone },
  'lilac-band': { label: '淡紫发带', src: lilacBand, tone: 'purple' as UserAvatarTone },
  'amber-jacket': { label: '琥珀夹克', src: amberJacket, tone: 'yellow' as UserAvatarTone },
  'freckled-pixie': { label: '雀斑短发', src: freckledPixie, tone: 'orange' as UserAvatarTone },
  'copper-zip': { label: '铜橙拉链衫', src: copperZip, tone: 'pink' as UserAvatarTone },
  anonymous: { label: '匿名剪影', src: anonymous, tone: 'grey' as UserAvatarTone }
}

export type UserAvatarId = keyof typeof USER_AVATARS

export const ALL_USER_AVATAR_IDS = Object.keys(USER_AVATARS) as UserAvatarId[]
export const ILLUSTRATED_USER_AVATAR_IDS = ALL_USER_AVATAR_IDS.filter((id): id is Exclude<UserAvatarId, 'anonymous'> => id !== 'anonymous')

const STORAGE_PREFIX = 'crux.user-avatar.v1'

export function userAvatarBg(id: UserAvatarId): string {
  return `var(--my-label-${USER_AVATARS[id].tone}-bg)`
}

/** 按稳定种子为每个用户自动分配一个默认插画头像（不回退为匿名剪影或纯字母圆点）。 */
export function defaultUserAvatarId(seed: string): UserAvatarId {
  const normalized = seed.trim().toLowerCase() || 'crux-user'
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return ILLUSTRATED_USER_AVATAR_IDS[Math.abs(hash) % ILLUSTRATED_USER_AVATAR_IDS.length]
}

export function pickRandomUserAvatarId(exclude?: UserAvatarId | null): UserAvatarId {
  const candidates = exclude ? ILLUSTRATED_USER_AVATAR_IDS.filter((id) => id !== exclude) : ILLUSTRATED_USER_AVATAR_IDS
  return candidates[Math.floor(Math.random() * candidates.length)] ?? ILLUSTRATED_USER_AVATAR_IDS[0]
}

export function userAvatarStorageKey(identity: 'local' | { origin: string; actorId: string }): string {
  if (identity === 'local') return `${STORAGE_PREFIX}:local`
  return `${STORAGE_PREFIX}:${JSON.stringify([identity.origin, identity.actorId])}`
}

function subscribeToAvatar(listener: () => void): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key.startsWith(`${STORAGE_PREFIX}:`)) listener()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(STORAGE_PREFIX, listener)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(STORAGE_PREFIX, listener)
  }
}

export function readUserAvatar(storageKey: string | null): UserAvatarId | null {
  if (!storageKey) return null
  try {
    const value = localStorage.getItem(storageKey)
    return value && Object.hasOwn(USER_AVATARS, value) ? value as UserAvatarId : null
  } catch { return null }
}

export function writeUserAvatar(storageKey: string, avatarId: UserAvatarId | null): void {
  if (avatarId === null) localStorage.removeItem(storageKey)
  else localStorage.setItem(storageKey, avatarId)
  window.dispatchEvent(new Event(STORAGE_PREFIX))
}

export function resolveUserAvatar(storageKey: string | null, seed: string): {
  avatarId: UserAvatarId
  customAvatarId: UserAvatarId | null
  defaultAvatarId: UserAvatarId
  src: string
  label: string
  bg: string
} {
  const customAvatarId = readUserAvatar(storageKey)
  const defaultAvatarId = defaultUserAvatarId(seed)
  const avatarId = customAvatarId ?? defaultAvatarId
  const meta = USER_AVATARS[avatarId]
  return {
    avatarId,
    customAvatarId,
    defaultAvatarId,
    src: meta.src,
    label: meta.label,
    bg: userAvatarBg(avatarId)
  }
}

export function useUserProfile() {
  const { state, origin, actorId, projectName } = useCrux((store) => store.workspaceContext)
  const localName = useApp((store) => store.snapshot?.meta.developer)
  const accountName = useCrux((store) => store.snapshot?.members.find((member) => member.id === store.workspaceContext.actorId)?.name)
  const isLocal = state === 'local'
  const name = isLocal ? localName ?? '本机用户' : accountName ?? '团队账号待核对'
  const storageKey = isLocal
    ? userAvatarStorageKey('local')
    : origin && actorId
      ? userAvatarStorageKey({ origin, actorId })
      : null
  const customAvatarId = useSyncExternalStore(subscribeToAvatar, () => readUserAvatar(storageKey))
  const seed = isLocal ? (localName ?? 'local') : (actorId ?? accountName ?? 'team')
  const defaultAvatarId = defaultUserAvatarId(seed)
  const avatarId = customAvatarId ?? defaultAvatarId
  const meta = USER_AVATARS[avatarId]
  return {
    name,
    avatarId,
    customAvatarId,
    defaultAvatarId,
    avatarSrc: meta.src,
    avatarLabel: meta.label,
    avatarBg: userAvatarBg(avatarId),
    storageKey,
    isLocal,
    accountState: state,
    origin: origin ?? null,
    projectName: projectName ?? null
  }
}
