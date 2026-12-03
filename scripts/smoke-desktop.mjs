// Integration probe for packaged macOS DSH. Uses fake HTTP and no credentials
// by default. With --live, sends synthetic prompts using the configured account.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const hostDir = process.env.DSH_INSTALL_DIR
if (!hostDir || !process.versions.electron) throw new Error('Run with DSH_INSTALL_DIR and the Desktop Electron executable in ELECTRON_RUN_AS_NODE mode.')
const hostAnchor = pathToFileURL(join(hostDir, 'package.json')).href
const hostModule = (name) => import(pathToFileURL(join(dirname(hostDir), name, 'lib', 'index.js')).href)
const bundleUrl = new URL('../lib/index.js', import.meta.url).href
const hooks = registerHooks({ resolve(name, context, next) {
  // Use the same installed pi-ai and DSH packages as the Desktop host.
  if (context.parentURL === bundleUrl && name.startsWith('@')) return next(name, { ...context, parentURL: hostAnchor })
  return next(name, context)
} })
const { Context, Service } = await hostModule('cordis')
const { LlmRuntime } = await hostModule('dsh-llm')
const { default: plugin, PROVIDER } = await import(bundleUrl)
hooks.deregister()

class TestCredentials extends Service {
  constructor(ctx) { super(ctx, 'credentials') }
  async resolve() { return undefined }
  async set() {}
  async unset() {}
}
class TestTools extends Service {
  constructor(ctx) { super(ctx, 'tools') }
  register() { return () => {} }
}

const live = process.argv.includes('--live')
const model = 'gemini-4-hydrogen'
const efforts = ['high', 'xhigh', 'medium', 'low']
let listedIds = efforts.map((effort) => `${model}-${effort}`)
if (live) {
  const cli = spawnSync(process.env.AGY_BIN || 'agy', ['models'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
  if (cli.status !== 0) throw new Error('agy models did not complete successfully. Check CLI login.')
  listedIds = cli.stdout.split(/\r?\n/).filter((line) => line.includes('\t')).map((line) => line.split('\t')[0])
}

const toolName = 'read_test_code'
const signature = 'c2ln'
function fakeFetch(url, init) {
  const endpoint = new URL(url)
  assert.equal(endpoint.hostname, 'daily-cloudcode-pa.googleapis.com')
  const body = JSON.parse(init.body)
  if (endpoint.pathname.endsWith(':fetchAvailableModels')) {
    return Response.json({ defaultAgentModelId: listedIds[0], agentModelSorts: [{ groups: [{ modelIds: listedIds }] }],
      models: { ...Object.fromEntries(listedIds.map((id) => [id, { maxTokens: 1048576, maxOutputTokens: 262144 }])),
        [`${model}-sonar`]: { supportsThinking: true, thinkingLevel: 1 } } })
  }
  assert.ok(endpoint.pathname.endsWith(':streamGenerateContent'))
  const request = body.request
  const instruction = request.systemInstruction.parts[0].text
  const parts = request.contents.flatMap((turn) => turn.parts)
  let answer
  switch (body.model) {
    case `${model}-low`:
      assert.match(instruction, /prefixed by AGY-/)
      assert.ok(parts.some((part) => part.text === 'The code is NIMBO54.'))
      assert.ok(parts.some((part) => part.text === 'Print only the resulting value.'))
      answer = { text: 'AGY-NIMBO54' }
      break
    case `${model}-xhigh`: {
      assert.match(instruction, /Never guess its result/)
      assert.equal(request.tools[0].functionDeclarations[0].name, toolName)
      const result = parts.find((part) => part.functionResponse)?.functionResponse
      if (result) {
        const call = parts.find((part) => part.functionCall?.name === toolName)
        assert.equal(call.thoughtSignature, signature)
        assert.equal(result.id, call.functionCall.id)
        assert.deepEqual(result.response, { output: 'NIMBO73' })
        answer = { text: 'DSH-NIMBO73' }
      } else answer = { functionCall: { id: 'test-call', name: toolName, args: { label: 'demo' } }, thoughtSignature: signature }
      break
    }
    case `${model}-medium`:
      assert.deepEqual(request.generationConfig.stopSequences, ['SPLITPOINT'])
      answer = { text: 'FIRST' }
      break
    default: throw new Error('Unexpected model route')
  }
  return new Response(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [answer] }, finishReason: 'STOP' }] } })}\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const initialHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const tempRoot = await realpath(tmpdir())
