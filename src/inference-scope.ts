/** Correlate a frozen Harness call with its lazy pi-ai stream, without headers. */
import { AsyncLocalStorage } from 'node:async_hooks'

interface InferenceRequest {
  requestId: string
  stop?: readonly string[]
}

export const inferenceScope = new AsyncLocalStorage<InferenceRequest>()

export async function* scopedStream<T>(request: InferenceRequest, source: AsyncIterable<T>): AsyncGenerator<T> {
  const iterator = inferenceScope.run(request, () => source[Symbol.asyncIterator]())
  try {
    while (true) {
      const next = await inferenceScope.run(request, () => iterator.next())
      if (next.done) return
      yield next.value
    }
  } finally {
    await inferenceScope.run(request, () => iterator.return?.())
  }
}
