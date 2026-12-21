/**
 * 宿主层自检（本地图片 / 音频 / 文件打开）：在临时目录里起一个真实的回环 HTTP 服务。
 *
 * 运行：node test-media.mjs
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const root = path.join(os.tmpdir(), 'dr-media-test-' + Date.now())
const srcDir = path.join(os.tmpdir(), 'dr-media-src-' + Date.now())
const tools = new Map()
const routes = new Map()
const fakeWebServer = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}
const ctx = {
  webServer: fakeWebServer,
  effect(factory) {
    const disposer = factory()
    return disposer || (() => {})
  },
  inject(_deps, callback) {
    callback(ctx)
  },
  get(name) {
    return name === 'webServer' ? fakeWebServer : undefined
  },
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => tools.delete(definition.name)
    },
  },
  logger: { warn: message => console.log('[warn]', message) },
}

const plugin = await import('./index.js')
plugin.apply(ctx, { rootDir: root, backupDays: 10, trashDays: 7 })
await new Promise(resolve => setTimeout(resolve, 300))

const route = routes.get('/api/dsh-daily-review')
if (route === undefined) {
  console.error('FAIL: route not registered')
  process.exit(1)
}

const server = http.createServer((req, res) => route.handler(req, res))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const base = `${origin}/api/dsh-daily-review/`

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log('OK   ' + name)
  } else {
    failures += 1
    console.log('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail))
  }
}

async function request(method, action, options = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(options.query ?? {})) params.set(key, value)
  const query = params.toString()
  const init = { method }
  if (options.body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(options.body)
  }
  if (options.range !== undefined) init.headers = { ...(init.headers ?? {}), range: options.range }
  const response = await fetch(base + action + (query === '' ? '' : '?' + query), init)
  const buf = Buffer.from(await response.arrayBuffer())
  let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch { /* not json */ }
  return { status: response.status, headers: response.headers, buf, json }
}

try {
  await fs.mkdir(path.join(root, '素材'), { recursive: true })
  await fs.mkdir(srcDir, { recursive: true })
  await fs.writeFile(path.join(srcDir, '海报 1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]))
  await fs.writeFile(path.join(srcDir, '录音 #1.m4a'), Buffer.from('0123456789ABCDEF'))
  await fs.writeFile(path.join(root, '素材', '相对图.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]))
  await fs.writeFile(path.join(root, '素材', 'note.md'), 'not media')

  const png = path.join(srcDir, '海报 1.png')
  const pngWithSpaces = png.replace(/\\/g, '/')
  const r1 = await request('GET', 'media', { query: { path: pngWithSpaces } })
  check('absolute image path (spaces, forward slashes) -> 200 image/png', r1.status === 200 && r1.headers.get('content-type') === 'image/png' && r1.buf.equals(await fs.readFile(png)), `${r1.status} ${r1.headers.get('content-type')} ${r1.buf.length}`)

  const r2 = await request('GET', 'media', { query: { path: png } })
  check('absolute image path (backslashes) -> 200', r2.status === 200 && r2.buf.equals(r1.buf))

  const fileUrl = 'file:///' + pngWithSpaces.split('/').map(encodeURIComponent).join('/').replace(/^([^:]+):/, '$1:')
  const r3 = await request('GET', 'media', { query: { path: fileUrl } })
  check('file:// URL -> 200', r3.status === 200 && r3.buf.equals(r1.buf), `${r3.status} ${fileUrl}`)

  const r4 = await request('GET', 'media', { query: { path: '相对图.png', folder: '素材' } })
  check('relative path resolved against entry folder -> 200', r4.status === 200 && r4.buf.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7])), `${r4.status}`)

  const encodedRelative = await request('GET', 'media', { query: { path: encodeURIComponent('相对图.png'), folder: '素材' } })
  check('percent-encoded relative path -> 200', encodedRelative.status === 200 && encodedRelative.buf.equals(r4.buf), `${encodedRelative.status}`)

  const m4a = path.join(srcDir, '录音 #1.m4a').replace(/\\/g, '/')
  const r5 = await request('GET', 'media', { query: { path: m4a } })
  check('audio file -> 200 audio/mp4 + accept-ranges', r5.status === 200 && r5.headers.get('content-type') === 'audio/mp4' && r5.headers.get('accept-ranges') === 'bytes' && r5.buf.toString() === '0123456789ABCDEF', `${r5.status} ${r5.headers.get('content-type')}`)

  const r6 = await request('GET', 'media', { query: { path: m4a }, range: 'bytes=2-5' })
  check('range request -> 206 with partial bytes', r6.status === 206 && r6.buf.toString() === '2345' && r6.headers.get('content-range') === 'bytes 2-5/16' && r6.headers.get('content-length') === '4', `${r6.status} ${r6.headers.get('content-range')} ${r6.buf.toString()}`)

  const r6b = await request('GET', 'media', { query: { path: m4a }, range: 'bytes=-4' })
  check('suffix range -> 206 last 4 bytes', r6b.status === 206 && r6b.buf.toString() === 'CDEF' && r6b.headers.get('content-range') === 'bytes 12-15/16', `${r6b.status} ${r6b.headers.get('content-range')} ${r6b.buf.toString()}`)

  const r6c = await request('GET', 'media', { query: { path: m4a }, range: 'bytes=999-' })
  check('unsatisfiable range -> 416', r6c.status === 416, `${r6c.status}`)

  const r7 = await request('GET', 'media', { query: { path: 'note.md', folder: '素材' } })
  check('non-media extension -> 415 JSON', r7.status === 415 && r7.json?.code === 'unsupported-media', `${r7.status} ${r7.buf.toString()}`)

  const r8 = await request('GET', 'media', { query: { path: '不存在.png', folder: '素材' } })
  check('missing file -> 404 JSON', r8.status === 404 && r8.json?.code === 'media-not-found', `${r8.status} ${r8.buf.toString()}`)

  const r9 = await request('GET', 'media', { query: { path: '' } })
  check('empty path -> 400 JSON', r9.status === 400 && r9.json?.code === 'invalid-path', `${r9.status}`)

  const r10 = await request('POST', 'open', { body: { path: '不存在.png', folder: '素材' } })
  check('open missing file -> 404 JSON (no program launched)', r10.status === 404 && r10.json?.code === 'media-not-found', `${r10.status} ${r10.buf.toString()}`)

  const r11 = await request('GET', 'overview')
  check('existing routes still work', r11.status === 200 && Array.isArray(r11.json?.folders), `${r11.status}`)
} finally {
  await new Promise(resolve => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\n媒体路由全部通过' : `\n失败 ${failures} 项`)
if (failures > 0) process.exitCode = 1
