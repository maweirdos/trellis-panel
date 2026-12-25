import { createRequire } from 'node:module'
import { resolve, sep } from 'node:path'

// Shared source lives outside both independently installed team packages.
// Resolve its bare imports as the consuming package does at build time.
const configPath = resolve('tsconfig.json')
const ts = createRequire(configPath)('typescript')
const canonical = name => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase()
const sharedSource = canonical(resolve('../../src') + sep)
const sharedUi = canonical(resolve('../workspace-ui/src') + sep)
const report = diagnostics => process.stderr.write(ts.formatDiagnostics(diagnostics, {
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getCanonicalFileName: canonical,
  getNewLine: () => ts.sys.newLine
}))
const config = ts.getParsedCommandLineOfConfigFile(configPath, { noEmit: true }, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => report([diagnostic])
})
if (!config) process.exit(1)

const host = ts.createCompilerHost(config.options)
const cache = ts.createModuleResolutionCache(process.cwd(), host.getCanonicalFileName, config.options)
host.resolveModuleNameLiterals = (literals, containingFile, reference, options, source) => {
  const sourcePath = canonical(resolve(containingFile))
  const inSharedSource = sourcePath.startsWith(sharedSource) || sourcePath.startsWith(sharedUi)
  return literals.map(literal => {
    const anchor = inSharedSource && !ts.isExternalModuleNameRelative(literal.text) ? configPath : containingFile
    return ts.resolveModuleName(literal.text, anchor, options, host, cache, reference, ts.getModeForUsageLocation(source, literal, options))
  })
}
const program = ts.createProgram(config.fileNames, config.options, host)
const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)]
if (diagnostics.length) {
  report(diagnostics)
  process.exitCode = 1
}
