import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  effectiveConnection,
  findPreset,
  nextBaseUrlForProtocol,
  resolveCompatibility,
  supportsBuiltinSearch,
  switchPresetState,
} from '../src/lib/providerPresets.ts'

test('OpenAI, OpenRouter and MiniMax presets declare multi-protocol endpoints', () => {
  const openai = findPreset('openai')
  assert.equal(openai?.protocol, 'responses')
  assert.deepEqual(
    openai?.endpoints?.map((e) => e.protocol),
    ['responses', 'openai'],
  )

  const openrouter = findPreset('openrouter')
  assert.equal(openrouter?.protocol, 'openai')
  assert.deepEqual(
    openrouter?.endpoints?.map((e) => e.protocol),
    ['openai', 'responses'],
  )

  const minimax = findPreset('minimax')
  assert.equal(minimax?.protocol, 'anthropic')
  assert.deepEqual(
    minimax?.endpoints?.map((e) => e.protocol),
    ['anthropic', 'openai'],
  )
})

test('resolveCompatibility preserves valid dialect across protocol switches', () => {
  assert.equal(resolveCompatibility('responses', 'openrouter', 'openrouter'), 'openrouter')
  assert.equal(resolveCompatibility('openai', 'openrouter', 'openrouter'), 'openrouter')
  assert.equal(resolveCompatibility('openai', 'minimax', 'minimax'), 'minimax')
  assert.equal(resolveCompatibility('responses', 'deepseek', 'deepseek'), 'standard')
  assert.equal(resolveCompatibility('anthropic', 'deepseek', 'deepseek'), 'compatible')
  assert.equal(resolveCompatibility('gemini', 'standard', 'custom'), 'gemini')
})

test('nextBaseUrlForProtocol updates default preset URLs without clobbering custom URLs', () => {
  assert.equal(
    nextBaseUrlForProtocol('minimax', 'anthropic', 'openai', 'https://api.minimaxi.com/anthropic'),
    'https://api.minimaxi.com/v1',
  )
  assert.equal(
    nextBaseUrlForProtocol('minimax', 'openai', 'anthropic', 'https://api.minimaxi.com/v1'),
    'https://api.minimaxi.com/anthropic',
  )
  assert.equal(
    nextBaseUrlForProtocol('minimax', 'anthropic', 'openai', 'https://my-proxy.example.com/v1'),
    'https://my-proxy.example.com/v1',
  )
})

test('effectiveConnection enforces OpenAI-family per-model protocol override invariants', () => {
  assert.deepEqual(effectiveConnection('responses', 'standard', 'openai'), {
    protocol: 'openai',
    compatibility: 'standard',
  })
  assert.deepEqual(effectiveConnection('openai', 'openrouter', 'responses'), {
    protocol: 'responses',
    compatibility: 'openrouter',
  })
  assert.deepEqual(effectiveConnection('openai', 'deepseek', 'responses'), {
    protocol: 'responses',
    compatibility: 'standard',
  })
  assert.deepEqual(effectiveConnection('anthropic', 'claude', 'responses'), {
    protocol: 'anthropic',
    compatibility: 'claude',
  })
  assert.equal(supportsBuiltinSearch('responses', 'standard'), true)
  assert.equal(supportsBuiltinSearch('openai', 'standard'), false)
})

test('switchPresetState preserves customized fields while editing an existing provider', () => {
  const toOpenAI = switchPresetState(
    {
      preset: 'custom',
      name: 'litellm-openai',
      base_url: 'https://llm-api.forklift-ai.com/v1',
      protocol: 'responses',
      compatibility: 'standard',
      modelNames: ['qwen3.7-plus', 'plan-qwen3.8-max'],
    },
    'openai',
  )
  assert.deepEqual(toOpenAI, {
    preset: 'openai',
    name: 'litellm-openai',
    base_url: 'https://llm-api.forklift-ai.com/v1',
    protocol: 'responses',
    compatibility: 'standard',
    defaultModel: undefined,
  })

  const toQwen = switchPresetState(
    { ...toOpenAI, modelNames: ['qwen3.7-plus', 'plan-qwen3.8-max'] },
    'qwen',
  )
  assert.deepEqual(toQwen, {
    preset: 'qwen',
    name: 'litellm-openai',
    base_url: 'https://llm-api.forklift-ai.com/v1',
    protocol: 'openai',
    compatibility: 'qwen',
    defaultModel: undefined,
  })
})

test('switchPresetState updates untouched defaults when switching templates on a new form', () => {
  const next = switchPresetState(
    {
      preset: 'openai',
      name: 'OpenAI',
      base_url: 'https://api.openai.com/v1',
      protocol: 'responses',
      compatibility: 'standard',
      modelNames: ['gpt-5.2'],
    },
    'qwen',
  )
  assert.deepEqual(next, {
    preset: 'qwen',
    name: 'Qwen / 阿里云百炼',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    protocol: 'openai',
    compatibility: 'qwen',
    defaultModel: 'qwen3.7-plus',
  })
})
