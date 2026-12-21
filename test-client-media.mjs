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
const patched = source.replace(marker, "return { name: 'daily-review-client', inject: ['slots'], apply, __test: { renderMarkdown, renderInline, destKind, extOf, attachmentInfo, fileNameOf, AudioPlayer, formatTime, ImageLightbox, markdownForAsset, pastedFileName, tagsFromBody, summaryLabelOf, summaryTextOf, buildEntryMarkdown, appendTasksToBody, ReviewDock, EntryCard } };")

const fetchCalls = []
const alerts = []
let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ opened: true }) })
let captured = null

const hookRuntime = { states: [], refs: [], effects: [], index: 0 }
const windowListeners = new Map()
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
  },
  useState(initial) {
    const i = hookRuntime.index++
    if (!(i in hookRuntime.states)) hookRuntime.states[i] = typeof initial === 'function' ? initial() : initial
    const set = value => { hookRuntime.states[i] = typeof value === 'function' ? value(hookRuntime.states[i]) : value }
    return [hookRuntime.states[i], set]
  },
  useRef(initial) {
    const i = hookRuntime.index++
    if (!(i in hookRuntime.refs)) hookRuntime.refs[i] = { current: initial }
    return hookRuntime.refs[i]
  },
  useEffect(fn) { hookRuntime.index++; hookRuntime.effects.push(fn) },
  useMemo(factory) { return factory() },
  useCallback(fn) { return fn },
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
    addEventListener(type, handler) { const list = windowListeners.get(type) || []; list.push(handler); windowListeners.set(type, list) },
    removeEventListener(type, handler) { const list = windowListeners.get(type) || []; const at = list.indexOf(handler); if (at >= 0) list.splice(at, 1) },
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
const { renderMarkdown, renderInline, destKind, attachmentInfo, fileNameOf, AudioPlayer, formatTime, ImageLightbox, markdownForAsset, pastedFileName, tagsFromBody, summaryLabelOf, summaryTextOf, buildEntryMarkdown, appendTasksToBody, ReviewDock, EntryCard } = mod.__test
const folder = '素材'
const ctx = { folder }

