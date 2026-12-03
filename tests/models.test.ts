import { describe, expect, it } from 'vitest'
import { PROVIDER, parseAvailableModels, parseModelCatalog, selectModelRoute, withLegacyAliases } from '../src/models.ts'
import { buildEnvelope } from '../src/api.ts'

describe('dynamic model grouping and effort routing', () => {
  it('discovers Argon and its opaque Gemini aliases while retaining wire IDs and announced limits', () => {
    const [model] = parseAvailableModels({ models: {
      'gemini-argon-agent': { displayName: 'Gemini 4 Argon', supportedThinkingLevels: ['low', 'medium', 'high'], maxTokens: 2000000, maxOutputTokens: 1000000 },
    } })
    expect(model?.id).toBe('gemini-4-argon')
    expect(model?.contextWindow).toBe(2000000)
    expect(selectModelRoute(model!, 'high').id).toBe('gemini-argon-agent')
    expect(selectModelRoute(model!, 'high').capabilities?.maxOutputTokens.value).toBe(1000000)
    expect(parseAvailableModels({ models: { 'gemini-4-argon': {} } })[0]?.id).toBe('gemini-4-argon')
    expect(parseAvailableModels({ models: {} })).toEqual([])
  })

  it('discovers new versions with one entry per model, not per variant', () => {
    const payload = { models: {
      'gemini-9.2-flash-low': { displayName: 'Gemini 9.2 Flash (Low)' },
      'gemini-9.2-flash-medium': { displayName: 'Gemini 9.2 Flash (Medium)' },
      'gemini-9.2-flash-high': { displayName: 'Gemini 9.2 Flash (High)' },
      'gemini-9.1-pro-high': {}, 'gemini-9.1-pro-low': {},
      'claude-sonnet-7-2': {}, 'claude-sonnet-7-2-thinking': { maxOutputTokens: 64000 },
      'gpt-oss-240b-medium': {},
    } }
    const before = JSON.stringify(payload)
    const models = parseAvailableModels(payload)
    expect(models).toHaveLength(4)
    expect(models.find((model) => model.id === 'gpt-oss-240b')?.name).toBe('GPT-OSS 240B')
    const flash = models.find((model) => model.id === 'gemini-9.2-flash')!
    expect(flash.name).toBe('Gemini 9.2 Flash')
    expect(flash.provider).toBe(PROVIDER)
    expect(flash.thinkingLevelMap).toEqual({ off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null })
    expect(selectModelRoute(flash, 'low')).toMatchObject({ id: 'gemini-9.2-flash-low', thinking: { includeThoughts: true, thinkingLevel: 'low' } })
    expect(selectModelRoute(flash).id).toBe('gemini-9.2-flash-medium')
    const pro = models.find((model) => model.id === 'gemini-9.1-pro')!
    expect(pro.thinkingLevelMap?.medium).toBeNull()
    expect(() => selectModelRoute(pro, 'medium')).toThrow('does not offer effort')
    expect(JSON.stringify(payload)).toBe(before)
  })

  it('does not merge different identities merely because names match', () => {
    const models = parseAvailableModels({ models: { 'gemini-4.1-flash-high': { displayName: 'Same' }, 'gemini-4.2-flash-high': { displayName: 'Same' } } })
    expect(models).toHaveLength(2)
    expect(new Set(models.map((model) => model.name)).size).toBe(2)
    expect(models.map((model) => model.name)).toEqual(['Gemini 4.2 Flash', 'Gemini 4.1 Flash'])
  })

  it('groups the reviewed shared Flash route without visual duplicates', () => {
    const models = parseAvailableModels({ models: { 'gemini-3-flash-agent': { displayName: 'Gemini 3.5 Flash (High)' }, 'gemini-3.5-flash-low': {} } })
    expect(models).toHaveLength(1)
    expect(models[0]!.name).toBe('Gemini 3.5 Flash')
    expect(selectModelRoute(models[0]!, 'medium')).toMatchObject({ id: 'gemini-3-flash-agent', thinking: { includeThoughts: true, thinkingLevel: 'medium' } })
    expect(selectModelRoute(models[0]!, 'high').id).toBe('gemini-3-flash-agent')
    expect(selectModelRoute(models[0]!, 'low').id).toBe('gemini-3.5-flash-low')
  })

  it('uses metadata limits/modalities conservatively across variants', () => {
    const models = parseAvailableModels({ models: {
      'gemini-5.1-flash-low': { contextWindow: 1000000, maxOutputTokens: 64000, supportsImages: true },
      'gemini-5.1-flash-high': { contextWindow: 500000, maxOutputTokens: 32000, supportsImages: false },
    } })
    expect(models[0]).toMatchObject({ contextWindow: 500000, maxTokens: 32000, input: ['text'] })
    const bare = parseAvailableModels({ models: { 'gemini-5.2-flash': { supportsThinking: true } } })[0]!
    expect(bare.reasoning).toBe(false) // A boolean is not an advertised effort list.
    expect(selectModelRoute(bare).id).toBe(bare.id)
    expect(() => selectModelRoute(bare, 'high')).toThrow()
  })

  it('keeps legacy aliases for resolution with their original effort default', () => {
    const visible = parseAvailableModels({ models: { 'gemini-4.1-flash-low': {}, 'gemini-4.1-flash-high': {} } })
    const all = withLegacyAliases(visible)
    expect(visible.map((model) => model.id)).toEqual(['gemini-4.1-flash'])
    expect(all).toHaveLength(3)
    const low = all.find((model) => model.id === 'gemini-4.1-flash-low')!
    expect(selectModelRoute(low).id).toBe('gemini-4.1-flash-low')
    expect(low.thinkingLevelMap?.high).toBeNull()
  })

  it('changes the actual Gemini payload when effort changes', () => {
    const model = parseAvailableModels({ models: { 'gemini-4.1-flash-low': {}, 'gemini-4.1-flash-high': {} } })[0]!
    const low = buildEnvelope(model, { messages: [] }, { reasoning: 'low' }, 'p')
    const high = buildEnvelope(model, { messages: [] }, { reasoning: 'high' }, 'p')
    expect(low.model).toBe('gemini-4.1-flash-low')
    expect(high.model).toBe('gemini-4.1-flash-high')
    expect(high.request).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: 'high' } } })
  })

  it.each([undefined, []])('disables undeclared function calls when tools are absent (%s)', (tools) => {
    const model = parseAvailableModels({ models: { 'gemini-9.2-flash-high': {} } })[0]!
    const envelope = buildEnvelope(model, { systemPrompt: 'Use bash if needed.', messages: [], tools }, {}, 'p')
    expect(envelope.request).toMatchObject({ toolConfig: { functionCallingConfig: { mode: 'NONE' } } })
    expect((envelope.request as any).tools).toBeUndefined()
  })

  it('routes Claude thinking via budgets and off via the plain route', () => {
    const model = parseAvailableModels({ models: { 'claude-sonnet-5-1-thinking': { maxOutputTokens: 64000 }, 'claude-sonnet-5-1': { maxOutputTokens: 64000 } } })[0]!
    expect(model.name).toBe('Claude Sonnet 5.1')
    expect(selectModelRoute(model, 'off')).toMatchObject({ id: 'claude-sonnet-5-1' })
    expect(selectModelRoute(model)).toMatchObject({ id: 'claude-sonnet-5-1' }) // DSH omits reasoning for Off.
    const high = buildEnvelope(model, { messages: [] }, { reasoning: 'high' }, 'p')
    expect(high.model).toBe('claude-sonnet-5-1-thinking')
    expect(high.request).toMatchObject({ generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 32768 } } })
    expect(buildEnvelope(model, { messages: [] }, { reasoning: 'high', maxTokens: 1024 }, 'p').request).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 1023 } } })
  })

  it('ignores unsupported families and validates the catalog shape', () => {
    const parsed = parseModelCatalog({ models: { unknown: {}, 'gemini-5-image': {}, 'gemini-5-flash-high': {}, 'gemini-5-pro-low': null } })
    expect(parsed.models).toHaveLength(1)
    expect(parsed.ignoredCount).toBe(3)
    expect(parseAvailableModels({ models: {} })).toEqual([])
    for (const invalid of [{}, null, { models: [] }]) expect(() => parseAvailableModels(invalid)).toThrow('models object')
  })

  it('reads the actual Antigravity maxTokens/maxOutputTokens contract', () => {
    const model = parseAvailableModels({ models: {
      'gemini-3.8-flash-high': { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true, supportsVideo: true },
      'gemini-3.8-flash-low': { maxTokens: 1048576, maxOutputTokens: 65536, supportsImages: true },
    } })[0]!
    expect(model).toMatchObject({ contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] })
    expect(selectModelRoute(model, 'high').capabilities).toMatchObject({ contextWindow: { value: 1048576, source: 'google' }, maxOutputTokens: { value: 65536, source: 'google' }, supportsVideo: true })
  })

  it('does not lower known limits because a sibling variant omits metadata', () => {
    const model = parseAvailableModels({ models: { 'gemini-9.2-pro-low': {}, 'gemini-9.2-pro-high': { maxTokens: 1048576, maxOutputTokens: 65536 } } })[0]!
    expect(model).toMatchObject({ contextWindow: 1048576, maxTokens: 65536 })
    expect(selectModelRoute(model, 'low').capabilities?.contextWindow.source).toBe('fallback')
    expect(selectModelRoute(model, 'high').capabilities?.contextWindow.source).toBe('google')
    expect(buildEnvelope(model, { messages: [] }, { reasoning: 'low' }, 'p').request).toMatchObject({ generationConfig: { maxOutputTokens: 8192 } })
  })

  it('does not interpret context maxTokens as output or publish tiered duplicates', () => {
    const models = parseAvailableModels({ tieredModelIds: ['gemini-9.2-flash-tiered'], models: {
      'gemini-9.2-flash-high': { maxTokens: 1048576 }, 'gemini-9.2-flash-tiered': {},
      'gemini-9.2-flash-extra-low': { maxTokens: 1048576 },
    } })
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ contextWindow: 1048576, maxTokens: 8192 })
    expect(selectModelRoute(models[0]!, 'minimal').id).toBe('gemini-9.2-flash-extra-low')
  })

  it('groups opaque agent aliases from explicit Google names without replacing concrete routes', () => {
    const model = parseAvailableModels({ models: {
      'gemini-pro-agent': { displayName: 'Gemini 3.1 Pro (High)', maxTokens: 1048576, maxOutputTokens: 65536 },
      'gemini-3.1-pro-high': { displayName: 'Gemini 3.1 Pro (High)', maxTokens: 1048576, maxOutputTokens: 65536 },
    } })[0]!
    expect(model.id).toBe('gemini-3.1-pro')
    expect(selectModelRoute(model, 'high').id).toBe('gemini-3.1-pro-high')
    expect(withLegacyAliases([model]).find((item) => item.id === 'gemini-pro-agent')).toBeDefined()
  })

  it('parses CLI-era Gemini 4 models, variants, groupedModels, tiered routes, and disabled entries', () => {
    const parsed = parseModelCatalog({
      defaultAgentModelId: 'gemini-4-hydrogen-high',
      agentModelSorts: [{ groups: [{ modelIds: [
        'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
        'gemini-4-carbon-disabled', 'claude-opus-5-5-disabled',
      ] }] }],
      tieredModelIds: {
        flashLite: ['gemini-3.5-flash-lite'],
        flash: ['gemini-4-hydrogen-tiered-high', 'gemini-3.8-flash-tiered'],
        pro: ['gemini-4-hydrogen-tiered-xhigh'],
      },
      groupedModels: {
        'gemini-4-hydrogen': {
          displayName: 'Gemini 4 Hydrogen',
          supportedThinkingLevels: [
            { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
            { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
            { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
            { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
          ],
        },
      },
      models: {
        'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', supportsThinking: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-hydrogen-medium': { displayName: 'Gemini 4 Hydrogen (Medium)', supportsThinking: true, thinkingLevel: 2, maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', supportsThinking: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-hydrogen-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', supportsThinking: true, thinkingLevel: 100, maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-hydrogen-sonar': { supportsThinking: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 65536 },
        'gemini-4-hydrogen-tiered-high': { displayName: 'Gemini 4 Hydrogen (High)', maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-hydrogen-tiered-xhigh': { displayName: 'Gemini 4 Hydrogen (XHigh)', maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', disabled: true, maxTokens: 1048576, maxOutputTokens: 262144 },
        'claude-opus-5-5-disabled': { displayName: 'Claude Opus 5.5', disabled: true, maxTokens: 1000000, maxOutputTokens: 128000 },
        'gemini-3.5-flash-lite': { displayName: 'Gemini 3.5 Flash Lite', supportsThinking: true, thinkingLevel: 1, maxTokens: 1048576, maxOutputTokens: 65535 },
        'gemini-3-flash': { displayName: 'Gemini 3 Flash', supportsThinking: true, thinkingLevel: 3, maxTokens: 1048576, maxOutputTokens: 65536 },
      },
    })
    expect(parsed.models.map((item) => item.id)).toEqual(['gemini-4-hydrogen'])
    const hydrogen = parsed.models.find((item) => item.id === 'gemini-4-hydrogen')!
    expect(hydrogen.name).toBe('Gemini 4 Hydrogen')
    expect(hydrogen.reasoning).toBe(true)
    expect(hydrogen.thinkingLevelMap).toEqual({ off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null })
    expect(selectModelRoute(hydrogen, 'xhigh')).toMatchObject({ id: 'gemini-4-hydrogen-xhigh', thinking: { includeThoughts: true, thinkingLevel: 'xhigh' } })

    expect(selectModelRoute(hydrogen).id).toBe('gemini-4-hydrogen-high')
    expect(parsed.ignored).toEqual(expect.arrayContaining([
      { id: 'gemini-4-hydrogen-sonar', reason: 'not-in-agent-roster' },
      { id: 'gemini-3.5-flash-lite', reason: 'tiered' },
      { id: 'claude-opus-5-5-disabled', reason: 'disabled' },
      { id: 'gemini-4-carbon-disabled', reason: 'disabled' },
      { id: 'gemini-4-hydrogen-tiered-high', reason: 'tiered' },
      { id: 'gemini-4-hydrogen-tiered-xhigh', reason: 'tiered' },
    ]))
  })

  it('preserves agent order, distinguishes an empty roster, and does not invent efforts from a numeric level', () => {
    const models = {
      'gemini-4-argon-high': {},
      'gemini-3-flash': { supportsThinking: true, thinkingLevel: 3 },
    }
    const sorts = (modelIds: string[]) => [{ groups: [{ modelIds }] }]
    const ranked = parseAvailableModels({ models, agentModelSorts: sorts(['gemini-3-flash', 'gemini-4-argon-high']) })
    expect(ranked.map((model) => model.id)).toEqual(['gemini-3-flash', 'gemini-4-argon'])
    expect(ranked[0]?.reasoning).toBe(false)
    expect(selectModelRoute(ranked[0]!)).toMatchObject({ id: 'gemini-3-flash' })
    expect(parseAvailableModels({ models, agentModelSorts: sorts([]) })).toEqual([])
    expect(parseAvailableModels({ models, agentModelSorts: [] })).toEqual([])
    expect(parseAvailableModels({ models, agentModelSorts: [{}] })).toHaveLength(2)
  })

  it('defaults omitted contextWindow to 1_000_000 fallback while announced limits still override it', () => {
    const omitted = parseAvailableModels({ models: { 'gemini-4-hydrogen-high': {} } })[0]!
    expect(omitted.contextWindow).toBe(1_000_000)
    expect(selectModelRoute(omitted, 'high').capabilities?.contextWindow).toEqual({ value: 1_000_000, source: 'fallback' })

    const announcedMaxTokens = parseAvailableModels({ models: { 'gemini-4-hydrogen-high': { maxTokens: 1048576 } } })[0]!
    expect(announcedMaxTokens.contextWindow).toBe(1048576)
    expect(selectModelRoute(announcedMaxTokens, 'high').capabilities?.contextWindow).toMatchObject({ value: 1048576, source: 'google' })

    const announcedContextWindow = parseAvailableModels({ models: { 'gemini-4-hydrogen-high': { contextWindow: 500000 } } })[0]!
    expect(announcedContextWindow.contextWindow).toBe(500000)
    expect(selectModelRoute(announcedContextWindow, 'high').capabilities?.contextWindow).toMatchObject({ value: 500000, source: 'google' })
  })
})
