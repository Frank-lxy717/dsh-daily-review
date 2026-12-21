/**
 * 宿主层自检（编辑器上传附件）：在临时目录里起一个真实的回环 HTTP 服务。
 *
 * 运行：node test-assets.mjs
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'

const root = path.join(os.tmpdir(), 'dr-assets-test-' + Date.now())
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
const server = http.createServer((req, res) => route.handler(req, res))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/api/dsh-daily-review/`

let failures = 0
function check(name, condition, detail) {
  if (condition) console.log('OK   ' + name)
  else {
    failures += 1
    console.log('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail))
  }
}

function todayKey() {
  const now = new Date()
  const pad = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

async function upload(name, date, body, contentType = 'application/octet-stream') {
  const params = new URLSearchParams()
  if (name !== undefined) params.set('name', name)
  if (date !== undefined) params.set('date', date)
  const response = await fetch(base + 'assets/upload?' + params.toString(), {
    method: 'POST',
    headers: { 'content-type': contentType },
    body,
  })
  const buf = Buffer.from(await response.arrayBuffer())
  let json = null
  try { json = JSON.parse(buf.toString('utf8')) } catch { /* not json */ }
  return { status: response.status, json, raw: buf }
}

async function getJson(action, params = {}) {
  const response = await fetch(base + action + '?' + new URLSearchParams(params).toString())
  return { status: response.status, json: await response.json() }
}

async function getBinary(action, params = {}) {
  const response = await fetch(base + action + '?' + new URLSearchParams(params).toString())
  return { status: response.status, type: response.headers.get('content-type'), buf: Buffer.from(await response.arrayBuffer()) }
}

try {
  const date = '2026-12-21'
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 14, 15, 16])
  const pngBytes2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 99, 98, 97])
  const docxBytes = Buffer.from('PK fake docx bytes')

  const r1 = await upload('海报 1.png', date, pngBytes, 'image/png')
  check('upload png (Chinese name with space) -> 200 ok, relative path, size',
    r1.status === 200 && r1.json?.ok === true && r1.json.name === '海报 1.png' && r1.json.dir === date && r1.json.path === '../.assets/2026-12-21/海报 1.png' && r1.json.size === pngBytes.length,
    JSON.stringify(r1.json))
  const disk1 = path.join(root, '.assets', date, '海报 1.png')
  check('uploaded bytes stored under <root>/.assets/<date>/<name>', (await fs.readFile(disk1)).equals(pngBytes))

  const served1 = await getBinary('media', { path: r1.json.path, folder: '素材' })
  check('uploaded image is served back through the media route via its relative path',
    served1.status === 200 && served1.type === 'image/png' && served1.buf.equals(pngBytes), `${served1.status} ${served1.type}`)

  const r2 = await upload('海报 1.png', date, pngBytes2, 'image/png')
  check('same name again never overwrites -> -2 suffix, new bytes in the new file',
    r2.status === 200 && r2.json.name === '海报 1-2.png' && r2.json.path === '../.assets/2026-12-21/海报 1-2.png' &&
    (await fs.readFile(disk1)).equals(pngBytes) && (await fs.readFile(path.join(root, '.assets', date, '海报 1-2.png'))).equals(pngBytes2),
    JSON.stringify(r2.json))

  const r3 = await upload('计算机网络平时作业.docx', date, docxBytes, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  check('upload docx -> ok, stored, returned with relative path (becomes an attachment card on the client)',
    r3.status === 200 && r3.json?.ok === true && r3.json.name === '计算机网络平时作业.docx' && r3.json.path === '../.assets/2026-12-21/计算机网络平时作业.docx' &&
    (await fs.readFile(path.join(root, '.assets', date, '计算机网络平时作业.docx'))).equals(docxBytes),
    JSON.stringify(r3.json))

  const dotdot = await upload('..\\..\\evil.png', date, pngBytes, 'image/png')
  check('path traversal in name is stripped to a safe base name inside the assets folder',
    dotdot.status === 200 && dotdot.json.name === 'evil.png' && !dotdot.json.path.includes('..\\') && dotdot.json.path === '../.assets/2026-12-21/evil.png' &&
    (await fs.readFile(path.join(root, '.assets', date, 'evil.png'))).equals(pngBytes),
    JSON.stringify(dotdot.json))

  const badDate = await upload('note.pdf', '../../outside', Buffer.from('%PDF fake'), 'application/pdf')
  check('invalid date falls back to today, still inside .assets/<today>/',
    badDate.status === 200 && badDate.json.dir === todayKey() && badDate.json.path === `../.assets/${todayKey()}/note.pdf` &&
    (await fs.readFile(path.join(root, '.assets', todayKey(), 'note.pdf'))).toString() === '%PDF fake',
    JSON.stringify(badDate.json))

  const weird = await upload('a:b*c?d#e%f.txt', date, Buffer.from('hello'), 'text/plain')
  check('characters that break markdown/Windows names are replaced by spaces', weird.status === 200 && /^[^\\/:*?"<>|#%]+$/.test(weird.json.name) && weird.json.name === 'a b c d e f.txt', JSON.stringify(weird.json))

  const unnamed = await upload(undefined, date, Buffer.from('hello'), 'text/plain')
  check('missing name falls back to "file"', unnamed.status === 200 && unnamed.json.name === 'file', JSON.stringify(unnamed.json))

  const empty = await upload('empty.txt', date, Buffer.alloc(0), 'text/plain')
  check('empty body -> 400 with empty-file code', empty.status === 400 && empty.json?.code === 'empty-file', `${empty.status} ${empty.raw.toString()}`)

  const overview = await getJson('overview')
  const names = (overview.json?.folders || []).map(folder => folder.name)
  check('.assets stays hidden from the folder list', overview.status === 200 && !names.includes('.assets') && !names.includes('.daily-review'), names.join(','))

  const listing = await getJson('entries', { folder: '学习' })
  const hiddenLeak = (listing.json?.entries || []).length === 0
  check('fresh archive still lists normally after uploads', listing.status === 200 && hiddenLeak, JSON.stringify(listing.json).slice(0, 120))
} finally {
  await new Promise(resolve => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\n附件上传测试全部通过' : `\n失败 ${failures} 项`)
if (failures > 0) process.exitCode = 1