function walk(node, out = []) {
  if (Array.isArray(node)) { for (const item of node) walk(item, out); return out }
  if (node && typeof node === 'object' && (typeof node.type === 'string' || typeof node.type === 'function')) {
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
  '',
  '[打开word文档](<D:/docs/quarterly report.docx>)',
  '',
  '[预算表](D:/docs/预算 2027.xlsx)',
  '',
  '[说明书](D:/docs/manual.pdf)',
  '',
  '[素材包](D:/docs/assets.zip)',
].join('\n')

const tree = renderMarkdown(md, ctx)
const imgs = nodesOf(tree, 'img')
const videos = nodesOf(tree, 'video')
const links = nodesOf(tree, 'a')
const cards = links.filter(a => typeof a.props.className === 'string' && a.props.className.includes('dr-fileCard'))
const audioPlayers = walk(tree).filter(n => typeof n.type === 'function' && n.type.name === 'AudioPlayer')

check('images: local images + one external image = 5 img nodes', imgs.length === 5, 'got ' + imgs.length + ' -> ' + imgs.map(i => i.props.src).join(' | '))

const localImg = imgs.find(i => i.props.alt === '海报')
const localImgUrl = localImg ? new URL(localImg.props.src, 'http://127.0.0.1') : null
check('local image goes through the host media route with path + folder',
  localImgUrl !== null && localImgUrl.pathname === '/api/dsh-daily-review/media' && localImgUrl.searchParams.get('path') === poster && localImgUrl.searchParams.get('folder') === folder,
  localImg ? localImg.props.src : 'missing')
check('local image keeps alt and loading=lazy', localImg?.props.alt === '海报' && localImg.props.loading === 'lazy')

const extImg = imgs.find(i => i.props.alt === '网页图')
check('external image used as-is', extImg?.props.src === 'https://example.com/a.png')

check('audio syntax -> custom AudioPlayer card with host URL and file name as title',
  audioPlayers.length === 2 && (() => { const u = new URL(audioPlayers[0].props.src, 'http://127.0.0.1'); return u.pathname === '/api/dsh-daily-review/media' && u.searchParams.get('path') === audio && audioPlayers[0].props.title === 'recording 1.m4a' })(),
  audioPlayers.map(a => a.props.src).join(' | '))
const audioByImageSyntax = audioPlayers.find(p => new URL(p.props.src, 'http://127.0.0.1').searchParams.get('path') === 'D:/media/recording-2.m4a')
check('image syntax pointing at an audio file -> custom audio card titled by file name', audioByImageSyntax !== undefined && audioByImageSyntax.props.title === 'recording-2.m4a')
check('video file -> <video controls>', videos.length === 1 && videos[0].props.controls === true)

const localLinks = links.filter(a => typeof a.props.className === 'string' && a.props.className.includes('dr-localLink'))
check('local links (absolute audio, relative image, audio with space) stay plain local links', localLinks.length === 3, 'got ' + localLinks.length + ' -> ' + localLinks.map(a => a.props.title).join(' | '))
const audioLink = localLinks.find(a => a.props.title === '用本机程序打开：' + audio)
check('local link keeps its label and explains hover title', audioLink !== undefined && audioLink.children.includes('听录音'))
const relLink = localLinks.find(a => a.props.title === '用本机程序打开：图/海报.png')
check('relative link keeps the relative destination for the host to resolve', relLink !== undefined)

check('document links become attachment cards (image-syntax docx, link-syntax docx with space, xlsx, pdf, zip)', cards.length === 5, 'got ' + cards.length + ' -> ' + cards.map(a => a.props.title).join(' | '))
const quarterly = cards.find(c => c.props.title === '用本机程序打开：D:/docs/quarterly report.docx')
const quarterParts = quarterly ? walk(quarterly) : []
const quarterBadge = quarterParts.find(n => typeof n.props.className === 'string' && n.props.className.includes('dr-fileIcon'))
const quarterName = quarterParts.find(n => n.props.className === 'dr-fileName')
const quarterMeta = quarterParts.find(n => n.props.className === 'dr-fileMeta')
const quarterAction = quarterParts.find(n => n.props.className === 'dr-fileAction')
check('docx card shows W badge, the file name (not the link label), Word type and open hint',
  quarterBadge !== undefined && quarterBadge.children.includes('W') && quarterBadge.props.className.includes('dr-fileIcon-word') &&
  quarterName !== undefined && quarterName.children.includes('quarterly report.docx') &&
  quarterMeta !== undefined && quarterMeta.children.includes('Word 文档') &&
  quarterAction !== undefined && quarterAction.children.includes('打开 ↗'),
  JSON.stringify({ badge: quarterBadge?.children, name: quarterName?.children, meta: quarterMeta?.children, action: quarterAction?.children }))
const manualCard = cards.find(c => c.props.title === '用本机程序打开：D:/docs/manual.docx')
check('docx written with image syntax also becomes a card titled by its file name', manualCard !== undefined && walk(manualCard).some(n => n.props.className === 'dr-fileName' && n.children.includes('manual.docx')))
const xlsxInfo = attachmentInfo('D:/docs/预算 2027.xlsx', '预算表')
const pdfInfo = attachmentInfo('D:/docs/manual.pdf', '说明书')
const zipInfo = attachmentInfo('D:/docs/assets.zip', '素材包')
check('xlsx -> green X / Excel 表格', xlsxInfo.tone === 'excel' && xlsxInfo.badge === 'X' && xlsxInfo.label === 'Excel 表格' && xlsxInfo.small === false && xlsxInfo.name === '预算 2027.xlsx')
check('pdf -> PDF badge / PDF 文档 (small text)', pdfInfo.tone === 'pdf' && pdfInfo.badge === 'PDF' && pdfInfo.label === 'PDF 文档' && pdfInfo.small === true)
check('zip -> ZIP badge / 压缩包 (small text)', zipInfo.tone === 'archive' && zipInfo.badge === 'ZIP' && zipInfo.label === '压缩包' && zipInfo.small === true)
check('Windows backslash path -> file name is the last segment, label "打开word文档" is ignored',
  fileNameOf('C:\\Users\\example\\Documents\\计算机网络平时作业.docx', '打开word文档') === '计算机网络平时作业.docx')
const winDocInfo = attachmentInfo('C:\\Users\\example\\Documents\\计算机网络平时作业.docx', '打开word文档')
check('Windows backslash docx -> W / Word 文档', winDocInfo.tone === 'word' && winDocInfo.badge === 'W' && winDocInfo.name === '计算机网络平时作业.docx')
const encodedInfo = attachmentInfo('file:///C:/Docs/%E6%8A%A5%E5%91%8A.pdf', '')
check('percent-encoded file:// URL is decoded for the card title', encodedInfo.name === '报告.pdf' && encodedInfo.tone === 'pdf')
const mdInfo = attachmentInfo('notes/说明.md', '说明')
check('markdown file -> text tone T / 文本文件', mdInfo.tone === 'text' && mdInfo.badge === 'T' && mdInfo.label === '文本文件')
const otherInfo = attachmentInfo('D:/data/archive.xyz', '未知附件')
check('unknown extension -> neutral badge with upper-case extension', otherInfo.tone === 'file' && otherInfo.badge === 'XYZ' && otherInfo.small === true && otherInfo.label === 'XYZ 文件' && otherInfo.name === 'archive.xyz')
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

const cardClickBefore = fetchCalls.length
quarterly.props.onClick({ preventDefault() {} })
await new Promise(resolve => setTimeout(resolve, 20))
const cardCall = fetchCalls[cardClickBefore]
let cardBody = null
try { cardBody = JSON.parse(cardCall.options.body) } catch {}
check('clicking the docx card calls POST /api/dsh-daily-review/open with the path and folder',
  cardCall !== undefined && cardCall.url === '/api/dsh-daily-review/open' && cardCall.options.method === 'POST' &&
  cardBody?.path === 'D:/docs/quarterly report.docx' && cardBody?.folder === folder,
  JSON.stringify(cardCall))
check('card click shows no alert on success', alerts.length === 0)

fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({ error: '找不到这个文件：D:/nope.pdf', code: 'media-not-found' }) })
relLink.props.onClick({ preventDefault() {} })
await new Promise(resolve => setTimeout(resolve, 20))
check('a failed open shows an alert with the host message', alerts.length === 1 && alerts[0].includes('打不开这个文件') && alerts[0].includes('找不到这个文件'), JSON.stringify(alerts))

