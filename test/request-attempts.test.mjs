import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const image = 'data:image/png;base64,AA=='
const mock = `
  const calls = []
  const replies = JSON.parse(process.env.MOCK_REPLIES)
  globalThis.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model
    calls.push(model)
    const status = replies.shift() ?? 500
    const body = status === 200
      ? { choices: [{ message: { content: 'image description' } }] }
      : { error: { message: 'mock error' } }
    return { status, ok: status === 200, text: async () => JSON.stringify(body) }
  }
  process.on('exit', () => process.stderr.write('calls:' + JSON.stringify(calls) + '\\n'))
  await import('./server.mjs')
`

async function analyze(replies, paid = '') {
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'analyze_image', arguments: { prompt: 'describe', image } },
  }
  const child = spawn(process.execPath, ['--input-type=module', '-e', mock], {
    cwd,
    env: {
      ...process.env,
      OPENROUTER_BASE_URL: 'https://example.invalid',
      OPENROUTER_API_KEY: 'test-key',
      VISION_MODELS: 'free-a,free-b',
      VISION_PAID_FALLBACK: paid,
      VISION_ATTEMPTS: '2',
      VISION_PAID_ATTEMPTS: '2',
      MOCK_REPLIES: JSON.stringify(replies),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    stdout += chunk
    if (stdout.includes('\n')) child.stdin.end()
  })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.stdin.write(JSON.stringify(request) + '\n')
  const timer = setTimeout(() => child.kill(), 5000)
  try {
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    assert.equal(status, 0, stderr)
  } finally {
    clearTimeout(timer)
  }
  const { result } = JSON.parse(stdout)
  const calls = JSON.parse(stderr.split('\n').find(line => line.startsWith('calls:')).slice(6))
  return { calls, isError: result.isError ?? false, ...JSON.parse(result.content[0].text) }
}

test('counts a retry on the first model without changing attempts', async () => {
  const result = await analyze([429, 200])
  assert.equal(result.isError, false)
  assert.equal(result.attempts, 1)
  assert.equal(result.requestAttempts, 2)
  assert.deepEqual(result.calls, ['free-a', 'free-a'])
  assert.deepEqual(result.tried, [])
})

test('totals retries across free models and a paid fallback', async () => {
  const result = await analyze([429, 429, 503, 503, 429, 200], 'paid')
  assert.equal(result.isError, false)
  assert.equal(result.attempts, 3)
  assert.equal(result.requestAttempts, 6)
  assert.equal(result.servedModel, 'paid')
  assert.deepEqual(result.tried.map(entry => entry.model), ['free-a', 'free-b'])
  assert.deepEqual(result.calls, ['free-a', 'free-a', 'free-b', 'free-b', 'paid', 'paid'])
})

test('reports the request count after the chain fails', async () => {
  const result = await analyze([429, 429, 503, 503])
  assert.equal(result.isError, true)
  assert.equal(result.requestAttempts, 4)
  assert.deepEqual(result.detail.map(entry => entry.model), ['free-a', 'free-b'])
  assert.deepEqual(result.calls, ['free-a', 'free-a', 'free-b', 'free-b'])
})

test('reports a retry followed by auth failure without trying the next model', async () => {
  const result = await analyze([429, 401])
  assert.equal(result.isError, true)
  assert.equal(result.requestAttempts, 2)
  assert.match(result.error, /auth\/permission/)
  assert.deepEqual(result.calls, ['free-a', 'free-a'])
})
