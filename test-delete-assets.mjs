/**
 * 宿主层自检（删除条目时清理随文副本）：
 * 相对路径引用、且位于 <归档根>/.assets 下的副本，随 md 一起移入同一回收站桶；
 * 绝对路径 / file:// 引用、其它条目仍在引用的共享副本、.assets 之外的相对路径文件都不删。
 *
 * 运行：node test-delete-assets.mjs
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const root = path.join(os.tmpdir(), 'dr-delete-assets-test-' + Date.now())
const outsideDir = path.join(os.tmpdir(), 'dr-delete-outside-' + Date.now())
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

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

const DATE = '2026-12-21'

async function upload(name, bytes) {
  const params = new URLSearchParams({ name, date: DATE })
  const response = await fetch(base + 'assets/upload?' + params.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  })
  const json = await response.json()
  if (!response.ok || json.ok !== true) throw new Error('upload failed: ' + JSON.stringify(json))
  return json
}

async function createEntry(folder, date, title, body) {
  const response = await fetch(base + 'entry/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder, date, title, body, sections: ['总结'] }),
  })
  const json = await response.json()
  if (!response.ok) throw new Error('entry save failed: ' + JSON.stringify(json))
  return json.entry
}

async function postJson(action, body) {
  const response = await fetch(base + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}

async function getJson(action) {
  const response = await fetch(base + action)
  return { status: response.status, json: await response.json() }
}

async function listTrashBuckets() {
  try {
    return (await fs.readdir(path.join(root, '.daily-review', 'trash'))).sort()
  } catch {
    return []
  }
}

try {
  await fs.mkdir(outsideDir, { recursive: true })
  const assetDir = path.join(root, '.assets', DATE)
  const forward = p => p.replace(/\\/g, '/')

  // ---- 1. relative copy goes with the md; absolute / file:// references stay ----
  const rel = await upload('rel.png', Buffer.from('RELATIVE-COPY'))
  const absKeep = await upload('keep-abs-assets.png', Buffer.from('ABSOLUTE-INSIDE-ASSETS'))
  const urlKeep = await upload('keep-file-url.png', Buffer.from('FILE-URL-IN-ASSETS'))
  const external = path.join(outsideDir, 'external 原图.png')
  await fs.writeFile(external, Buffer.from('EXTERNAL-ORIGINAL'))
  const absInside = forward(path.join(assetDir, 'keep-abs-assets.png'))
  const absExternal = forward(external)
  const fileUrl = pathToFileURL(path.join(assetDir, 'keep-file-url.png')).href
  const e1 = await createEntry('学习', DATE, '', [
    '## 总结',
    '![相对副本](<' + rel.path + '>)',
    '![绝对路径引用的副本](' + absInside + ')',
    '![绝对路径的原件](' + absExternal + ')',
    '![file URL 的副本](' + fileUrl + ')',
  ].join('\n\n'))
  const d1 = await postJson('entry/delete', { id: e1.id })
  const del1 = d1.json?.deleted
  check('delete entry: md trashed, relative .assets copy moved',
    d1.status === 200 && del1?.trashed === true && del1.assetsMoved?.includes(DATE + '/rel.png') && del1.assetsFailed?.length === 0,
    JSON.stringify(d1.json))
  check('relative copy no longer sits in .assets', !(await exists(path.join(assetDir, 'rel.png'))))
  check('absolute reference inside .assets is kept', await exists(path.join(assetDir, 'keep-abs-assets.png')))
  check('absolute reference to an external original is kept', await exists(external) && (await fs.readFile(external, 'utf8')) === 'EXTERNAL-ORIGINAL')
  check('file:// reference inside .assets is kept', await exists(path.join(assetDir, 'keep-file-url.png')))
  const buckets1 = await listTrashBuckets()
  const bucket1 = buckets1[buckets1.length - 1]
  const trashedMd1 = bucket1 === undefined ? false : await exists(path.join(root, '.daily-review', 'trash', bucket1, e1.folder, e1.file))
  const trashedAsset1 = bucket1 === undefined ? false : await exists(path.join(root, '.daily-review', 'trash', bucket1, '.assets', DATE, 'rel.png'))
  check('md and its copied asset land in the same trash bucket (recoverable until trash retention)',
    trashedMd1 && trashedAsset1 && (await fs.readFile(path.join(root, '.daily-review', 'trash', bucket1, '.assets', DATE, 'rel.png'), 'utf8')) === 'RELATIVE-COPY',
    JSON.stringify({ bucket1, trashedMd1, trashedAsset1 }))
  check('absolute-referenced copies are not in the trash bucket',
    bucket1 !== undefined && !(await exists(path.join(root, '.daily-review', 'trash', bucket1, '.assets', DATE, 'keep-abs-assets.png'))) && !(await exists(path.join(root, '.daily-review', 'trash', bucket1, '.assets', DATE, 'keep-file-url.png'))))

  // ---- 2. a copy still used by another entry stays; deleting the last user removes it ----
  const shared = await upload('shared.png', Buffer.from('SHARED'))
  const ref = '![共享](<' + shared.path + '>)'
  const e2a = await createEntry('学习', '2026-12-22', 'A', '## 总结\n\n' + ref)
  const e2b = await createEntry('学习', '2026-12-23', 'B', '## 总结\n\n' + ref)
  const d2a = await postJson('entry/delete', { id: e2a.id })
  check('deleting one of two entries does not delete their shared copy',
    d2a.status === 200 && d2a.json.deleted.assetsMoved.length === 0 && await exists(path.join(assetDir, 'shared.png')),
    JSON.stringify(d2a.json))
  const d2b = await postJson('entry/delete', { id: e2b.id })
  check('deleting the last entry that uses the copy removes it',
    d2b.status === 200 && d2b.json.deleted.assetsMoved.includes(DATE + '/shared.png') && !(await exists(path.join(assetDir, 'shared.png'))),
    JSON.stringify(d2b.json))

  // ---- 3. relative paths outside .assets are never touched ----
  const localOriginal = path.join(root, '学习', '同目录原图.png')
  await fs.writeFile(localOriginal, Buffer.from('LOCAL-ORIGINAL'))
  const outsideFile = path.join(outsideDir, 'outside.png')
  await fs.writeFile(outsideFile, Buffer.from('OUTSIDE'))
  const relOutside = path.relative(path.join(root, '学习'), outsideFile).split(path.sep).join('/')
  const e3 = await createEntry('学习', '2026-12-24', 'C', '## 总结\n\n![同目录](同目录原图.png)\n\n![跳出归档](<' + relOutside + '>)')
  const d3 = await postJson('entry/delete', { id: e3.id })
  check('relative files outside .assets (same folder or escaping via ..) are kept',
    d3.status === 200 && d3.json.deleted.assetsMoved.length === 0 && await exists(localOriginal) && await exists(outsideFile),
    JSON.stringify(d3.json))

  // ---- 4. code examples do not count as references ----
  const codeOnly = await upload('code-only.png', Buffer.from('CODE'))
  const inlineOnly = await upload('inline-only.png', Buffer.from('INLINE'))
  const e4 = await createEntry('学习', '2026-12-25', 'D', [
    '## 总结',
    '示例：',
    '```markdown',
    '![示例](<' + codeOnly.path + '>)',
    '```',
    '行内写法 `![行内](<' + inlineOnly.path + '>)` 只是举例。',
  ].join('\n'))
  const d4 = await postJson('entry/delete', { id: e4.id })
  check('fenced code blocks and inline code do not trigger asset deletion',
    d4.status === 200 && d4.json.deleted.assetsMoved.length === 0 && await exists(path.join(assetDir, 'code-only.png')) && await exists(path.join(assetDir, 'inline-only.png')),
    JSON.stringify(d4.json))

  // ---- 5. percent-encoded relative path still resolves to the copy ----
  const encodedUpload = await upload('中文 图.png', Buffer.from('ENCODED'))
  const encodedDest = encodeURI('../.assets/' + DATE + '/中文 图.png')
  const e5 = await createEntry('学习', '2026-12-26', 'E', '## 总结\n\n![编码路径](<' + encodedDest + '>)')
  const d5 = await postJson('entry/delete', { id: e5.id })
  check('percent-encoded relative path deletes its copy', d5.status === 200 && d5.json.deleted.assetsMoved.includes(DATE + '/中文 图.png') && !(await exists(path.join(assetDir, '中文 图.png'))), JSON.stringify(d5.json))

  // ---- 6. missing copy does not block deleting the md ----
  const e6 = await createEntry('学习', '2026-12-27', 'F', '## 总结\n\n![已经不在](<' + encodedDest + '>)')
  const d6 = await postJson('entry/delete', { id: e6.id })
  check('missing copy is skipped and the md still deletes cleanly', d6.status === 200 && d6.json.deleted.trashed === true && d6.json.deleted.assetsMoved.length === 0 && d6.json.deleted.assetsFailed.length === 0, JSON.stringify(d6.json))

  // ---- 7. deleting a whole folder cleans relative copies of its entries too ----
  const overview = await getJson('overview')
  const workFolder = overview.json.folders.find(folder => folder.name === '工作')
  const folderRel = await upload('folder-rel.png', Buffer.from('FOLDER-REL'))
  const folderAbs = await upload('folder-abs.png', Buffer.from('FOLDER-ABS'))
  const absFolder = forward(path.join(assetDir, 'folder-abs.png'))
  const e7 = await createEntry('工作', DATE, '', '## 总结\n\n![相对](<' + folderRel.path + '>)\n\n![绝对](' + absFolder + ')')
  const d7 = await postJson('folders/delete', { id: workFolder.id })
  check('deleting a folder trashes its md files and their relative .assets copies, keeping absolute ones',
    d7.status === 200 && d7.json.deleted.moved === 1 && d7.json.deleted.assetsMoved.includes(DATE + '/folder-rel.png') &&
    !(await exists(path.join(assetDir, 'folder-rel.png'))) && await exists(path.join(assetDir, 'folder-abs.png')) && !(await exists(path.join(root, '工作'))),
    JSON.stringify(d7.json))

  // ---- 8. date directory gets pruned when its last file is gone, .assets root stays ----
  const pruneParams = new URLSearchParams({ name: 'only.png', date: '2026-12-30' })
  const pruneRes = await fetch(base + 'assets/upload?' + pruneParams.toString(), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('ONLY') })
  const pruneJson = await pruneRes.json()
  const e8 = await createEntry('学习', '2026-12-28', 'G', '## 总结\n\n![独一份](<' + pruneJson.path + '>)')
  const d8 = await postJson('entry/delete', { id: e8.id })
  check('empty date directory is pruned while other dates and the .assets root stay',
    d8.status === 200 && d8.json.deleted.assetsMoved.includes('2026-12-30/only.png') &&
    !(await exists(path.join(root, '.assets', '2026-12-30'))) && await exists(path.join(root, '.assets', DATE)) && await exists(path.join(root, '.assets')),
    JSON.stringify({ del: d8.json }))
} finally {
  await new Promise(resolve => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {})
}

console.log(failures === 0 ? '\n删除条目连带清理副本测试全部通过' : `\n失败 ${failures} 项`)
if (failures > 0) process.exitCode = 1