check('destKind: windows drive / file URL / relative are local, http(s)/mailto/data are external',
  destKind('C:/x.png') === 'local' && destKind('file:///C:/x.png') === 'local' && destKind('图/x.png') === 'local' && destKind('https://x.com/a') === 'external' && destKind('mailto:a@b.c') === 'external' && destKind('data:image/png;base64,xx') === 'external')

// custom audio card (invoked directly with a tiny hook runtime)
check('formatTime renders m:ss, h:mm:ss and clamps invalid values',
  formatTime(0) === '0:00' && formatTime(5) === '0:05' && formatTime(65) === '1:05' && formatTime(3600) === '1:00:00' && formatTime(754.9) === '12:34' && formatTime(NaN) === '0:00' && formatTime(-3) === '0:00')

function byClass(node, className) {
  return walk(node).filter(n => typeof n.props?.className === 'string' && n.props.className.split(' ').includes(className))
}

hookRuntime.index = 0
hookRuntime.states.length = 0
hookRuntime.refs.length = 0
const audioTitle = '10月22日 23.m4a'
const audioSrc = '/api/dsh-daily-review/media?path=D%3A%2Faudio%2Fclip.m4a'
const audioUi = AudioPlayer({ src: audioSrc, title: audioTitle })
const audioCard = byClass(audioUi, 'dr-audioCard')[0]
const audioSource = byClass(audioUi, 'dr-audioSource')[0]
const audioBtn = byClass(audioUi, 'dr-audioBtn')[0]
const audioName = byClass(audioUi, 'dr-audioName')[0]
const audioTime = byClass(audioUi, 'dr-audioTime')[0]
const audioRange = byClass(audioUi, 'dr-audioRange')[0]
check('audio card: rounded wrapper, hidden <audio> source, round play button',
  audioCard !== undefined && audioCard.props.className === 'dr-audioCard' &&
  audioSource !== undefined && audioSource.type === 'audio' && audioSource.props.src === audioSrc && audioSource.props.preload === 'metadata' && audioSource.props.controls === undefined &&
  audioBtn !== undefined && audioBtn.type === 'button' && audioBtn.props.title === '播放' && audioBtn.props['aria-label'] === '播放' && byClass(audioBtn, 'dr-audioBtn').length === 1 && walk(audioBtn).some(n => n.type === 'svg'))
