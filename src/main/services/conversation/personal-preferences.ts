import { cruxWorkspaceStatus } from '@main/services/crux/connection-service'
import type { PersonalPreferenceList } from '@shared/conversation/preferences'
import {
  isPersonalPreferenceConnectionSelected,
  PersonalPreferences,
  personalPreferenceScope,
  sensitiveText,
  type PersonalPreferenceScopeSource,
} from './personal-preferences-core'

export {
  isPersonalPreferenceConnectionSelected,
  PersonalPreferences,
  personalPreferenceScope,
  sensitiveText,
  type PersonalPreferenceScopeSource,
}

export async function personalPreferenceIdentity(profile: string): Promise<PersonalPreferenceList['scope']> {
  return personalPreferenceScope(profile, await cruxWorkspaceStatus())
}
