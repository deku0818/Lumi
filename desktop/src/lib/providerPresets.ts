import type { ProviderProtocol } from '../types'

export const protocolOptions: Array<[ProviderProtocol, string]> = [
  ['responses', 'OpenAI Responses'],
  ['openai', 'OpenAI Chat Completions'],
  ['anthropic', 'Anthropic Messages'],
  ['gemini', 'Gemini'],
]

const PROTOCOL_SHORT: Record<ProviderProtocol, string> = {
  responses: 'Responses',
  openai: 'Chat',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
}

export const compatibilityOptions: Record<ProviderProtocol, Array<[string, string]>> = {
  openai: [
    ['standard', 'OpenAI'], ['qwen', 'Qwen / DashScope'], ['deepseek', 'DeepSeek'],
    ['kimi', 'Kimi / Moonshot'], ['glm', 'GLM'], ['mimo', 'MiMo'], ['minimax', 'MiniMax'],
    ['openrouter', 'OpenRouter'], ['local', 'OpenAI compatible'],
  ],
  responses: [['standard', 'OpenAI'], ['openrouter', 'OpenRouter']],
  anthropic: [['claude', 'Anthropic / Claude'], ['minimax', 'MiniMax'], ['compatible', 'Anthropic compatible']],
  gemini: [['gemini', 'Google Gemini']],
}

const DEFAULT_COMPATIBILITY: Record<ProviderProtocol, string> = {
  openai: 'standard',
  responses: 'standard',
  anthropic: 'compatible',
  gemini: 'gemini',
}

export interface PresetEndpoint {
  protocol: ProviderProtocol
  label: string
  compatibility: string
  base_url: string
}

export interface ProviderPreset {
  id: string
  name: string
  protocol: ProviderProtocol
  compatibility: string
  base_url: string
  model: string
  endpoints?: PresetEndpoint[]
}