check('audio card: file name, 0:00 / 0:00 and disabled progress before metadata',
  audioName !== undefined && audioName.children.includes(audioTitle) && audioName.props.title === audioTitle &&
  audioTime !== undefined && audioTime.children.includes('0:00 / 0:00') &&
  audioRange !== undefined && audioRange.type === 'input' && audioRange.props.type === 'range' && audioRange.props.disabled === true &&
  audioRange.props.value === 0 && audioRange.props.max === 1 && audioRange.props.style['--dr-audio-progress'] === '0.00%')

const fakeAudio = {
  currentTime: 0,
  paused: true,
  ended: false,
  playCalls: 0,
  pauseCalls: 0,
  play() { this.playCalls += 1; this.paused = false; return Promise.resolve() },
  pause() { this.pauseCalls += 1; this.paused = true },
}
hookRuntime.refs[0].current = fakeAudio

// second render: playing, 32.5s long, at 12.25s
hookRuntime.states[1] = true
hookRuntime.states[2] = 32.5
hookRuntime.states[3] = 12.25
hookRuntime.index = 0
const playingUi = AudioPlayer({ src: audioSrc, title: audioTitle })
const playingCard = byClass(playingUi, 'dr-audioCard')[0]
const pauseBtn = byClass(playingUi, 'dr-audioBtn')[0]
const playingTime = byClass(playingUi, 'dr-audioTime')[0]
const playingRange = byClass(playingUi, 'dr-audioRange')[0]
check('playing state: pause icon/title, elapsed time, enabled range and progress width',
  playingCard.props.className.includes('dr-audioPlaying') && pauseBtn.props.title === '暂停' && pauseBtn.props['aria-label'] === '暂停' &&
  playingTime.children.includes('0:12 / 0:32') && playingRange.props.disabled === false && playingRange.props.max === 32.5 && playingRange.props.value === 12.25 &&
  Math.abs(parseFloat(playingRange.props.style['--dr-audio-progress']) - 37.69) < 0.01,
  JSON.stringify({ cls: playingCard.props.className, time: playingTime.children, range: playingRange.props.disabled, p: playingRange.props.style }))

fakeAudio.paused = false
await pauseBtn.props.onClick()
check('play button pauses the underlying <audio>', fakeAudio.pauseCalls === 1 && fakeAudio.paused === true)

playingRange.props.onChange({ target: { value: '10.5' } })
check('dragging the range seeks the underlying <audio> and updates current time', fakeAudio.currentTime === 10.5 && hookRuntime.states[3] === 10.5, JSON.stringify({ t: fakeAudio.currentTime, s: hookRuntime.states[3] }))

await pauseBtn.props.onClick()
await new Promise(resolve => setTimeout(resolve, 0))
check('play button resumes playback when paused', fakeAudio.playCalls === 1 && fakeAudio.paused === false)

hookRuntime.states[1] = false
hookRuntime.states[2] = 0
hookRuntime.states[3] = 0
hookRuntime.states[4] = '这个音频播放不了，可能格式不支持或文件已移动。'
hookRuntime.index = 0
const failedUi = AudioPlayer({ src: audioSrc, title: audioTitle })
const failedCard = byClass(failedUi, 'dr-audioCard')[0]
const failedError = byClass(failedUi, 'dr-audioError')[0]
check('failed state: error class and message shown under the progress bar', failedCard.props.className.includes('dr-audioFailed') && failedError !== undefined && failedError.children.includes('这个音频播放不了，可能格式不支持或文件已移动。'))