const directory = await mkdtemp(join(tempRoot, 'dsh-agy-desktop-smoke-'))
const ctx = new Context()
try {
  const testState = join(directory, 'dsh-agy')
  await mkdir(testState, { mode: 0o700 })
  const accountFile = join(testState, 'accounts.json')
  if (live) await copyFile(join(initialHome, 'dsh-agy', 'accounts.json'), accountFile)
  else {
    await writeFile(accountFile, JSON.stringify({ version: 1, activeId: 'test', accounts: [{ id: 'test', enabled: true,
      projectId: 'test', refreshToken: 'fixture', accessToken: 'fixture', accessExpires: Date.now() + 3_600_000 }] }), { mode: 0o600 })
    globalThis.fetch = fakeFetch
  }
  process.env.DSH_HOME = directory
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TestTools)
  await ctx.plugin(TestCredentials)
  await ctx.plugin(plugin)

  const signal = AbortSignal.timeout(120_000)
  const catalogTimeout = AbortSignal.timeout(20_000)
  let models = await ctx.llm.listModels(PROVIDER)
  while (!models.length) {
    catalogTimeout.throwIfAborted()
    await new Promise((resolve) => setTimeout(resolve, 200))
    models = await ctx.llm.listModels(PROVIDER)
  }
  if (!live) assert.deepEqual(models.map((entry) => entry.id), [model])
  assert.ok(models.some((entry) => entry.id === model), 'This smoke scenario requires Gemini 4 Hydrogen')
  const info = await ctx.llm.resolveModelInfo(PROVIDER, model)
  const offered = info.reasoning.efforts.map(({ id }) => id)
  const expectHydrogen = listedIds.filter((id) => id.startsWith(`${model}-`)).map((id) => id.slice(model.length + 1))
  assert.deepEqual([...offered].sort(), expectHydrogen.sort())
  console.log(`DSH / ${live ? 'agy models' : 'AGY fixture'}: ${info.name} (${offered.join(', ')})`)

  async function send(reasoningEffort, input, prepared = false) {
    const request = { provider: PROVIDER, model, reasoningEffort, signal, maxTokens: 8192, ...input }
    const stream = prepared ? (await ctx.llm.prepareCall(request, signal)).stream(request) : ctx.llm.stream(request)
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const finish = chunks.at(-1)
    if (finish?.reason?.failure) {
      const { code, message } = finish.reason.failure
      const http = /\bHTTP (\d{3})\b/.exec(message)?.[1]
      const status = /"status"\s*:\s*"([A-Z_]+)"/.exec(message)?.[1]
      const reasons = [...message.matchAll(/"reason"\s*:\s*"([A-Z_]+)"/g)].map((match) => match[1])
      throw new Error(`AGY smoke call (${reasoningEffort}) failed: ${[code, http && `HTTP ${http}`, status, ...reasons].filter(Boolean).join(', ')}`)
    }
    return { finish, text: chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('').trim(),
      blocks: chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block) }
  }
  const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
  const simple = await send('low', { system: 'Read the code from the earlier user message. Answer with the code prefixed by AGY-. Do not use tools.',
    messages: [user('The code is NIMBO54.'), user('Print only the resulting value.')] })
  assert.equal(simple.finish.reason.kind, 'stop')
  assert.equal(simple.text, 'AGY-NIMBO54')
  console.log('Low: system instruction and earlier user context preserved')

  const tools = [{ name: 'read_test_code', description: 'Returns a synthetic test code',
    parameters: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } }]
  const system = 'Use the declared test function when asked. Never guess its result.'
  const messages = [user('Use read_test_code with label demo. After the function returns, print only its result prefixed by DSH-.')]
  const call = await send('xhigh', { system, tools, messages }, true)
  assert.equal(call.finish.reason.kind, 'tool-calls')
  const requested = call.blocks.find((block) => block.type === 'tool-call')
  assert.equal(requested.name, 'read_test_code')
  assert.equal(JSON.parse(requested.arguments).label, 'demo')
  assert.equal(call.finish.replayState.response.responseModel, `${model}-xhigh`)
  const resumed = await send('xhigh', { system, tools, messages: [...messages,
    { id: 'assistant-test', role: 'assistant', source: { kind: 'model', provider: PROVIDER, model, replayState: call.finish.replayState }, content: call.blocks },
    { id: 'result-test', role: 'tool', source: { kind: 'tool', callId: requested.id }, toolCallId: requested.id, content: [{ type: 'text', text: 'NIMBO73' }] },
  ] }, true)
  assert.equal(resumed.finish.reason.kind, 'stop')
  assert.equal(resumed.text, 'DSH-NIMBO73')
  console.log('Extra High: function call and synthetic result replayed')

  const stopped = await send('medium', { system: 'Output exactly: FIRST SPLITPOINT SECOND. No punctuation, no formatting.',
    stop: ['SPLITPOINT'], messages: [user('Output it now.')] }, true)
  assert.equal(stopped.finish.reason.kind, 'stop')
  assert.equal(stopped.text, 'FIRST')
  console.log('Medium: provider honored the stop sequence')
} finally {
  await ctx.fiber.dispose()
  // Only remove the directory we created beneath the resolved temp root.
  const target = await realpath(directory)
  if (target !== directory || dirname(target) !== tempRoot) throw new Error('Unexpected smoke directory')
  await rm(target, { recursive: true, force: true })
}
