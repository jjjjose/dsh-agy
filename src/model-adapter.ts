import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { DiagnosticRecord } from './diagnostics-format.ts'
import { scopedStream } from './inference-scope.ts'

/** Keep legacy IDs resolvable internally, but never list them in the picker. */
export class AntigravityAdapter extends PiAiAdapter {
  constructor(options: ConstructorParameters<typeof PiAiAdapter>[0], private readonly visibleIds: () => ReadonlySet<string>, private readonly reportLog?: (entry: DiagnosticRecord) => void) {
    super(options)
  }

  override stream(options: Parameters<PiAiAdapter['stream']>[0]) {
    return this.scopeRequest(options, (request) => super.stream(request))
  }

  override async prepareCall(...args: Parameters<PiAiAdapter['prepareCall']>) {
    const prepared = await super.prepareCall(...args)
    return { ...prepared, stream: (options: Parameters<typeof prepared.stream>[0]) => this.scopeRequest(options, prepared.stream) }
  }

  private scopeRequest<T>(options: Parameters<PiAiAdapter['stream']>[0], stream: (request: typeof options) => AsyncIterable<T>) {
    const requestId = `agent-${crypto.randomUUID()}`
    const tools = options.tools
    const deferredToolCount = tools?.filter((tool) => tool.deferLoading === true).length ?? 0
    try {
      this.reportLog?.({ requestId, model: options.model,
        event: 'adapter-tools', toolCount: tools?.length ?? 0, deferredToolCount })
    } catch { /* Diagnostics must never affect generation. */ }
    // The generic bridge rejects stop sequences; the AGY wire supports them.
    // Tool admission and transcript conversion still belong to DSH.
    const { stop, ...request } = options
    return scopedStream({ requestId, stop: stop?.slice() }, stream(stop === undefined ? options : request))
  }

  override async listModels(provider: string) {
    const models = await super.listModels(provider)
    const ids = this.visibleIds()
    return models.filter((model) => ids.has(model.id))
  }
}
