export {
  GUIDE_ANCHORS,
  GUIDE_ANCHOR_ID_SET,
  guideAnchorProps,
  type GuideAnchorId,
  type GuideAnchorKey
} from './anchors'

export {
  collectStepAnchorIds,
  findVisibleGuideAnchor,
  isGuideElementVisible,
  waitForGuideAnchor,
  type GuideAnchorResolution,
  type WaitForGuideAnchorOptions
} from './anchor-resolver'

export {
  resolveActiveTourStep,
  useGuideStore,
  type GuideStoreState
} from './guide-store'

export {
  computeGuideXpSummary,
  evaluateAvailability,
  getGuideModuleById,
  GUIDE_MODULES,
  GUIDE_RANK_TIERS,
  resolveActiveGuideModule,
  validateGuideRegistry,
  type GuideRegistryValidationIssue
} from './modules'

export {
  navigateToGuideTarget,
  readGuideContext
} from './router'

export { GUIDE_SHORTCUT_GROUPS } from './shortcuts'

export {
  clearGuideProgress,
  GUIDE_STORAGE_KEY,
  loadGuideProgress,
  reconcileModuleProgress,
  saveGuideProgress
} from './storage'

export type {
  GuideActiveTour,
  GuideAvailability,
  GuideCenterTab,
  GuideContext,
  GuideMilestoneStep,
  GuideModuleId,
  GuideModuleManifest,
  GuideModuleProgress,
  GuideProgressMap,
  GuideRankTier,
  GuideReconciledProgress,
  GuideRouteTarget,
  GuideSceneId,
  GuideShortcutGroup,
  GuideShortcutItem,
  GuideStability,
  GuideStepDefinition,
  GuideStepFallbackMode,
  GuideStepPlacement,
  GuideXpRewardEvent,
  GuideXpSummary
} from './types'
