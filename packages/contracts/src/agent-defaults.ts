/** Validation and resolution shared by execution configurations and the panel. */
import { z } from 'zod'

export const modelOverride = z.string().trim().optional()
export const portableModel = z.string().regex(/^[a-z0-9][a-z0-9._:/@+~-]{0,199}$/i)
  .refine(value => !/^(?:[a-z]:\/)|:\/\//i.test(value)).optional()

const SnapshotSchema = z.strictObject({
  agentId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  schemaVersion: z.number().int().positive(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  values: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])),
})
export type AgentDefaultSnapshot = z.infer<typeof SnapshotSchema>
export type AgentPlacement = 'local' | 'remote'

export interface CliConfigurationCapabilities {
  model: boolean
  sandbox: readonly string[]
  approvalMode: readonly string[]
  reasoningEffort?: readonly string[]
  effort?: readonly string[]
  permissionMode?: readonly string[]
}

interface OptionField {
  readonly key: string
  readonly label: string
  readonly hint?: string
}

export interface OptionChoice {
  readonly value: string
  readonly label?: string
  readonly always?: boolean
}

export type AgentOptionField = OptionField & (
  | { readonly kind: 'text'; readonly placeholder?: string }
  | { readonly kind: 'number'; readonly min?: number; readonly max?: number; readonly step?: number }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'model-text'; readonly placeholder: string; readonly defaultNote: string }
  | { readonly kind: 'model-select'; readonly choices: readonly OptionChoice[]; readonly defaultNote: string }
  | { readonly kind: 'effort'; readonly suggestions: 'supportedReasoningLevels' | 'supportedEffortLevels';
      readonly modelDefault: 'defaultReasoningLevel' | 'defaultEffortLevel'; readonly useRuntimeDefault?: boolean;
      readonly defaults: readonly string[]; readonly defaultNote: string }
  | { readonly kind: 'select' | 'segments'; readonly choices: readonly OptionChoice[];
      readonly advertised?: 'sandbox' | 'approvalMode' | 'permissionMode' }
)

export interface AgentOptionEditor {
  readonly rows: readonly (readonly AgentOptionField[])[]
  readonly runtimeSection?: { readonly title: string; readonly hint: string; readonly choiceLabel: string; readonly authLabel: string }
  readonly missingConfigurationHint?: string
  readonly missingModelsHint?: string
}

export type AgentOptionSettings = Readonly<Record<string, unknown>> & { managerAgentDefaults?: readonly AgentDefaultSnapshot[] }
export type AgentOptionValues = AgentDefaultSnapshot['values']
export type AgentOptionChanges = Record<string, AgentOptionValues[string] | undefined>

export interface AgentExecutionConfiguration {
  readonly providerId: string
  readonly settingsKey: string
  readonly snapshotVersion: number
  readonly profileSchema: z.ZodObject
  readonly runtimeSchema?: z.ZodObject
  readonly snapshotValues: z.ZodObject
  readonly defaults: AgentOptionValues
  readonly cliConfiguration?: CliConfigurationCapabilities
  readonly editor?: AgentOptionEditor
  readonly remoteDefaults?: readonly NodeAgentConfigField[]
}

export type NodeAgentConfigField = { key: string; label: string; hint?: string } & (
  | { kind: 'model' }
  | { kind: 'select'; options: ReadonlyArray<{ value: string; label: string }>;
      choicesFromModel?: 'supportedReasoningLevels' | 'supportedEffortLevels' }
  | { kind: 'boolean' }
  | { kind: 'integer'; min: number; max: number }
)

export type AgentOptionDefinition = Pick<AgentExecutionConfiguration, 'providerId' | 'settingsKey' | 'snapshotVersion' | 'defaults' | 'editor'>

const emptyOptions = z.strictObject({})
const hostFields = new Set(['binary', 'command', 'args', 'env', 'cwd', 'homeDir', 'configHome'])

export function runtimeSchemaOf(definition?: AgentExecutionConfiguration) {
  return (definition?.runtimeSchema ?? definition?.profileSchema ?? emptyOptions).strict()
}

