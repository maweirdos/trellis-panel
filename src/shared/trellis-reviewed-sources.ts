/** Public Trellis templates containing sample paths, regular expressions or local variables named token.
 * Callers must compute the SHA-256 over the actual UTF-8 body on their own side of the transport. */
export const reviewedScriptDigests: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ".trellis/scripts/add_session.py": Object.freeze(["281b651b4c00369f603acb36ddf499512084e8b8952ad064e22d2ea1b9eb4652","bf426a5325227513050184a81dbb23f5f49528339ec3c356e53d932f0b57d2d6","e2f46af58a6c8f651d45347467182bf622f0fd8c6cac9e0f36744393055ebb96","f61a452ec5f7eece8d7e0f0dd56ce5851166cbc83ca4822e30acbb36eeb5896f"]),
  ".trellis/scripts/common/cli_adapter.py": Object.freeze(["5d6bd9d6f5c631e7e792db7dd343351317f9643bc87b73a9a98abd51cefb4307","c0aad912322f5f11a87c09fa1e84ab4b76e62f3904f860477e521a7f71ea691c"]),
  ".trellis/scripts/common/config.py": Object.freeze(["9308097c4f236f88ebb205efa248417bbc06696a1182c4f5b22978fef322cf2d","9a042d6f0e25a33a567510760e87c1e389af14a41faf1daeb1190a00f3df7f5e"]),
  ".trellis/scripts/common/session_context.py": Object.freeze(["3379ef1766e4e5ca77cbb7c040dbba3883fcca2548580299e3b38dbf22f4f7d5","5b9ca62172eaa8cef21c6c45eda75c061a619ce7581886b7f9e55d6e02c6adb7","905dd44c6b393f1a3dfb76495817b37cbc1ffca7f5b5f0c527070557f2ab6ce8","a6550aa11cb543f7195f66a1ab1f09572d1cf94be5505cfb23edd928ff2ba836"]),
  ".trellis/scripts/common/workflow_phase.py": Object.freeze(["146b69c1ec0e628aeb720d3e34d8333f16050225037fe4233da9bbc4d4ac99c1","5a6e11281fd8b97e8a6b4f4268d881f3b7ec0c2dfecd29cbe6b7ac7d159c636c"]),
})
const workflowState = ['71ef1aa1ed1051a697cae3c9ebffa518958a3bbd4d147434f382348829915f8c', '4fd136d1890410bab641132ba2ca4d7e21e81ce0405d316e4a457a83a97c7fdf']
const publicTemplates: Readonly<Record<string, readonly string[]>> = {
  ...reviewedScriptDigests,
  '.claude/hooks/session-start.py': ['c399c59cfeb88f1fc2b962cbeaf288f2a89f99ec627fc7e7974586ebe918a35f', 'd6731216da0b490f4e142607b7b83dda0a6c0a2ff6c18fb8c595a750b15fecca'],
  '.claude/hooks/inject-workflow-state.py': workflowState,
  '.codex/hooks/inject-workflow-state.py': workflowState
}

export function isReviewedImportTemplate(relativePath: string, computedDigest: string): boolean {
  return Object.hasOwn(publicTemplates, relativePath) && publicTemplates[relativePath].includes(computedDigest)
}
