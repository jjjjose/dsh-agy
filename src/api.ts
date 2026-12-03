/**
 * Cloud Code Assist streaming transport for Antigravity.
 *
 * Builds the `{project, model, request, requestType, userAgent, requestId}`
 * envelope, POSTs to `v1internal:streamGenerateContent?alt=sse`, and converts
 * the SSE stream into pi-ai assistant events while preserving thought
 * signatures. Each stream sends one inference attempt; DSH owns retries.
 */

import { calculateCost, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, normalizeContext } from '@earendil-works/pi-ai'
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context as PiContext,
  TranscriptContext,
  Model,
  ProviderStreams,
  SimpleStreamOptions,
  StreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
} from '@earendil-works/pi-ai'
import { convertMessages, isThinkingPart, retainThoughtSignature } from '@earendil-works/pi-ai/api/google-shared'
import { ENDPOINTS, antiGravityCliHeaders, resolveAgyCliVersion } from './constants.ts'
import type { AntiGravityApi } from './models.ts'
import { cleanContents, cleanSchema, readSse, responseFailure, SchemaConversionError } from './transport-transform.ts'
import type { DiagnosticRecord } from './diagnostics-format.ts'
import { ModelSelectionError, selectedModelEffort, selectModelRoute } from './models.ts'
import { inferenceScope } from './inference-scope.ts'

/** Per-request auth handed to the transport, including the owning account. */
export interface RequestAuth {
  token: string
  projectId: string
  accountId: string
}

/** Rotation-aware auth source supplied by the account manager. */
export interface AuthProvider {
  acquireRequest?(model: Model<AntiGravityApi>, options: StreamOptions): Promise<{ auth: RequestAuth; release: () => void; signal: AbortSignal }>
  /** Next distinct auth after `accountId` was rate-limited, if any. */
  afterRateLimit(accountId: string, model?: Model<AntiGravityApi>, options?: StreamOptions): Promise<RequestAuth | undefined>
  reportRateLimit(accountId: string, delay?: number): string | void
  reportSuccess(accountId: string): void
  reportError?(accountId: string): void
  reportDiagnostic?(diagnostic: { model: string; finishReason?: string; kind: string; toolCount?: number }): void
  reportLog?(entry: DiagnosticRecord): void
  resolveModel?(model: Model<AntiGravityApi>, options: StreamOptions, auth: RequestAuth, signal?: AbortSignal): Promise<Model<AntiGravityApi>>
  afterModelUnavailable?(accountId: string, model: Model<AntiGravityApi>, options: StreamOptions): Promise<RequestAuth | undefined>
}

class ToolSchemaError extends Error {
  constructor(readonly tool: string, readonly schemaPath: string | undefined, message: string) { super(message) }
}

/** Instrumentation must never interfere with inference. */
function log(provider: AuthProvider, entry: DiagnosticRecord): void {
  try { provider.reportLog?.(entry) } catch { /* Diagnostics are best-effort. */ }
}

interface ResponsePart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
    functionCall?: { id?: string; name?: string; args?: ToolCall['arguments'] }
}
interface ResponseChunk {
  error?: { message?: string; status?: string }
  response?: {
    responseId?: string
    candidates?: Array<{ content?: { parts?: ResponsePart[] }; finishReason?: string; finishMessage?: string }>
    usageMetadata?: {
      promptTokenCount?: number
      candidatesTokenCount?: number
      thoughtsTokenCount?: number
      cachedContentTokenCount?: number
      totalTokenCount?: number
    }
  }
}

/** Parse the request-level auth JSON produced by the account manager. */
export function parseRequestAuth(value: string | undefined): RequestAuth {
  if (value === undefined) throw new Error('Antigravity requires OAuth authentication')
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('Antigravity OAuth request credential is invalid')
  }
  if (typeof parsed !== 'object' || parsed === null
    || typeof (parsed as { token?: unknown }).token !== 'string'
    || typeof (parsed as { projectId?: unknown }).projectId !== 'string') {
    throw new Error('Antigravity OAuth request credential is incomplete')
  }
  const record = parsed as RequestAuth
  return { ...record, accountId: typeof record.accountId === 'string' ? record.accountId : '' }
}

