/**
 * 浏览器层自检（阅读态渲染）：不依赖浏览器，直接加载 client.js 的工厂函数，
 * 用假的 React.createElement 检查渲染出来的节点树，并验证本地链接的点击行为。
 *
 * 运行：node test-client-media.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
const marker = "return { name: 'daily-review-client', inject: ['slots'], apply };"
if (!source.includes(marker)) {
  console.error('FAIL: client.js export marker not found')
  process.exit(1)
}
const patched = source.replace(marker, "return { name: 'daily-review-client', inject: ['slots'], apply, __test: { renderMarkdown, renderInline, destKind, extOf } };")

const fetchCalls = []
const alerts = []
let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ opened: true }) })
let captured = null

const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
  },
}

const sandbox = {
  console,
  URL,
  URLSearchParams,
  setTimeout,
  clearTimeout,
  window: {
    __ModuleLoader__: {
      load(definition) { captured = definition },
    },
    alert(message) { alerts.push(message) },
  },
  fetch: async (url, options) => {
    fetchCalls.push({ url, options })
    return fetchImpl(url, options)
  },
}
vm.createContext(sandbox)
vm.runInContext(patched, sandbox, { filename: 'client.js' })

let failures = 0
function check(name, condition, detail) {
  if (condition) console.log('OK   ' + name)
  else {
    failures += 1
    console.log('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail))
  }
}

if (captured === null) {
  console.error('FAIL: module was not captured')
  process.exit(1)
}
const mod = captured.factory(name => (name === 'react' ? fakeReact : null))
const { renderMarkdown, destKind } = mod.__test
const folder = '素材'
const ctx = { folder }

function walk(node, out = []) {
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (node && typeof node === 'object' && typeof node.type === 'string') {
    out.push(node)
    for (const child of node.children ?? []) walk(child, out)
  }
  return out
}
function nodesOf(tree, type) { return walk(tree).filter(n => n && n.type === type) }

const poster = 'C:/Users/example/Documents/media/poster 1.png'
const audio = 'C:/Users/example/Documents/media/recording 1.m4a'
const md = [
  '![海报](' + poster + ')',
  '',
  '![朗读录音](' + audio + ')',
  '',
  '[听录音](' + audio + ')',
  '',
  '[相对图](图/海报.png)',
  '',
  '![网页图](https://example.com/a.png)',
  '',
  '[网页](https://example.com)',
  '',
  '**加粗** 和 `代码` 和 [旧式链接](http://example.com/x)',
  '',
  '- ![列表图](rel-list.png)',
  '',
  '> ![引用图](rel-quote.png)',
  '',
  '![尖括号路径](<C:/a b/c.png>)',
  '',
  '[本地音频链接](<C:/a b/c 2.mp3>)',
  '',
  '![音频用图语法](D:/media/recording-2.m4a)',
  '',
  '![视频](D:/media/clip.mp4)',
  '',
  '![附件](D:/docs/manual.docx)',
].join('\n')

const tree = renderMarkdown(md, ctx)
const imgs = nodesOf(tree, 'img')
const audios = nodesOf(tree, 'audio')
const videos = nodesOf(tree, 'video')
const links = nodesOf(tree, 'a')

check('images: local images + one external image = 5 img nodes', imgs.length === 5, 'got ' + imgs.length + ' -> ' + imgs.map(i => i.props.src).join(' | '))

const localImg = imgs.find(i => i.props.alt === '海报')
const localImgUrl = localImg ? new URL(localImg.props.src, 'http://127.0.0.1') : null
check('local image goes through the host media route with path + folder',
  localImgUrl !== null && localImgUrl.pathname === '/api/dsh-daily-review/media' && localImgUrl.searchParams.get('path') === poster && localImgUrl.searchParams.get('folder') === folder,
  localImg ? localImg.props.src : 'missing')
check('local image keeps alt and loading=lazy', localImg?.props.alt === '海报' && localImg.props.loading === 'lazy')

const extImg = imgs.find(i => i.props.alt === '网页图')
check('external image used as-is', extImg?.props.src === 'https://example.com/a.png')

check('audio syntax -> <audio controls> node with host URL',
  audios.length === 2 && (() => { const u = new URL(audios[0].props.src, 'http://127.0.0.1'); return u.pathname === '/api/dsh-daily-review/media' && u.searchParams.get('path') === audio && audios[0].props.controls === true })(),
  audios.map(a => a.props.src).join(' | '))
const audioByImageSyntax = audios.find(a => new URL(a.props.src, 'http://127.0.0.1').searchParams.get('path') === 'D:/media/recording-2.m4a')
check('image syntax pointing at an audio file -> inline audio player', audioByImageSyntax !== undefined)
check('video file -> <video controls>', videos.length === 1 && videos[0].props.controls === true)

const localLinks = links.filter(a => typeof a.props.className === 'string' && a.props.className.includes('dr-localLink'))
check('local links (absolute audio, relative image, audio with space, docx attachment) become local links', localLinks.length === 4, 'got ' + localLinks.length + ' -> ' + localLinks.map(a => a.props.title).join(' | '))
const audioLink = localLinks.find(a => a.props.title === '用本机程序打开：' + audio)
check('local link keeps its label and explains hover title', audioLink !== undefined && audioLink.children.includes('听录音'))
const relLink = localLinks.find(a => a.props.title === '用本机程序打开：图/海报.png')
check('relative link keeps the relative destination for the host to resolve', relLink !== undefined)
const externalLink = links.find(a => a.props.href === 'https://example.com')
check('external link still opens in a new tab', externalLink !== undefined && externalLink.props.target === '_blank' && externalLink.props.rel === 'noreferrer noopener')
const oldLink = links.find(a => a.props.href === 'http://example.com/x')
check('old-style external markdown link still works', oldLink !== undefined && oldLink.children.includes('旧式链接'))
check('bold / code still rendered', nodesOf(tree, 'strong').some(n => n.children.includes('加粗')) && nodesOf(tree, 'code').some(n => n.children.includes('代码')))

const listImg = imgs.find(i => i.props.alt === '列表图')
const quoteImg = imgs.find(i => i.props.alt === '引用图')
check('context (folder) reaches images inside list items and blockquotes',
  listImg && new URL(listImg.props.src, 'http://x').searchParams.get('folder') === folder && quoteImg && new URL(quoteImg.props.src, 'http://x').searchParams.get('path') === 'rel-quote.png')
const angleImg = imgs.find(i => i.props.alt === '尖括号路径')
check('angle-bracket destination with spaces is accepted', angleImg && new URL(angleImg.props.src, 'http://x').searchParams.get('path') === 'C:/a b/c.png')

// click behaviour
const clicksBefore = fetchCalls.length
let prevented = 0
audioLink.props.onClick({ preventDefault() { prevented += 1 } })
await new Promise(resolve => setTimeout(resolve, 20))
const openCall = fetchCalls[clicksBefore]
let openBody = null
try { openBody = JSON.parse(openCall.options.body) } catch {}
check('clicking a local link calls POST /api/dsh-daily-review/open with path + folder',
  prevented === 1 && openCall !== undefined && openCall.url === '/api/dsh-daily-review/open' && openCall.options.method === 'POST' && openBody?.path === audio && openBody?.folder === folder,
  JSON.stringify(openCall))
check('no alert on success', alerts.length === 0)

fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({ error: '找不到这个文件：D:/nope.pdf', code: 'media-not-found' }) })
relLink.props.onClick({ preventDefault() {} })
await new Promise(resolve => setTimeout(resolve, 20))
check('a failed open shows an alert with the host message', alerts.length === 1 && alerts[0].includes('打不开这个文件') && alerts[0].includes('找不到这个文件'), JSON.stringify(alerts))

check('destKind: windows drive / file URL / relative are local, http(s)/mailto/data are external',
  destKind('C:/x.png') === 'local' && destKind('file:///C:/x.png') === 'local' && destKind('图/x.png') === 'local' && destKind('https://x.com/a') === 'external' && destKind('mailto:a@b.c') === 'external' && destKind('data:image/png;base64,xx') === 'external')

console.log(failures === 0 ? '\n阅读态渲染测试全部通过' : `\n失败 ${failures} 项`)
if (failures > 0) process.exitCode = 1