export function parseRuntimeOptions(definition: AgentExecutionConfiguration | undefined, input: unknown) {
  const result = runtimeSchemaOf(definition).safeParse(input ?? {})
  if (!result.success || Object.keys(result.data).some(key => hostFields.has(key))) return undefined
  return result.data
}

export interface AgentDefaultsView {
  revision: number
  supported: Record<string, number>
  defaults: AgentDefaultSnapshot[]
  overrides: Record<string, string[]>
}

export function resolveAgentOptions<Options extends AgentOptionValues>(
  definition: Pick<AgentExecutionConfiguration, 'providerId' | 'settingsKey' | 'snapshotVersion'> & { defaults: Options },
  settings: AgentOptionSettings, placement: AgentPlacement = 'local',
): Options {
  const { providerId, settingsKey, snapshotVersion, defaults } = definition
  const inherited = placement === 'local' ? settings.managerAgentDefaults?.find(entry =>
    entry.agentId === providerId && entry.schemaVersion === snapshotVersion)?.values : undefined
  const overrides = settings[settingsKey] as Partial<Options> | undefined
  return { ...defaults, ...inherited, ...overrides }
}

export function profileOverrideValues(definitions: readonly AgentOptionDefinition[], settings: AgentOptionSettings, includeEmpty = false): Record<string, AgentOptionValues> {
  return Object.fromEntries(definitions.flatMap(({ settingsKey }) => {
    const values = settings[settingsKey] as AgentOptionValues | undefined
    return includeEmpty || Object.keys(values ?? {}).length ? [[settingsKey, values ?? {}]] : []
  }))
}

type ProfileOptionsShape<Definitions extends readonly AgentExecutionConfiguration[]> = {
  [Definition in Definitions[number] as Definition['settingsKey']]: z.ZodOptional<Definition['profileSchema']>
}

export function createAgentConfigurationRegistry<const Definitions extends readonly AgentExecutionConfiguration[]>(definitions: Definitions) {
  const byId = new Map<string, Definitions[number]>(definitions.map(definition => [definition.providerId, definition]))
  const profileOptions = Object.fromEntries(definitions.map(({ settingsKey, profileSchema }) =>
    [settingsKey, profileSchema.optional()])) as ProfileOptionsShape<Definitions>
  if (byId.size !== definitions.length || Object.keys(profileOptions).length !== definitions.length) {
    throw new Error('Duplicate agent configuration registration')
  }

  const snapshot = SnapshotSchema.superRefine((value, context) => {
    const definition = byId.get(value.agentId)
    if (!definition || definition.snapshotVersion !== value.schemaVersion) {
      context.addIssue({ code: 'custom', path: ['schemaVersion'], message: `Unsupported execution defaults for ${value.agentId}` })
    } else if (!definition.snapshotValues.safeParse(value.values).success) {
      context.addIssue({ code: 'custom', path: ['values'], message: `Unsupported execution values for ${value.agentId}` })
    }
  })
  return {
    get: (providerId: string): AgentExecutionConfiguration | undefined => byId.get(providerId),
    profileOptions,
    snapshots: z.array(snapshot).max(64)
      .refine(entries => new Set(entries.map(entry => entry.agentId)).size === entries.length, 'Duplicate agent defaults'),
    supportedVersions: Object.fromEntries(definitions.map(({ providerId, snapshotVersion }) => [providerId, snapshotVersion])),
    profileModels(settings: AgentOptionSettings) {
      return definitions.map(({ settingsKey }) => (settings[settingsKey] as AgentOptionValues | undefined)?.model)
    },
    overrides: (settings: AgentOptionSettings): Record<string, string[]> => Object.fromEntries(definitions.map(({ providerId, settingsKey }) =>
      [providerId, Object.keys(settings[settingsKey] ?? {})])),
    resolve(providerId: string, settings: AgentOptionSettings, placement?: AgentPlacement): AgentOptionValues | undefined {
      const definition = byId.get(providerId)
      if (definition) return resolveAgentOptions(definition, settings, placement)
    },
  }
}
