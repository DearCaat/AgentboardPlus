const MAX_TMUX_SESSION_NAME_LENGTH = 80
const DUPLICATE_TMUX_SESSION_RE = /\bduplicate session\b/i

export function isDuplicateTmuxSessionError(stderr: string): boolean {
  return DUPLICATE_TMUX_SESSION_RE.test(stderr)
}

export function candidateTmuxSessionName(
  baseName: string,
  attempt: number,
  maxLength = MAX_TMUX_SESSION_NAME_LENGTH,
): string {
  if (attempt <= 1) return baseName
  const suffix = `-${attempt}`
  if (baseName.length + suffix.length <= maxLength) {
    return `${baseName}${suffix}`
  }
  const trimmedLength = Math.max(1, maxLength - suffix.length)
  return `${baseName.slice(0, trimmedLength)}${suffix}`
}

export function isReservedTmuxSessionName(name: string, reservedTmuxSession: string): boolean {
  return name === reservedTmuxSession || name.startsWith(`${reservedTmuxSession}-ws-`)
}

export function pickAvailableTmuxSessionName(
  baseName: string,
  existingNames: ReadonlySet<string>,
  reservedTmuxSession: string,
  discoverPrefixes: readonly string[] = [],
  maxLength = MAX_TMUX_SESSION_NAME_LENGTH,
  maxAttempts = 1000,
): string | null {
  for (let attempt = 2; attempt <= maxAttempts; attempt++) {
    const candidate = candidateTmuxSessionName(baseName, attempt, maxLength)
    if (existingNames.has(candidate)) continue
    if (isReservedTmuxSessionName(candidate, reservedTmuxSession)) continue
    if (discoverPrefixes.length > 0 && !discoverPrefixes.some((prefix) => candidate.startsWith(prefix))) {
      continue
    }
    return candidate
  }
  return null
}
