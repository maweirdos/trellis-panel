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

export const USER_AVATARS = {
  'mint-bob': { label: '薄荷发夹', src: mintBob },
  'blue-hoodie': { label: '蓝色连帽衫', src: blueHoodie },
  'high-ponytail': { label: '高马尾', src: highPonytail },
  'round-frames': { label: '透明圆框', src: roundFrames },
  'peach-curls': { label: '蜜桃卷发', src: peachCurls },
  'baseball-cap': { label: '反戴棒球帽', src: baseballCap },
  'side-braids': { label: '双辫', src: sideBraids },
  'sage-headphones': { label: '浅绿耳机', src: sageHeadphones },
  'coral-braid': { label: '泡泡辫', src: coralBraid },
  'teal-crop': { label: '短寸球衣', src: tealCrop },
  'lilac-band': { label: '淡紫发带', src: lilacBand },
  'amber-jacket': { label: '琥珀夹克', src: amberJacket },
  'freckled-pixie': { label: '雀斑短发', src: freckledPixie },
  'copper-zip': { label: '铜橙拉链衫', src: copperZip },
  anonymous: { label: '匿名', src: anonymous }
}

export type UserAvatarId = keyof typeof USER_AVATARS

const STORAGE_PREFIX = 'crux.user-avatar.v1'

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

export function useUserProfile() {
  const { state, origin, actorId } = useCrux((store) => store.workspaceContext)
  const localName = useApp((store) => store.snapshot?.meta.developer)
  const accountName = useCrux((store) => store.snapshot?.members.find((member) => member.id === store.workspaceContext.actorId)?.name)
  const isLocal = state === 'local'
  const name = isLocal ? localName ?? '本机用户' : accountName ?? '团队账号待核对'
  const identity = isLocal ? 'local' : origin && actorId ? JSON.stringify([origin, actorId]) : null
  const storageKey = identity ? `${STORAGE_PREFIX}:${identity}` : null
  const avatarId = useSyncExternalStore(subscribeToAvatar, () => readUserAvatar(storageKey))
  return { name, avatarId, storageKey }
}