export const providerPresets: ProviderPreset[] = [
  { id: 'qwen', name: 'Qwen / 阿里云百炼', protocol: 'openai', compatibility: 'qwen', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3.7-plus' },
  { id: 'deepseek', name: 'DeepSeek', protocol: 'openai', compatibility: 'deepseek', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-v4-pro' },
  { id: 'kimi', name: 'Kimi', protocol: 'openai', compatibility: 'kimi', base_url: 'https://api.moonshot.cn/v1', model: 'kimi-k2.6' },
  { id: 'claude', name: 'Anthropic', protocol: 'anthropic', compatibility: 'claude', base_url: 'https://api.anthropic.com', model: 'claude-sonnet-4-6' },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'responses',
    compatibility: 'standard',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-5.2',
    endpoints: [
      { protocol: 'responses', label: 'Responses API', compatibility: 'standard', base_url: 'https://api.openai.com/v1' },
      { protocol: 'openai', label: 'Chat Completions', compatibility: 'standard', base_url: 'https://api.openai.com/v1' },
    ],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    protocol: 'anthropic',
    compatibility: 'minimax',
    base_url: 'https://api.minimaxi.com/anthropic',
    model: 'MiniMax-M2.7',
    endpoints: [
      { protocol: 'anthropic', label: 'Anthropic Messages', compatibility: 'minimax', base_url: 'https://api.minimaxi.com/anthropic' },
      { protocol: 'openai', label: 'OpenAI Chat', compatibility: 'minimax', base_url: 'https://api.minimaxi.com/v1' },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    compatibility: 'openrouter',
    base_url: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-sonnet-4.6',
    endpoints: [
      { protocol: 'openai', label: 'Chat Completions', compatibility: 'openrouter', base_url: 'https://openrouter.ai/api/v1' },
      { protocol: 'responses', label: 'Responses API', compatibility: 'openrouter', base_url: 'https://openrouter.ai/api/v1' },
    ],
  },
  { id: 'gemini', name: 'Google Gemini', protocol: 'gemini', compatibility: 'gemini', base_url: 'https://generativelanguage.googleapis.com', model: 'gemini-3-pro-preview' },
  { id: 'custom', name: '', protocol: 'openai', compatibility: 'standard', base_url: '', model: '' },
]

export function isOpenAiFamily(protocol: ProviderProtocol): boolean {
  return protocol === 'openai' || protocol === 'responses'
}

export function protocolShortLabel(protocol: ProviderProtocol): string {
  return PROTOCOL_SHORT[protocol]
}

export function protocolFullLabel(protocol: ProviderProtocol): string {
  return protocolOptions.find(([v]) => v === protocol)?.[1] ?? protocol
}

export function findPreset(presetId: string): ProviderPreset | undefined {
  return providerPresets.find((p) => p.id === presetId)
}

export function resolveCompatibility(
  protocol: ProviderProtocol,
  current: string,
  presetId?: string,
): string {
  const preset = presetId ? findPreset(presetId) : undefined
  const endpoint = preset?.endpoints?.find((e) => e.protocol === protocol)
  if (endpoint) return endpoint.compatibility
  if (preset && preset.id !== 'custom' && preset.protocol === protocol) return preset.compatibility
  const valid = compatibilityOptions[protocol] ?? []
  if (valid.some(([v]) => v === current)) return current
  if (presetId === 'custom') return valid[0]?.[0] ?? ''
  return DEFAULT_COMPATIBILITY[protocol] ?? valid[0]?.[0] ?? ''
}

export function nextBaseUrlForProtocol(
  presetId: string,
  oldProtocol: ProviderProtocol,
  newProtocol: ProviderProtocol,
  currentBaseUrl: string,
): string {
  const preset = findPreset(presetId)
  const endpoints = preset?.endpoints
  if (!endpoints?.length) return currentBaseUrl
  const oldEp = endpoints.find((e) => e.protocol === oldProtocol)
  const newEp = endpoints.find((e) => e.protocol === newProtocol)
  if (!newEp) return currentBaseUrl
  if (!currentBaseUrl.trim() || (oldEp && currentBaseUrl.trim() === oldEp.base_url)) {
    return newEp.base_url
  }
  return currentBaseUrl
}

export function effectiveConnection(
  protocol: ProviderProtocol,
  compatibility: string,
  modelProtocol?: ProviderProtocol | '',
): { protocol: ProviderProtocol; compatibility: string } {
  if (
    isOpenAiFamily(protocol) &&
    modelProtocol &&
    isOpenAiFamily(modelProtocol) &&
    modelProtocol !== protocol
  ) {
    return {
      protocol: modelProtocol,
      compatibility: resolveCompatibility(modelProtocol, compatibility),
    }
  }
  return { protocol, compatibility }
}

export function supportsBuiltinSearch(protocol: ProviderProtocol, compatibility: string): boolean {
  if (protocol === 'gemini') return compatibility === 'gemini'
  if (protocol === 'responses') return compatibility === 'standard' || compatibility === 'openrouter'
  if (protocol === 'anthropic') return compatibility === 'claude'
  return false
}

export function switchPresetState(
  current: {
    preset: string
    name: string
    base_url: string
    protocol: ProviderProtocol
    compatibility: string
    modelNames: string[]
  },
  nextPresetId: string,
): {
  preset: string
  name: string
  base_url: string
  protocol: ProviderProtocol
  compatibility: string
  defaultModel?: string
} {
  const newP = current.preset === nextPresetId ? undefined : findPreset(nextPresetId)
  if (!newP) {
    return {
      preset: current.preset,
      name: current.name,
      base_url: current.base_url,
      protocol: current.protocol,
      compatibility: current.compatibility,
    }
  }
  const oldP = findPreset(current.preset)

  let protocol = current.protocol
  let compatibility = current.compatibility
  if (newP.id !== 'custom') {
    const supported = newP.endpoints?.map((e) => e.protocol) ?? [newP.protocol]
    protocol = supported.includes(current.protocol) ? current.protocol : newP.protocol
    compatibility = resolveCompatibility(protocol, current.compatibility, newP.id)
  }

  const oldDefaultName = oldP && oldP.id !== 'custom' ? oldP.name : ''
  const name =
    newP.id !== 'custom' && (!current.name.trim() || current.name === oldDefaultName)
      ? newP.name
      : current.name

  const oldUrls = new Set(
    [oldP?.base_url, ...(oldP?.endpoints?.map((e) => e.base_url) ?? [])].filter(
      (u): u is string => Boolean(u),
    ),
  )
  const newUrl =
    newP.endpoints?.find((e) => e.protocol === protocol)?.base_url ?? newP.base_url
  const base_url =
    newP.id !== 'custom' && (!current.base_url.trim() || oldUrls.has(current.base_url.trim()))
      ? newUrl
      : current.base_url

  const singleUnmodifiedModel =
    newP.id !== 'custom' &&
    current.modelNames.length === 1 &&
    (!current.modelNames[0].trim() || (oldP && current.modelNames[0].trim() === oldP.model))

  return {
    preset: newP.id,
    name,
    base_url,
    protocol,
    compatibility,
    defaultModel: singleUnmodifiedModel ? newP.model : undefined,
  }
}
