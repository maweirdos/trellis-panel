param(
  [Parameter(Mandatory=$true)][ValidatePattern('^(trellis-daemon-v1-[a-f0-9]{64}|crux-gui-lifecycle-[a-f0-9]{64}-[a-f0-9]{16})$')][string]$Name,
  [string]$CacheDir = ''
)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
# The DACL and local-only flag are installed at creation, before any connection.
# This helper transports bounded opaque frames only; Electron owns authentication/dispatch.
$pipeSourceFile = [IO.Path]::Combine($PSScriptRoot, 'windows-pipe-main.cs')
if (-not [IO.File]::Exists($pipeSourceFile)) {
  throw 'Missing windows-pipe-main.cs'
}
$pipeSourceBytes = [IO.File]::ReadAllBytes($pipeSourceFile)
$pipeSource = [Text.Encoding]::UTF8.GetString($pipeSourceBytes)
$pipeLoaded = $false
if ($CacheDir) {
  try {
    if (-not [IO.Directory]::Exists($CacheDir)) { [void][IO.Directory]::CreateDirectory($CacheDir) }
    if (([IO.File]::GetAttributes($CacheDir) -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
      $sha = [Security.Cryptography.SHA256]::Create()
      try {
        $archTag = if ([IntPtr]::Size -eq 8) { 'x64' } else { 'x86' }
        $suffixBytes = [Text.Encoding]::UTF8.GetBytes('|pipe-v1|' + $archTag)
        $combined = New-Object byte[] ($pipeSourceBytes.Length + $suffixBytes.Length)
        [Buffer]::BlockCopy($pipeSourceBytes, 0, $combined, 0, $pipeSourceBytes.Length)
        [Buffer]::BlockCopy($suffixBytes, 0, $combined, $pipeSourceBytes.Length, $suffixBytes.Length)
        $pipeHash = ([BitConverter]::ToString($sha.ComputeHash($combined))).Replace('-', '').ToLowerInvariant()
      } finally { $sha.Dispose() }
      $pipeExe = [IO.Path]::Combine($CacheDir, 'crux-pipe-' + $pipeHash + '.exe')
      if (-not [IO.File]::Exists($pipeExe)) {
        $tmpExe = $pipeExe + '.' + [Guid]::NewGuid().ToString('N') + '.tmp.exe'
        try {
          $provider = New-Object Microsoft.CSharp.CSharpCodeProvider
          try {
            $params = New-Object System.CodeDom.Compiler.CompilerParameters
            $params.GenerateExecutable = $true
            $params.GenerateInMemory = $false
            $params.OutputAssembly = $tmpExe
            $params.TreatWarningsAsErrors = $false
            [void]$params.ReferencedAssemblies.Add('System.dll')
            [void]$params.ReferencedAssemblies.Add('System.Core.dll')
            $compiled = $provider.CompileAssemblyFromFile($params, [string[]]@($pipeSourceFile))
            if (-not $compiled.Errors.HasErrors -and [IO.File]::Exists($tmpExe)) {
              try { [IO.File]::Move($tmpExe, $pipeExe) } catch { if ([IO.File]::Exists($tmpExe)) { [IO.File]::Delete($tmpExe) } }
            } elseif ([IO.File]::Exists($tmpExe)) {
              [IO.File]::Delete($tmpExe)
            }
          } finally { $provider.Dispose() }
        } catch {
          if ([IO.File]::Exists($tmpExe)) { try { [IO.File]::Delete($tmpExe) } catch {} }
        }
      }
      if ([IO.File]::Exists($pipeExe) -and (([IO.File]::GetAttributes($pipeExe) -band [IO.FileAttributes]::ReparsePoint) -eq 0)) {
        [void][Reflection.Assembly]::LoadFrom($pipeExe)
        $pipeLoaded = $true
      }
    }
  } catch {}
}
if (-not $pipeLoaded) {
  Add-Type -ReferencedAssemblies System.dll,System.Core.dll -TypeDefinition $pipeSource
}
[TrellisPrivatePipe]::Run($Name)
