export function isCollaborationApi(instanceId?: string): boolean {
  return Boolean(instanceId?.startsWith('api.'))
}

export function isCollaborationFile(path: string): boolean {
  return Boolean(path && path.length <= 512 && path === path.normalize('NFC') && !/^git\.(exe|com|bat|cmd)$/i.test(path) &&
    path.split('/').every(part =>
      part.length > 0 && part.length <= 200 && part.trim() === part && !part.startsWith('.') && !part.endsWith('.') &&
      !/[~\\:*?"<>|\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(part) &&
      !/^(?:con(?:in\$|out\$)?|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part) &&
      !/^(?:node_modules|credentials?|secrets?|auth|id_rsa|id_ed25519|passwords?|tokens?)(?:\.|$)/i.test(part) &&
      !/\.(?:key|pem|p12|pfx|jks|keystore|kdbx|env|sqlite|db)$/i.test(part)))
}

export function validCollaborationFiles(paths?: string[]): boolean {
  return Boolean(paths?.length && paths.length <= 8 && paths.every(isCollaborationFile) &&
    new Set(paths.map(path => path.toUpperCase().normalize('NFC'))).size === paths.length)
}
