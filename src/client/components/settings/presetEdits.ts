/**
 * Pure helpers for editing command presets in the settings dialog. Presets
 * are a synced key, so every edit is validated here before it reaches the
 * store: a preset with an empty name or command is never written.
 */
import type { AgentType } from '@shared/types'
import { normalizePreset, type CommandPreset } from '../../stores/settingsStore'
import { translate, useLocale } from '../../locale'

export const PRESET_LABEL_MAX = 64
export const PRESET_COMMAND_MAX = 1024

export type PresetField = 'label' | 'command'

/** Icon choices for custom presets; '' is the generic terminal icon. */
export const PRESET_ICON_OPTIONS: ReadonlyArray<{ value: AgentType | ''; label: string }> = [
  { value: '', label: 'Terminal' },
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  { value: 'pi', label: 'Pi' },
  { value: 'devin', label: 'Devin' },
  { value: 'grok', label: 'Grok' },
  { value: 'antigravity', label: 'Antigravity' },
  { value: 'omp', label: 'OMP' },
  { value: 'gemini', label: 'Gemini' },
]

export function validatePresetField(field: PresetField, value: string): string | null {
  const locale = useLocale.getState().locale
  const trimmed = value.trim()
  if (field === 'label') {
    if (!trimmed) return translate(locale, 'Name is required')
    if (trimmed.length > PRESET_LABEL_MAX) {
      return translate(locale, 'Name is at most {max} characters', { max: PRESET_LABEL_MAX })
    }
    return null
  }
  if (!trimmed) return translate(locale, 'Command is required')
  if (trimmed.length > PRESET_COMMAND_MAX) {
    return translate(locale, 'Command is at most {max} characters', { max: PRESET_COMMAND_MAX })
  }
  return null
}

export function isCompletePreset(preset: Pick<CommandPreset, 'label' | 'command'>): boolean {
  return (
    validatePresetField('label', preset.label) === null &&
    validatePresetField('command', preset.command) === null
  )
}

/** Apply a patch to one preset, normalizing (trimming) the result. */
export function patchPreset(
  presets: readonly CommandPreset[],
  id: string,
  patch: Partial<Pick<CommandPreset, 'label' | 'command' | 'agentType'>>
): CommandPreset[] {
  return presets.map((preset) =>
    preset.id === id ? normalizePreset({ ...preset, ...patch }) : preset
  )
}