// image registration + lightbox
const openedIndexes = []
const galleryCtx = { folder, images: [], onImageOpen: index => openedIndexes.push(index) }
const zoomTree = renderMarkdown('![第一张](a.png)\n\n![第二张](https://example.com/b.png)', galleryCtx)
const zoomImgs = nodesOf(zoomTree, 'img')
check('reader context registers images in order and marks them zoomable',
  zoomImgs.length === 2 && galleryCtx.images.length === 2 && galleryCtx.images[0].src.includes('/api/dsh-daily-review/media?') && galleryCtx.images[1].src === 'https://example.com/b.png' &&
  zoomImgs.every(img => img.props.className.includes('dr-imgZoomable') && img.props.title === '点击看大图' && typeof img.props.onClick === 'function'))
zoomImgs[1].props.onClick()
check('clicking an image asks the reader to open that image index', openedIndexes.length === 1 && openedIndexes[0] === 1, JSON.stringify(openedIndexes))

function freshHooks() {
  hookRuntime.index = 0
  hookRuntime.states.length = 0
  hookRuntime.refs.length = 0
  hookRuntime.effects.length = 0
  windowListeners.clear()
}

const gallery = [
  { src: '/api/dsh-daily-review/media?path=a.png', alt: '海报 A' },
  { src: 'https://example.com/b.png', alt: '海报 B' },
  { src: '/api/dsh-daily-review/media?path=c.jpg', alt: '' },
]
let closedCount = 0
const closeLightbox = () => { closedCount += 1 }
freshHooks()
let lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
let lbButtons = nodesOf(lb, 'button')
let lbImg = nodesOf(lb, 'img')[0]
let countText = byClass(lb, 'dr-lightboxCount')[0]
let caption = byClass(lb, 'dr-lightboxCaption')[0]
const findBtn = (tree, title) => nodesOf(tree, 'button').find(button => button.props.title === title)
check('lightbox opens on the clicked image: counter, caption, fit image, 4 controls (prev/next/zoom/close)',
  byClass(lb, 'dr-lightbox').length === 1 && countText.children.includes('1 / 3') &&
  lbImg.props.src === gallery[0].src && lbImg.props.alt === '海报 A' && !lbImg.props.className.includes('Actual') &&
  caption.children.includes('海报 A') && lbButtons.length === 4 &&
  findBtn(lb, '上一张（←）') !== undefined && findBtn(lb, '下一张（→）') !== undefined &&
  findBtn(lb, '关闭（Esc）') !== undefined && nodesOf(lb, 'button').some(b => b.children.includes('1:1')))

findBtn(lb, '下一张（→）').props.onClick({ stopPropagation() {} })
hookRuntime.index = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
lbImg = nodesOf(lb, 'img')[0]
check('next button moves to image 2 / 3 with its caption', byClass(lb, 'dr-lightboxCount')[0].children.includes('2 / 3') && lbImg.props.src === gallery[1].src && lbImg.props.alt === '海报 B')

lbImg.props.onClick()
hookRuntime.index = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
lbImg = nodesOf(lb, 'img')[0]
check('clicking the image toggles actual size; the zoom button switches to "适应窗口"',
  lbImg.props.className.includes('dr-lightboxImgActual') && byClass(lb, 'dr-lightboxStageActual').length === 1 &&
  findBtn(lb, '适应窗口') !== undefined)

