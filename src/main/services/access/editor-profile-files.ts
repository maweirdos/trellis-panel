import { join } from 'node:path'
import { fileDigest } from '@main/services/workflow-cutover/files'
import { providerHookPython, providerHookRegistrations } from '@main/services/workflow-cutover/provider-hooks'
import type { CutoverFileChange } from '@main/services/workflow-cutover/types'
import type { EditorProvider } from '@shared/editor-bridge'

export const editorProfileDirectory = '.crux/workflow/v1'
export type EditorRuntime = { provider: EditorProvider; version: string; python: string; executable: string; args: string[] }

/** The agent receives an ordinary stdio MCP endpoint. Only this process reads the ephemeral loopback credential. */
const proxy = String.raw`import json
import pathlib
import re
import sys
import urllib.request
import uuid

LIMIT = 1048576
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("redirect")

def read_file(path, limit):
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("file")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("limit")
    return data.decode("utf-8")

def forward(payload, config, session):
    path = pathlib.Path(config["accessDescriptorPath"])
    state = json.loads(read_file(path, 4096))
    if state.get("version") != 1 or state.get("running") is not True or state.get("enabled") is not True:
        raise ValueError("offline")
    endpoint = state["endpoint"]
    if not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}/tpap/v1", endpoint):
        raise ValueError("endpoint")
    token = read_file(path.with_name("access-token"), 256).strip()
    if not re.fullmatch(r"[0-9a-f]{64}", token):
        raise ValueError("credential")
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "Mcp-Session-Id": session, "X-Crux-Editor-Profile": config["installationId"], "X-Crux-Editor-Provider": config["provider"]}
    request = urllib.request.Request(endpoint + "/mcp", data=payload, headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=60) as response:
        reply = response.read(8 * LIMIT + 1)
        if len(reply) > 8 * LIMIT:
            raise ValueError("reply")
        return json.loads(reply.decode("utf-8")) if reply else None

def main():
    config = json.loads(read_file(pathlib.Path(__file__).resolve().with_name("connector.json"), 16384))
    session = str(uuid.uuid4())
    while True:
        raw = sys.stdin.buffer.readline(LIMIT + 1)
        if not raw or len(raw) > LIMIT:
            return
        request = json.loads(raw.decode("utf-8"))
        try:
            reply = forward(raw, config, session)
            if "id" in request:
                if not isinstance(reply, dict) or reply.get("id") != request["id"]:
                    raise ValueError("identity")
                print(json.dumps(reply, ensure_ascii=False), flush=True)
        except Exception:
            if "id" in request:
                print(json.dumps({"id": request["id"], "jsonrpc": "2.0", "error": {"code": -32000, "message": "Crux unavailable. Check the original task receipt before retrying."}}), flush=True)

try:
    main()
except Exception:
    sys.exit(1)
`

const launcher = String.raw`import json
import pathlib
import subprocess
import sys

directory = pathlib.Path(__file__).resolve().parent
if len(sys.argv) != 1:
    sys.exit("Run this launcher from the selected project without extra arguments.")
with (directory / "launch.json").open("r", encoding="utf-8") as stream:
    config = json.load(stream)
sys.exit(subprocess.call([config["executable"], *config["args"]], shell=False))
`

function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).map(([key, part]) => `${JSON.stringify(key)}=${toml(part)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function editorCommandPath(path: string): string {
  if (process.platform === 'win32') {
    if (/["\r\n%$`!&|<>^]/.test(path)) throw new Error('本机接入目录含无法安全引用的字符。')
    return `"${path}"`
  }
  return "'" + path.replaceAll("'", "'\\''") + "'"
}

export function editorProfileFiles(root: string, descriptor: string, installationId: string, runtime: EditorRuntime): CutoverFileChange[] {
  const { provider, python, version, executable } = runtime
  const path = (name: string): string => join(root, editorProfileDirectory, name)
  const pythonFlags = ['-I', '-X', 'utf8']
  const invocation = `${editorCommandPath(python)} ${pythonFlags.join(' ')} ${editorCommandPath(path('provider-hook.py'))} ${provider}`
  const hooks = providerHookRegistrations(provider, invocation)
  const mcp = { command: python, args: [...pythonFlags, path('mcp.py')] }
  const args = [...runtime.args]
  if (provider === 'claude') args.push('--settings', path('settings.json'), '--mcp-config', path('mcp.json'))
  else {
    args.push('-c', `mcp_servers.crux=${toml(mcp)}`)
    for (const [event, handlers] of Object.entries(hooks)) args.push('-c', `hooks.${event}=${toml(handlers)}`)
  }
  const contents: Record<string, string> = {
    'connector.json': JSON.stringify({ version: 2, provider, installationId, accessDescriptorPath: descriptor, engineVersion: version }),
    'provider-hook.py': providerHookPython(true),
    'mcp.py': proxy,
    'launch.json': JSON.stringify({ executable, args }),
    'start.py': launcher,
  }
  if (provider === 'claude') {
    contents['settings.json'] = JSON.stringify({ hooks })
    contents['mcp.json'] = JSON.stringify({ mcpServers: { crux: mcp } })
  }
  return Object.entries(contents).map(([name, text]) => {
    const afterBytes = Buffer.from(text)
    return { relativePath: `${editorProfileDirectory}/${name}`, expectedBeforeDigest: null, afterBytes, afterDigest: fileDigest(afterBytes) }
  })
}