/** Build the Cloud Code Assist inference envelope for one request. */
export function buildEnvelope(
  model: Model<AntiGravityApi>,
  context: PiContext,
  options: StreamOptions,
  projectId: string,
): Record<string, unknown> {
  // Models.streamSimple normalizes Context into a transcript in pi-ai 1.x.
  // normalizeContext is also safe for direct callers using the legacy fields.
  const transcript = normalizeContext(context)
  const tools = getCurrentTools(transcript.messages)
  const systemPrompt = getCurrentSystemPrompt(transcript.messages)
  const wire = selectModelRoute(model, (options as SimpleStreamOptions).reasoning)
  const claude = wire.id.startsWith('claude-')
  const googleModel = model as unknown as Model<'google-generative-ai'>
  const history: TranscriptContext = {
    ...transcript,
    messages: transcript.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const native = message.provider === model.provider && message.api === model.api && message.model === model.id
      // Older replay records did not store a route. Trust them only when the
      // saved model is itself the wire ID (not a grouped picker identity).
      if (!claude && native && (message.responseModel ?? message.model) === wire.id) return message
      return { ...message, api: 'dsh-agy-foreign', content: message.content.filter((part) => part.type !== 'thinking') }
    }),
  }
  const request: Record<string, unknown> = {
    contents: cleanContents(convertMessages(googleModel, history), claude),
    ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
  }
  if (systemPrompt) {
    request.systemInstruction = { role: 'user', parts: [{ text: systemPrompt }] }
  }
  const generationConfig: Record<string, unknown> = {}
  if (wire.thinking) generationConfig.thinkingConfig = wire.thinking
  const reasoning = (options as SimpleStreamOptions).reasoning
  if (claude && typeof wire.thinking?.thinkingBudget === 'number') {
    const budgets: Record<string, number> = { off: 0, minimal: 1024, low: 8192, medium: 16384, high: 32768, xhigh: 32768, max: 32768 }
    const custom = (options as SimpleStreamOptions).thinkingBudgets
    const budget = reasoning === undefined ? wire.thinking.thinkingBudget : (custom as Record<string, number> | undefined)?.[reasoning] ?? budgets[reasoning] ?? 16384
    const limited = Math.min(budget, Math.max(0, (options.maxTokens ?? wire.capabilities?.maxOutputTokens.value ?? model.maxTokens) - 1))
    generationConfig.thinkingConfig = { includeThoughts: limited > 0, thinkingBudget: limited }
  }
  if (options.temperature !== undefined) generationConfig.temperature = options.temperature
  const stop = inferenceScope.getStore()?.stop
  if (stop?.length) generationConfig.stopSequences = [...stop]
  const outputLimit = wire.capabilities?.maxOutputTokens?.value ?? model.maxTokens
  if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0 || options.maxTokens > outputLimit)) {
    throw new Error(`Antigravity output token limit must be between 1 and ${outputLimit} for ${wire.id}`)
  }
  generationConfig.maxOutputTokens = options.maxTokens ?? outputLimit
  request.generationConfig = generationConfig
  if (tools.length > 0) {
    // Cloud Code Assist's function declarations use the protobuf Schema field,
    // not the public Gemini API's arbitrary parametersJsonSchema field.
    // Normalize the original schemas: convertTools(..., true) removes $defs
    // before local references can be resolved.
    request.tools = [{ functionDeclarations: tools.map((tool) => {
      try {
        return { name: tool.name, description: tool.description, parameters: normalizeToolSchema(tool.parameters, claude) }
      } catch (error) {
        throw new ToolSchemaError(tool.name, error instanceof SchemaConversionError ? error.schemaPath : undefined, `Tool ${tool.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }) }]
  }
  // Agent instructions/history can mention tools even in a tool-free request.
  if (!tools.length || (options as SimpleStreamOptions).toolChoice === 'none') {
    request.toolConfig = { functionCallingConfig: { mode: 'NONE' } }
  }
  return {
    project: projectId,
    model: wire.id,
    request,
    requestType: 'agent',
    userAgent: 'antigravity',
    requestId: `agent-${crypto.randomUUID()}`,
  }
}

function normalizeToolSchema(value: unknown, claude: boolean): Record<string, unknown> {
  const cleaned = cleanSchema(value, !claude)
  const schema: Record<string, unknown> = typeof cleaned === 'object' && cleaned !== null && !Array.isArray(cleaned)
    ? { ...cleaned as Record<string, unknown>, type: claude ? 'object' : 'OBJECT' }
    : { type: claude ? 'object' : 'OBJECT' }
  const properties = schema.properties
  if (typeof properties !== 'object' || properties === null || !Object.keys(properties).length) {
    if (claude) {
      return { ...schema, properties: { _placeholder: { type: 'boolean', description: 'Placeholder. Always pass true.' } }, required: ['_placeholder'] }
    }
    return { ...schema, properties: {} }
  }
  return schema
}

/** Resolve account compatibility before sending one HTTP inference attempt. */
async function openResponse(
  model: Model<AntiGravityApi>,
  context: PiContext,
  options: StreamOptions,
  auth: RequestAuth,
  provider: AuthProvider,
  requestId: string,
  sending: (accountId: string) => void,
): Promise<{ response: Response; auth: RequestAuth; wireId: string }> {
  let current = auth
  for (let attempt = 0; attempt < 3; attempt++) {
    options.signal?.throwIfAborted()
    let requestModel: Model<AntiGravityApi>
    try { requestModel = await provider.resolveModel?.(model, options, current, options.signal) ?? model }
    catch (error) {
      if (!(error instanceof ModelSelectionError) || !provider.afterModelUnavailable || !current.accountId) throw error
      log(provider, { requestId, model: model.id, event: 'model-unavailable', attempt: attempt + 1 })
      const next = await provider.afterModelUnavailable(current.accountId, model, options)
      if (!next) throw error
      log(provider, { requestId, model: model.id, event: 'account-rotation', attempt: attempt + 1 })
      current = next
      continue
    }
    const route = selectModelRoute(requestModel, (options as SimpleStreamOptions).reasoning)
    log(provider, { requestId, model: model.id, event: 'model-resolved', wireModel: route.id,
      effort: selectedModelEffort(requestModel, (options as SimpleStreamOptions).reasoning),
      contextWindow: route.capabilities?.contextWindow.value ?? requestModel.contextWindow,
      maxOutputTokens: route.capabilities?.maxOutputTokens.value ?? requestModel.maxTokens,
      contextSource: route.capabilities?.contextWindow.source,
      outputSource: route.capabilities?.maxOutputTokens.source })
    let payload: Record<string, unknown>
    try { payload = buildEnvelope(requestModel, context, options, current.projectId) }
    catch (error) {
      provider.reportDiagnostic?.({ model: model.id, kind: 'request-conversion-error', toolCount: getCurrentTools(normalizeContext(context).messages).length })
      log(provider, { requestId, model: model.id, event: 'schema-error',
        ...error instanceof ToolSchemaError ? { tool: error.tool, schemaPath: error.schemaPath } : {} })
      throw error
    }
    payload.requestId = requestId
    const replacement = await options.onPayload?.(payload, model)
    if (replacement != null) payload = replacement as Record<string, unknown>
    const body = JSON.stringify(payload)
    const built = payload.request as { tools?: Array<{ functionDeclarations?: unknown[] }> } | undefined
    const declarationCount = Array.isArray(built?.tools) ? built.tools.reduce((count, tool) => count + (Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations.length : 0), 0) : 0
    log(provider, { requestId, model: model.id, event: 'request-built', toolCount: declarationCount })
    {
      const endpoint = ENDPOINTS[0]
      const cliVersion = await resolveAgyCliVersion()
      const headers = new Headers()
      for (const [name, value] of Object.entries(options.headers ?? {})) {
        if (value !== null) headers.set(name, value)
      }
      // Provider-managed auth and protocol headers win case-insensitively.
      for (const [name, value] of Object.entries(antiGravityCliHeaders(current.token, cliVersion))) headers.set(name, value)
      headers.set('accept', 'text/event-stream')
      if (route.id.startsWith('claude-')) headers.set('anthropic-beta', 'interleaved-thinking-2025-05-14')
      let response: Response
      try {
        sending(current.accountId)
        response = await (options.fetch ?? fetch)(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST', headers, body,
          ...options.signal === undefined ? {} : { signal: options.signal },
        })
      } catch (error) {
        options.signal?.throwIfAborted()
        log(provider, { requestId, model: model.id, event: 'network-error', attempt: attempt + 1 })
        throw new Error('Antigravity network error', { cause: error })
      }
      log(provider, { requestId, model: model.id, event: 'http-response', status: response.status, attempt: attempt + 1 })
      const headerRecord = Object.fromEntries(response.headers as unknown as Iterable<[string, string]>)
      try { await options.onResponse?.({ status: response.status, headers: headerRecord }, model) }
      catch (error) { await response.body?.cancel(); throw error }
      if (response.ok) {
        return { response, auth: current, wireId: route.id }
      }
      const failure = await responseFailure(response)
      let retryWindow: string | void = undefined
      if (current.accountId && failure.rateLimited) {
        retryWindow = provider.reportRateLimit(current.accountId, failure.delay)
        sending('') // Quota is availability, not account health.
      }
      throw new Error(`Antigravity inference failed${failure.rateLimited ? ' (rate limit)' : ''}${retryWindow ? `; retry at ${retryWindow}` : ''} with ${failure.message}`)
    }
  }
  throw new Error('Antigravity inference failed after exhausting retries')
}

/**
 * Native provider stream backed by Cloud Code Assist SSE.
 * @param model - selected Antigravity model descriptor.
 * @param context - system prompt, history, and tools for this request.
 * @param options - pi-ai transport, credential, and cancellation options.
 * @param provider - rotation-aware auth source.
 * @returns assistant event stream.
 */
export function streamAntiGravity(
  model: Model<AntiGravityApi>,
  context: PiContext,
  options: StreamOptions,
  provider: AuthProvider,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const output: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
  void (async () => {
    let requestAccountId = ''
    let release: (() => void) | undefined
    const requestId = inferenceScope.getStore()?.requestId ?? `agent-${crypto.randomUUID()}`
    const startedAt = Date.now()
    let stage: DiagnosticRecord['stage'] = 'authentication'
    const toolCount = getCurrentTools(normalizeContext(context).messages).length
    log(provider, { requestId, model: model.id, event: 'request-start', toolCount })
    try {
      const admitted = await provider.acquireRequest?.(model, options)
      release = admitted?.release
      if (admitted) options = { ...options, signal: admitted.signal }
      if (admitted) log(provider, { requestId, model: model.id, event: 'request-admitted', durationMs: Date.now() - startedAt })
      const auth = admitted?.auth ?? parseRequestAuth(options.apiKey)
      stage = 'request'
      const opened = await openResponse(model, context, options, auth, provider, requestId, (accountId) => { requestAccountId = accountId })
      requestAccountId = opened.auth.accountId
      // DSH preserves this separately from the grouped model ID in replay state.
      output.responseModel = opened.wireId
      const response = opened.response
      stage = 'stream'
      if (response.body === null) throw new Error('Antigravity returned no response stream')
      let started = false
      let finishReason: string | undefined
      let current: TextContent | ThinkingContent | undefined
      const ensureStarted = (): void => {
        if (started) return
        started = true
        stream.push({ type: 'start', partial: output })
      }
      const closeCurrent = (): void => {
        if (current === undefined) return
        const index = output.content.length - 1
        if (current.type === 'text') stream.push({ type: 'text_end', contentIndex: index, content: current.text, partial: output })
        else stream.push({ type: 'thinking_end', contentIndex: index, content: current.thinking, partial: output })
        current = undefined
      }
      const consume = (chunk: ResponseChunk): void => {
        if (chunk.error) throw new Error(chunk.error.message ?? chunk.error.status ?? 'Antigravity stream error')
        const data = chunk.response
        if (data === undefined) return
        if (output.responseId === undefined && data.responseId !== undefined) output.responseId = data.responseId
        const candidate = data.candidates?.[0]
        for (const part of candidate?.content?.parts ?? []) {
          if (part.functionCall === undefined && part.text === undefined && part.thoughtSignature !== undefined && current?.type === 'thinking') {
            current.thinkingSignature = part.thoughtSignature
          }
          if (part.functionCall === undefined && part.text === undefined && part.thoughtSignature !== undefined && current?.type === 'text') {
            current.textSignature = part.thoughtSignature
          }
          if (part.text !== undefined) {
            const thinking = isThinkingPart(part)
            let active = current
            if (current === undefined || (thinking && current.type !== 'thinking') || (!thinking && current.type !== 'text')) {
              closeCurrent()
              const created: TextContent | ThinkingContent = thinking
                ? { type: 'thinking', thinking: '', ...part.thoughtSignature === undefined ? {} : { thinkingSignature: part.thoughtSignature } }
                : { type: 'text', text: '' }
              current = created
              active = created
              output.content.push(created)
              ensureStarted()
              const index = output.content.length - 1
              stream.push(thinking ? { type: 'thinking_start', contentIndex: index, partial: output } : { type: 'text_start', contentIndex: index, partial: output })
            }
            const index = output.content.length - 1
            if (active === undefined) throw new Error('Antigravity stream block was not initialized')
            if (active.type === 'thinking') {
              active.thinking += part.text
              const signature = retainThoughtSignature(active.thinkingSignature, part.thoughtSignature)
              if (signature !== undefined) active.thinkingSignature = signature
              stream.push({ type: 'thinking_delta', contentIndex: index, delta: part.text, partial: output })
            } else {
              active.text += part.text
              const signature = retainThoughtSignature(active.textSignature, part.thoughtSignature)
              if (signature !== undefined) active.textSignature = signature
              stream.push({ type: 'text_delta', contentIndex: index, delta: part.text, partial: output })
            }
          }
          if (part.functionCall !== undefined) {
            closeCurrent()
            const toolCall: ToolCall = {
              type: 'toolCall',
              id: part.functionCall.id ?? `${part.functionCall.name ?? 'tool'}_${crypto.randomUUID()}`,
              name: part.functionCall.name ?? '',
              arguments: part.functionCall.args ?? {},
              ...part.thoughtSignature === undefined ? {} : { thoughtSignature: part.thoughtSignature },
            }
            output.content.push(toolCall)
            ensureStarted()
            const index = output.content.length - 1
            stream.push({ type: 'toolcall_start', contentIndex: index, partial: output })
            stream.push({ type: 'toolcall_delta', contentIndex: index, delta: JSON.stringify(toolCall.arguments), partial: output })
            stream.push({ type: 'toolcall_end', contentIndex: index, toolCall, partial: output })
          }
        }
        const usage = data.usageMetadata
        if (usage !== undefined) {
          const cacheRead = usage.cachedContentTokenCount ?? 0
          output.usage = {
            input: Math.max(0, (usage.promptTokenCount ?? 0) - cacheRead),
            output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
            reasoning: usage.thoughtsTokenCount ?? 0,
            cacheRead,
            cacheWrite: 0,
            totalTokens: usage.totalTokenCount ?? 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          }
          calculateCost(model, output.usage)
        }
        // Finish errors may carry usage in the same frame. Preserve it before
        // reporting the terminal error to the harness.
        if (candidate?.finishReason !== undefined) {
          finishReason = candidate.finishReason
          log(provider, { requestId, model: model.id, event: 'generation-finish', finishReason })
          // These are raw Cloud Code Assist values, not Google SDK enums.
          output.stopReason = finishReason === 'STOP' ? 'stop' : finishReason === 'MAX_TOKENS' ? 'length' : 'error'
          if (output.stopReason === 'error') {
            stage = 'generation'
            provider.reportDiagnostic?.({ model: model.id, finishReason, kind: 'generation-finish-error', toolCount })
            // Expose the backend explanation in the request error, not persistent
            // activity diagnostics: it may contain generated arguments.
            const detail = candidate.finishMessage?.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 1000)
            throw new Error(`Antigravity generation failed: ${finishReason}${detail ? ` (${detail})` : ''}`)
          }
        }
        if (output.stopReason !== 'length' && output.content.some((block) => block.type === 'toolCall')) output.stopReason = 'toolUse'
      }
      for await (const text of readSse(response.body, options.signal)) consume(JSON.parse(text) as ResponseChunk)
      closeCurrent()
      if (finishReason === undefined) throw new Error('Antigravity stream ended without finish_reason')
      if (finishReason === 'STOP' && !output.content.some((block) => block.type === 'toolCall' || (block.type === 'text' && block.text.trim()))) {
        stage = 'empty-response'
        provider.reportDiagnostic?.({ model: model.id, finishReason, kind: 'empty-response' })
        throw new Error(`Antigravity returned an empty response (finishReason: ${finishReason ?? 'missing'})`)
      }
      const reason = output.stopReason === 'toolUse' || output.stopReason === 'length' ? output.stopReason : 'stop'
      stream.push({ type: 'done', reason, message: output })
      log(provider, { requestId, model: model.id, event: 'request-complete', durationMs: Date.now() - startedAt })
      if (requestAccountId) provider.reportSuccess(requestAccountId)
      stream.end()
    } catch (error) {
      log(provider, { requestId, model: model.id, event: options.signal?.aborted ? 'request-aborted' : 'request-error', durationMs: Date.now() - startedAt, stage })
      if (requestAccountId && !options.signal?.aborted) provider.reportError?.(requestAccountId)
      output.stopReason = options.signal?.aborted ? 'aborted' : 'error'
      output.errorMessage = error instanceof Error ? error.message : String(error)
      stream.push({ type: 'error', reason: output.stopReason, error: output })
      stream.end()
    } finally { release?.() }
  })()
  return stream
}

/** Build the provider stream pair, closing over the rotation-aware auth source. */
export function createAntiGravityApi(provider: AuthProvider): ProviderStreams {
  const stream = (model: Model<Api>, context: PiContext, options?: StreamOptions) =>
    streamAntiGravity(model as Model<AntiGravityApi>, context, options ?? {}, provider)
  const streamSimple = (model: Model<Api>, context: PiContext, options?: SimpleStreamOptions) =>
    streamAntiGravity(model as Model<AntiGravityApi>, context, (options ?? {}) as StreamOptions, provider)
  return { stream, streamSimple }
}