// keyboard: mount registers listener, arrows step and wrap around, Esc closes
freshHooks()
closedCount = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
const cleanups = hookRuntime.effects.map(fn => fn())
let keydown = windowListeners.get('keydown') || []
check('lightbox mounts one window keydown listener', keydown.length === 1)
const pressKey = key => keydown[0]({ key, preventDefault() {} })
pressKey('ArrowRight')
hookRuntime.index = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
check('ArrowRight goes to the next image', byClass(lb, 'dr-lightboxCount')[0].children.includes('2 / 3'))
pressKey('ArrowLeft')
hookRuntime.index = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
check('ArrowLeft goes back', byClass(lb, 'dr-lightboxCount')[0].children.includes('1 / 3'))
pressKey('ArrowLeft')
hookRuntime.index = 0
lb = ImageLightbox({ images: gallery, index: 0, onClose: closeLightbox })
check('ArrowLeft on the first image wraps to the last', byClass(lb, 'dr-lightboxCount')[0].children.includes('3 / 3'))
pressKey('Escape')
check('Escape calls onClose', closedCount === 1, 'closedCount=' + closedCount)
for (const dispose of cleanups) if (typeof dispose === 'function') dispose()
keydown = windowListeners.get('keydown') || []
check('unmount removes the keydown listener', keydown.length === 0)
freshHooks()

// asset import helpers
const assetImg = markdownForAsset({ name: 'poster 1.PNG', path: '../.assets/2026-12-21/poster 1.PNG' })
const assetDoc = markdownForAsset({ name: '计算机网络平时作业.docx', path: '../.assets/2026-12-21/计算机网络平时作业.docx' })
const assetAudio = markdownForAsset({ name: '10月22日 23.m4a', path: '../.assets/2026-12-21/10月22日 23.m4a' })
check('markdownForAsset: image/audio use ![]() with angle-bracket relative path; docs use []() for the attachment card',
  assetImg === '![poster 1.PNG](<../.assets/2026-12-21/poster 1.PNG>)' &&
  assetAudio === '![10月22日 23.m4a](<../.assets/2026-12-21/10月22日 23.m4a>)' &&
  assetDoc === '[计算机网络平时作业.docx](<../.assets/2026-12-21/计算机网络平时作业.docx>)',
  JSON.stringify({ assetImg, assetDoc, assetAudio }))
const insertedTree = renderMarkdown(assetImg + '\n' + assetAudio + '\n' + assetDoc, { folder })
check('inserted markdown renders as image, custom audio card and attachment card', nodesOf(insertedTree, 'img').length === 1 && walk(insertedTree).some(n => typeof n.type === 'function' && n.type.name === 'AudioPlayer') && nodesOf(insertedTree, 'a').some(a => a.props.className === 'dr-fileCard' && byClass(a, 'dr-fileName')[0]?.children.includes('计算机网络平时作业.docx')))
check('pasted screenshots get a timestamped name with extension from MIME type', /^粘贴-\d{8}-\d{6}\.png$/.test(pastedFileName({ type: 'image/png', name: 'image.png' })) && /^粘贴-\d{8}-\d{6}\.jpg$/.test(pastedFileName({ type: 'image/jpeg', name: 'whatever' })) && /^粘贴-\d{8}-\d{6}\.dat$/.test(pastedFileName({ type: '', name: 'clip.dat' })), pastedFileName({ type: 'image/png', name: 'image.png' }))

