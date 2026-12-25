import { prepareNativeHelpers } from './prepare-native-helpers.mjs'
import { prepareOpenArtifactRuntime } from './prepare-open-artifact-runtime.mjs'
import { preparePiTools } from './prepare-pi-tools.mjs'
import { prepareTeamTrellisBundle } from './prepare-team-trellis.mjs'

export async function prepareDesktop(root, production) {
  await preparePiTools({ root })
  if (production) prepareTeamTrellisBundle()
  prepareOpenArtifactRuntime(root)
  prepareNativeHelpers({ root })
}
