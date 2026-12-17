const statusCommand = /^(?:[›❯>]\s*)?\/status$/
const codexTitle = /^(?:>_\s*)?OpenAI Codex(?: \([^)]+\))?$/
const sessionStatusTitle = /^(?:>_\s*)?Session status(?:\s+v[\d.A-Za-z-]+)?$/
const sessionStatusTabs = /\bOverview\b.*\bConfiguration\b.*\bSession\b/
const sessionStatusFooter = /^←\/→ tabs\b/
const sessionRow = /^Session:\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const threadUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const shortThreadHex = /^(?=.*\d)[0-9a-f]{8}$/i

function cleanStatusLines(pane: string): string[] {
  return pane
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !/^[╭╰]─+[╮╯]$/.test(line))
    .map((line) => line.replace(/^│|│$/g, '').trim())
    .filter(Boolean)
}

function findSessionStatusPanelBlock(lines: string[]): { index: number; block: string[] } | undefined {
  const panel = lines.findLastIndex((line) => sessionStatusTitle.test(line))
  if (panel < 0) return undefined
  const end = lines.findIndex(
    (line, index) => index > panel && (/^[›❯]/.test(line) || sessionStatusFooter.test(line)),
  )
  const block = lines.slice(panel + 1, end < 0 ? lines.length : end)
  if (!block.some((line) => sessionStatusTabs.test(line))) return undefined
  return { index: panel, block }
}

export function codexStatusSessionId(pane: string) {
  const lines = cleanStatusLines(pane)

  let legacyIndex = -1
  let legacyId: string | undefined
  // Codex can leave /status in the composer after rendering the result.
  // Match the most recent command that starts a visible status card.
  const command = lines.findLastIndex((line, index) =>
    statusCommand.test(line) && codexTitle.test(lines[index + 1] ?? ''))
  if (command >= 0) {
    const end = lines.findIndex((line, index) => index > command + 1 && /^[›❯]/.test(line))
    const card = lines.slice(command + 2, end < 0 ? lines.length : end)
    if (
      card.some((line) => /^Model:\s+/.test(line)) &&
      card.some((line) => /^Directory:\s+/.test(line))
    ) {
      const sessionLines = card.filter((line) => line.startsWith('Session:'))
      if (sessionLines.length === 1) {
        legacyId = sessionRow.exec(sessionLines[0])?.[1]
        if (legacyId) legacyIndex = command
      }
    }
  }

  let panelId: string | undefined
  const panel = findSessionStatusPanelBlock(lines)
  if (panel) {
    const sessionLines = panel.block.filter((line) => line.startsWith('Session:'))
    if (sessionLines.length === 1) {
      panelId = sessionRow.exec(sessionLines[0])?.[1]
    }
  }

  if (legacyId && panelId) {
    return panel!.index > legacyIndex ? panelId : legacyId
  }
  return panelId ?? legacyId
}

export function codexStatusPanelNeedsSessionTab(pane: string): boolean {
  const lines = cleanStatusLines(pane)
  const panel = findSessionStatusPanelBlock(lines)
  return Boolean(panel && !panel.block.some((line) => line.startsWith('Session:')))
}

function extractCodexFooterParts(pane: string): string[] {
  const lines = pane.split('\n').filter((line) => line.trim())
  const composer = lines.findLastIndex((line) => /^\s*[›❯](?:\s|$)/.test(line))
  if (composer < 0 || composer < lines.length - 8) return []
  const footer = lines.slice(composer + 1).filter((line) => /^\s{2,}\S/.test(line))
  return footer.flatMap((line) => line.trim().split(/(?:\s+·\s+|\s{2,})/))
}

export function codexFooterSessionId(pane: string) {
  const ids = extractCodexFooterParts(pane).filter((part) => threadUuid.test(part))
  if (ids.length === 1) return ids[0]
}

export function codexFooterShortId(pane: string): string | undefined {
  if (codexFooterSessionId(pane)) return undefined
  const ids = extractCodexFooterParts(pane).filter((part) => shortThreadHex.test(part))
  if (ids.length === 1) return ids[0]!.toLowerCase()
}