// ---- 1.6: tasks, tags, summaries, preview order ----
let toggledLine = -1
let searchedTag = ''
const taskTree = renderMarkdown('## 待办\n\n- [ ] 没做完\n- [x] 做完了\n', { folder, onToggleTask: line => { toggledLine = line }, onSearchTag: tag => { searchedTag = tag } })
const taskRows = nodesOf(taskTree, 'div').filter(node => String(node.props.className || '').includes('dr-taskRow'))
const taskInputs = nodesOf(taskTree, 'input').filter(node => node.props.type === 'checkbox')
check('checklist rows render as real checkboxes with done styling', taskRows.length === 2 && taskInputs.length === 2 && taskInputs[0].props.checked === false && taskInputs[1].props.checked === true && String(taskRows[1].props.className).includes('dr-taskDone'))
taskInputs[0].props.onChange()
check('clicking a checklist row reports its original markdown line', toggledLine === 2, 'line=' + toggledLine)
const tagInline = renderInline('记一句 @工作 和 @灵感 还有 `@示例`', 't', { onSearchTag: tag => { searchedTag = tag } })
const tagButtons = tagInline.filter(node => node && typeof node === 'object' && String(node.props?.className || '').includes('dr-tag'))
tagButtons[0]?.props.onClick()
check('@topics render as clickable tags and code spans stay code', tagButtons.length === 2 && searchedTag === '工作' && tagInline.some(node => node && typeof node === 'object' && node.type === 'code'))
check('tagsFromBody ignores inline/fenced code', JSON.stringify(tagsFromBody('正文 @工作 和 `@示例`\n```\n@代码\n```')) === JSON.stringify(['工作']))
check('summary labels distinguish AI / local fallback / manual', summaryLabelOf({ summarySource: 'ai' }) === 'AI 摘要' && summaryLabelOf({ summarySource: 'local' }) === '自动摘要' && summaryLabelOf({ summarySource: 'user' }) === '我的摘要' && summaryTextOf({ summaryPending: true }) === 'AI 正在整理摘要…')
const exported = buildEntryMarkdown({ date: '2026-12-22', title: '标题', folder: '工作', sections: ['今天怎么样'], created: 'c', updated: 'u', body: '正文\n', summary: '一句话摘要。', summarySource: 'user', summaryUpdated: '2026-12-22T10:00:00+08:00' })
check('exported markdown keeps the manual summary', exported.includes('summary: "一句话摘要。"') && exported.includes('summary_source: user') && exported.includes('summary_updated:'))
const mergedTasks = appendTasksToBody('## 今天怎么样\n\n还行。\n\n## 待办\n\n- [ ] 已经有的\n', ['已经有的', '新任务'])
check('carry-over appends only missing tasks under 待办', mergedTasks.added === 1 && mergedTasks.body.includes('- [ ] 新任务') && (mergedTasks.body.match(/已经有的/g) || []).length === 1)
const noTodo = appendTasksToBody('## 今天怎么样\n\n还行。\n', ['新任务'])
check('carry-over creates a 待办 section when the template has none', noTodo.added === 1 && noTodo.body.includes('## 待办\n\n- [ ] 新任务'))
const sampleEntry = { id: '学习/2026-12-22.md', folder: '学习', date: '2026-12-22', title: '新笔记', summary: '这是 AI 摘要。', summarySource: 'ai', excerpt: '这是正文节选。', words: 12, sections: ['今天怎么样'], body: '这是正文节选。\n@学习', created: '2026-12-22T10:00:00+08:00', updated: '2026-12-22T10:00:00+08:00' }
const entryCard = EntryCard({ entry: sampleEntry, onOpen() {} })
const cardClasses = entryCard.children.map(child => child && child.props ? child.props.className : '')
check('folder preview shows AI summary before body excerpt', cardClasses.indexOf('dr-entrySummary') >= 0 && cardClasses.indexOf('dr-entrySummary') < cardClasses.indexOf('dr-entryBody') && byClass(entryCard, 'dr-entrySummaryText')[0]?.children.includes('这是 AI 摘要。'), JSON.stringify(cardClasses))
const manualPreviewCard = EntryCard({ entry: { ...sampleEntry, summary: '手改摘要', summarySource: 'user' }, onOpen() {} })
check('manual summary gets its own label in preview', String(byClass(manualPreviewCard, 'dr-entrySummary')[0].props.className).includes('dr-entrySummaryManual') && byClass(manualPreviewCard, 'dr-entrySummaryLabel')[0].children.join('').includes('我的摘要'))
const dock = ReviewDock({ entry: { ...sampleEntry, summary: '回看摘要。' }, folders: [{ name: '学习', color: '#8FA86B' }], loading: false, onNext() {}, onEditSummary() {}, onOpen() {} })
const dockButtons = nodesOf(dock, 'button').map(node => node.children.join(''))
check('review dock is a fixed footer with 换一篇 / 修改摘要 / 打开原文', String(dock.props.className).includes('dr-reviewDock') && dockButtons.length === 3 && dockButtons[0].includes('换一篇') && dockButtons[1].includes('修改摘要') && dockButtons[2].includes('打开原文'), JSON.stringify(dockButtons))

console.log(failures === 0 ? '\n阅读态渲染测试全部通过' : `\n失败 ${failures} 项`)
if (failures > 0) process.exitCode = 1
