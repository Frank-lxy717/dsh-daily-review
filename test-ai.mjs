/**
 * Host-layer checks for 1.6:
 * - fresh install ships the human-facing built-in guide and the new default template
 * - updating an old archive adds the guide once without touching existing folders/templates/entries
 * - new markdown gets an automatic AI summary; manual summaries survive body edits
 * - topic suggestions / one-click tagging and overview review preferences work through real routes
 * - the AI adapter calls the same llm.stream shape the DSH chat uses and degrades locally
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { createAiService, fallbackSummary, fallbackTopicTags } from './ai.js'

const plugin = await import('./index.js')
let failures = 0
function check(name, condition, detail) {
  if (condition) console.log('OK   ' + name)
  else { failures += 1; console.log('FAIL ' + name + (detail === undefined ? '' : ' — ' + detail)) }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function makeFakeLLM() {
  const calls = []
  function stream(options) {
    calls.push({ system: options.system, text: options.messages?.[0]?.content?.[0]?.text || '' })
    let answer = '模型整理的一句话摘要。'
    if (String(options.system).includes('话题体系设计者')) {
      const topics = [{ name: '学习', group: '主题' }, { name: '复盘', group: '类型' }]
      for (let index = 1; index <= 58; index += 1) topics.push({ name: '候选话题' + index, group: '主题' })
      answer = JSON.stringify({ topics })
    } else if (String(options.system).includes('话题分配员')) {
      let entries = []
      let allowed = []
      try {
        const parsed = JSON.parse(options.messages[0].content[0].text)
        entries = parsed.entries || []
        allowed = parsed.allowedTopics || []
      } catch { entries = [] }
      answer = JSON.stringify({ items: entries.map(entry => ({ id: entry.id, tags: [allowed.includes('学习') ? '学习' : allowed[0], allowed.includes('复盘') ? '复盘' : allowed[1], '分配员乱造的话题'].filter(Boolean) })) })
    } else if (String(options.messages?.[0]?.content?.[0]?.text || '').includes('现在的摘要')) {
      answer = '模型重写后的另一句摘要。'
    }
    return {
      async *[Symbol.asyncIterator]() {
        await sleep(15)
        yield { type: 'text-delta', text: answer.slice(0, 4) }
        yield { type: 'text-delta', text: answer.slice(4) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  }
  return { stream, calls }
}

async function startPlugin(root, fakeLLM) {
  const tools = new Map()
  const routes = new Map()
  const fakeWebServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }
  const ctx = {
    webServer: fakeWebServer,
    effect(factory) { const disposer = factory(); return disposer || (() => {}) },
    inject(_deps, callback) { callback(ctx) },
    get(name) {
      if (name === 'webServer') return fakeWebServer
      if (name === 'llm') return fakeLLM
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'mock-chat' }) }
      return undefined
    },
    tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } },
    logger: { warn: message => console.log('[warn]', message) },
  }
  plugin.apply(ctx, { rootDir: root, backupDays: 10, trashDays: 7 })
  await sleep(350)
  const route = routes.get('/api/dsh-daily-review')
  const server = http.createServer((req, res) => route.handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-daily-review/`
  return { base, server, tools, calls: fakeLLM?.calls || [] }
}
async function getJson(base, action) {
  const response = await fetch(base + action)
  return { status: response.status, json: await response.json() }
}
async function postJson(base, action, body) {
  const response = await fetch(base + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, json: await response.json() }
}
async function waitSummary(base, id) {
  const started = Date.now()
  while (Date.now() - started < 4000) {
    const { json } = await getJson(base, 'entry?id=' + encodeURIComponent(id))
    if (json.entry && json.entry.summaryPending !== true && json.entry.summary) return json.entry
    await sleep(80)
  }
  throw new Error('summary did not finish for ' + id)
}

const roots = []
const servers = []
try {
  /* ---------- AI adapter uses the DSH stream shape ---------- */
  {
    const fake = makeFakeLLM()
    const ai = createAiService({ get: name => name === 'llm' ? fake : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'mock-chat' }) } : undefined })
    const result = await ai.generateSummary({ body: '## 今天怎么样\n\n今天把方案写完了。\n\n## 待办\n\n- [ ] 明天发给同事', title: '方案', folder: '工作', date: '2026-12-22' })
    check('AI summary calls llm.stream and returns model text', result.summary === '模型整理的一句话摘要。' && result.source === 'ai' && result.degraded === false, JSON.stringify(result))
    const degraded = await createAiService({ get: () => undefined }).generateSummary({ body: '## 今天怎么样\n\n今天把方案写完了。\n\n## 待办\n\n- [ ] 明天发给同事', title: '方案' })
    check('AI summary falls back locally when no model', degraded.source === 'local' && degraded.degraded === true && degraded.summary.includes('方案写完'))
    check('fallback summary and tags helpers are deterministic', fallbackSummary('今天怎么样\n今天读完一本书。').includes('读完一本书') && fallbackTopicTags({ body: '复盘今天的汇报' }).includes('复盘'))
  }

  /* ---------- fresh archive + automatic summary + manual edit + topics + review ---------- */
  {
    const root = path.join(os.tmpdir(), 'dr-ai-test-' + Date.now()); roots.push(root)
    const fake = makeFakeLLM()
    const app = await startPlugin(root, fake); servers.push(app.server)
    const { base } = app
    const overview = await getJson(base, 'overview')
    const folders = overview.json.folders
    check('fresh install creates built-in guide first', folders[0]?.name === '使用指南' && folders[0]?.builtin === true && folders[0]?.count === 1, JSON.stringify(folders[0]))
    check('fresh preset uses the redesigned public template', JSON.stringify(folders.find(folder => folder.name === '学习')?.sections) === JSON.stringify(['今天怎么样', '今天发生了什么', '值得记住的', '明天先做什么', '待办']))
    const guideList = await getJson(base, 'entries?folder=' + encodeURIComponent('使用指南'))
    const guide = (await getJson(base, 'entry?id=' + encodeURIComponent(guideList.json.entries[0].id))).json.entry
    check('guide is a human-facing markdown, not a system prompt', guide.body.includes('日精进是你自己的本地记录本') && guide.body.includes('## 引用') === false && guide.body.includes('## 写一篇') && guide.summary === '先读这一篇：每天怎么用、编辑器每个按钮做什么、AI 摘要和话题怎么用、待办怎么顺延、数据保存在哪里。')
    const originalOrder = folders.map(folder => folder.id)
    const movedOrder = [originalOrder[1], originalOrder[0], ...originalOrder.slice(2)]
    const moved = await postJson(base, 'folders/reorder', { ids: movedOrder })
    const overviewMoved = await getJson(base, 'overview')
    check('guide is only first on first install and can be dragged to another position', moved.status === 200 && overviewMoved.json.folders[0]?.id === originalOrder[1] && overviewMoved.json.folders.findIndex(folder => folder.name === '使用指南') === 1, JSON.stringify(overviewMoved.json.folders.map(folder => folder.name)))
    await postJson(base, 'folders/reorder', { ids: originalOrder })
    const overviewRestored = await getJson(base, 'overview')
    check('moved order is persisted through folders.json and can be moved back', overviewRestored.json.folders[0]?.name === '使用指南' && overviewRestored.json.folders[1]?.id === originalOrder[1])

    // new markdown -> auto summary
    const created = await postJson(base, 'entry/save', { folder: '学习', date: '2026-12-20', title: '新笔记', body: '## 今天怎么样\n\n今天把方案写完了。\n\n## 待办\n\n- [ ] 明天发给同事\n', sections: ['今天怎么样', '待办'] })
    const id = created.json.entry.id
    check('new entry save returns summaryPending', created.status === 200 && created.json.entry.summaryPending === true, JSON.stringify(created.json.entry).slice(0, 300))
    const finished = await waitSummary(base, id)
    check('new markdown automatically gets the AI summary', finished.summary === '模型整理的一句话摘要。' && finished.summarySource === 'ai' && finished.summaryPending === false, JSON.stringify(finished))
    const rawAfterSummary = await fs.readFile(path.join(root, '学习', created.json.entry.file), 'utf8')
    check('summary is stored inside the markdown frontmatter', /^summary: "?模型整理的一句话摘要。"?$/m.test(rawAfterSummary) && rawAfterSummary.includes('summary_source: ai'))
    check('model call used the plugin summary system prompt', fake.calls.some(call => call.system.includes('摘要助手') && call.text.includes('今天把方案写完了')))

    // manual summary wins over body edits
    const manualText = '这是我自己改的摘要，只保留：方案写完了，明天发同事。'
    const manual = await postJson(base, 'entry/summary/update', { id, summary: manualText, source: 'user' })
    check('manual summary saves with source=user', manual.json.entry.summary === manualText && manual.json.entry.summarySource === 'user')
    const editedBody = finished.body.replace('今天把方案写完了。', '今天把方案写完了，还补了一段验证步骤。')
    const edited = await postJson(base, 'entry/save', { id, folder: '学习', date: '2026-12-20', title: '新笔记', body: editedBody, sections: ['今天怎么样', '待办'] })
    await sleep(150)
    check('editing body keeps a manual summary untouched', edited.json.entry.summary === manualText && edited.json.entry.summarySource === 'user' && edited.json.entry.summaryPending === false, JSON.stringify(edited.json.entry))
    const rewrite = await postJson(base, 'entry/summary/rewrite', { id, avoid: manualText })
    check('AI rewrite returns another summary without saving it', rewrite.json.result?.summary === '模型重写后的另一句摘要。' && rewrite.json.result?.source === 'ai')
    const stillManual = await getJson(base, 'entry?id=' + encodeURIComponent(id))
    check('rewrite alone does not overwrite saved summary', stillManual.json.entry.summary === manualText && stillManual.json.entry.summarySource === 'user')

    // checklist toggle must not trigger AI re-summary or change manual summary
    const toggledBody = editedBody.replace('- [ ] 明天发给同事', '- [x] 明天发给同事')
    const toggled = await postJson(base, 'entry/save', { id, folder: '学习', date: '2026-12-20', title: '新笔记', body: toggledBody, sections: ['今天怎么样', '待办'] })
    check('checkbox toggle stays fast and preserves summary', toggled.json.entry.summaryPending === false && toggled.json.entry.summary === manualText)

    // AI topics: controlled vocabulary, merge noisy old tags instead of inventing new ones
    const defaultVocab = await getJson(base, 'topics/vocabulary')
    check('default topic library is a small two-group vocabulary with 40 as guidance only', defaultVocab.json.topics.length === 16 && defaultVocab.json.maxPerEntry === 2 && defaultVocab.json.recommendedTopics === 40 && defaultVocab.json.topics.some(topic => topic.name === '学习' && topic.group === '主题') && defaultVocab.json.topics.some(topic => topic.name === '复盘' && topic.group === '类型'))
    const customVocab = await postJson(base, 'topics/vocabulary/update', { topics: [{ name: '学习', group: '主题' }, { name: '复盘', group: '类型' }, { name: '自定义', group: '主题' }, { name: '@学习', group: '主题' }] })
    check('topic library can be edited, deduplicated and capped to a group', customVocab.json.topics.length === 3 && customVocab.json.topics.some(topic => topic.name === '自定义'))
    const tooManyTopics = Array.from({ length: 60 }, (_, index) => ({ name: '超限话题' + (index + 1), group: '主题' }))
    const cappedVocab = await postJson(base, 'topics/vocabulary/update', { topics: tooManyTopics })
    const afterCap = await getJson(base, 'topics/vocabulary')
    check('topic library has no hard cap: all 60 valid topics survive write and read', cappedVocab.json.topics.length === 60 && afterCap.json.topics.length === 60 && cappedVocab.json.topics.every(topic => topic.name.startsWith('超限话题')) && cappedVocab.json.recommendedTopics === 40, JSON.stringify({ written: cappedVocab.json.topics.length, read: afterCap.json.topics.length }))
    const restoredVocab = await postJson(base, 'topics/vocabulary/update', { topics: defaultVocab.json.defaults })
    check('topic library restores defaults', restoredVocab.json.topics.length === 16)
    await postJson(base, 'entry/save', { folder: '学习', date: '2026-12-19', title: '旧条目', body: '## 今天怎么样\n\n复盘了昨天的汇报，记得验证结果。\n', sections: ['今天怎么样'] })
    await waitSummary(base, '学习/2026-12-19 旧条目.md')
    const noisyBody = '## 今天怎么样\n\n今天练习演讲，也复盘了团队合作。\n\n@下寝室破冰2 @课程进度规划2 @英语口语短板2 @临时标签四\n'
    const noisySaved = await postJson(base, 'entry/save', { folder: '学习', date: '2026-12-17', title: '零散标签', body: noisyBody, sections: ['今天怎么样'] })
    await waitSummary(base, noisySaved.json.entry.id)
    const suggested = await postJson(base, 'topics/suggest', { scope: 'all' })
    const items = suggested.json.items || []
    const plannedVocabulary = suggested.json.vocabulary || []
    check('planner reads the corpus first and keeps all 60 unique suggestions because 40 is only guidance', plannedVocabulary.length === 60 && plannedVocabulary.every((topic, index, all) => all.findIndex(other => other.name === topic.name) === index) && suggested.json.recommendedTopics === 40, 'planned=' + plannedVocabulary.length)
    check('both passes really ran: global planner then assignment from the fixed list', fake.calls.some(call => String(call.system).includes('话题体系设计者') && call.text.includes('notes')) && fake.calls.some(call => String(call.system).includes('话题分配员') && call.text.includes('allowedTopics')))
    check('topic suggestions skip the built-in guide and return metadata', items.length >= 1 && !items.some(item => item.folder === '使用指南') && items.every(item => item.title !== undefined && Array.isArray(item.tags)), JSON.stringify(items).slice(0, 400))
    check('assignment cannot introduce topics outside the global plan', items.every(item => item.tags.length <= 2 && item.tags.every(tag => plannedVocabulary.some(topic => topic.name === tag))), JSON.stringify(items.map(item => item.tags)))
    const target = items.find(item => item.id === '学习/2026-12-19 旧条目.md')
    check('topic suggestion only accepts controlled vocabulary from the model', target && target.tags.length <= 2 && target.tags.includes('学习') && target.tags.includes('复盘'), JSON.stringify(target))
    const applied = await postJson(base, 'topics/apply', { items: [{ id: target.id, tags: target.tags }], vocabulary: plannedVocabulary })
    check('one-click apply writes tags into the markdown and saves the planned vocabulary', applied.json.result?.entries === 1 && applied.json.result?.tags === 2 && applied.json.result?.vocabulary === 60, JSON.stringify(applied.json))
    const savedPlan = await getJson(base, 'topics/vocabulary')
    check('the global plan becomes the saved topic library without truncation', savedPlan.json.topics.length === 60 && savedPlan.json.topics[0]?.name === '学习' && savedPlan.json.topics[1]?.name === '复盘')
    const tagged = await getJson(base, 'entry?id=' + encodeURIComponent(target.id))
    check('applied tags are searchable and canonical', tagged.json.entry.body.includes('@学习 @复盘') && tagged.json.entry.tags.includes('复盘'))
    const dup = await postJson(base, 'topics/apply', { items: [{ id: target.id, tags: target.tags }], vocabulary: plannedVocabulary })
    check('applying the same tags again adds nothing', dup.json.result?.tags === 0 && dup.json.result?.entries === 0)
    const noisy = items.find(item => item.id === noisySaved.json.entry.id)
    check('noisy old entry shows old standalone tags and a shorter controlled suggestion', noisy && noisy.standaloneTags.length === 4 && noisy.tags.length === 2 && noisy.tags.includes('学习') && noisy.tags.includes('复盘'), JSON.stringify(noisy))
    const cleaned = await postJson(base, 'topics/apply', { items: [{ id: noisy.id, tags: noisy.tags }], vocabulary: plannedVocabulary })
    const cleanedEntry = (await getJson(base, 'entry?id=' + encodeURIComponent(noisy.id))).json.entry
    check('one-click organize removes one-off old tags and keeps only canonical topics', cleaned.json.result?.entries === 1 && cleaned.json.result?.tags === 2 && cleaned.json.result?.removed === 4 && ['下寝室破冰2', '课程进度规划2', '英语口语短板2', '临时标签四'].every(tag => !cleanedEntry.body.includes(tag)) && cleanedEntry.tags.includes('学习') && cleanedEntry.tags.includes('复盘'), JSON.stringify({ result: cleaned.json.result, tags: cleanedEntry.tags }))

    // review card preferences & deterministic weighted pick
    await postJson(base, 'entry/save', { folder: '工作', date: '2026-12-18', title: '工作旧事', body: '## 今天怎么样\n\n把项目收尾了。\n' })
    await waitSummary(base, '工作/2026-12-18 工作旧事.md')
    const prefOff = await postJson(base, 'preferences/update', { reviewEnabled: false })
    const disabledReview = await getJson(base, 'review')
    check('review toggle off hides the card', prefOff.json.preferences.reviewEnabled === false && disabledReview.json.entry === null)
    const workFolder = (await getJson(base, 'overview')).json.folders.find(folder => folder.name === '工作')
    const prefOn = await postJson(base, 'preferences/update', { reviewEnabled: true, allowedFolders: [workFolder.id] })
    const firstReview = await getJson(base, 'review')
    check('allowed folders limit review candidates', prefOn.json.preferences.allowedFolders[0] === workFolder.id && firstReview.json.entry?.folder === '工作', JSON.stringify(firstReview.json.entry && { folder: firstReview.json.entry.folder }))
    const again = await getJson(base, 'review')
    check('same day reload keeps the same picked entry', again.json.entry?.id === firstReview.json.entry.id)
    await postJson(base, 'preferences/update', { reviewEnabled: true, allowedFolders: null })
    const next = await postJson(base, 'review/next', {})
    const prefsAfter = await getJson(base, 'preferences')
    check('review next records a skip and advances the cycle', next.json.entry?.id !== firstReview.json.entry.id && prefsAfter.json.preferences.cycle >= 1 && Boolean(prefsAfter.json.preferences.reviewMeta[firstReview.json.entry.id]?.lastSkippedAt))
    await postJson(base, 'review/seen', { id: next.json.entry.id })
    const prefsSeen = await getJson(base, 'preferences')
    check('review seen records read history', prefsSeen.json.preferences.reviewMeta[next.json.entry.id]?.count === 1)
  }

  /* ---------- old archive upgrade is non-destructive ---------- */
  {
    const root = path.join(os.tmpdir(), 'dr-upgrade-test-' + Date.now()); roots.push(root)
    const mineDir = path.join(root, '我的文件夹')
    await fs.mkdir(mineDir, { recursive: true })
    await fs.mkdir(path.join(root, '.daily-review'), { recursive: true })
    const oldFolders = {
      version: 1,
      folders: [{ id: 'f_mine_custom', name: '我的文件夹', color: '#123456', order: 7, template: { sections: [{ id: 'mine1', name: '我自己的板块' }] }, createdAt: '2025-01-01T00:00:00+08:00', updatedAt: '2025-01-02T00:00:00+08:00', missing: false }],
    }
    await fs.writeFile(path.join(root, '.daily-review', 'folders.json'), JSON.stringify(oldFolders, null, 2) + '\n', 'utf8')
    const oldMd = ['---', 'date: 2025-01-01', 'title: 老记录', 'folder: 我的文件夹', 'sections:', '  - 我自己的板块', 'created: 2025-01-01T10:00:00+08:00', 'updated: 2025-01-01T10:00:00+08:00', '---', '## 我自己的板块', '', '这是更新前就有的正文。', ''].join('\n')
    await fs.writeFile(path.join(mineDir, '2025-01-01 老记录.md'), oldMd, 'utf8')
    const fake = makeFakeLLM()
    const app = await startPlugin(root, fake); servers.push(app.server)
    const overview = await getJson(app.base, 'overview')
    const folders = overview.json.folders
    const mine = folders.find(folder => folder.id === 'f_mine_custom')
    const guides = folders.filter(folder => folder.name === '使用指南')
    check('upgrade adds the guide once at the front', guides.length === 1 && guides[0].builtin === true && folders[0].name === '使用指南')
    check('existing folder keeps id/name/color/order/template', mine && mine.name === '我的文件夹' && mine.color === '#123456' && mine.order === 7 && JSON.stringify(mine.sections) === JSON.stringify(['我自己的板块']), JSON.stringify(mine))
    const rawOld = await fs.readFile(path.join(mineDir, '2025-01-01 老记录.md'), 'utf8')
    check('existing markdown is byte-for-byte untouched by upgrade', rawOld === oldMd)
    const list = await getJson(app.base, 'entries?folder=' + encodeURIComponent('我的文件夹'))
    check('old entry has no summary until opened/requested', list.json.entries[0]?.summary === '' && list.json.entries[0]?.summaryPending === false)
    const backfillStart = await postJson(app.base, 'summaries/backfill/start', {})
    check('one-click backfill starts with only entries missing AI summaries', backfillStart.json.status?.total === 1 && (backfillStart.json.status?.running === true || backfillStart.json.status?.done === 1), JSON.stringify(backfillStart.json))
    let backfillStatus = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const polled = await getJson(app.base, 'summaries/backfill/status')
      backfillStatus = polled.json.status
      if (backfillStatus.running !== true) break
      await sleep(40)
    }
    check('backfill finishes with an AI summary and no manual overwrite', backfillStatus && backfillStatus.running === false && backfillStatus.total === 1 && backfillStatus.done === 1 && backfillStatus.ai === 1 && backfillStatus.local === 0 && backfillStatus.failed === 0, JSON.stringify(backfillStatus))
    const summaryFilled = (await getJson(app.base, 'entries?folder=' + encodeURIComponent('我的文件夹'))).json.entries[0]
    check('backfilled summary is persisted for the old markdown', summaryFilled?.summary === '模型整理的一句话摘要。' && summaryFilled?.summarySource === 'ai')
    const filledCount = (await postJson(app.base, 'summaries/backfill/start', {})).json.status
    check('second backfill finds nothing left to do', filledCount && filledCount.total === 0 && filledCount.running === false, JSON.stringify(filledCount))
    const prefs = (await getJson(app.base, 'preferences')).json.preferences
    check('upgrade records guideInstalled without touching review prefs', prefs.guideInstalled === true && prefs.reviewEnabled === true && prefs.allowedFolders === null)
    const overview2 = await getJson(app.base, 'overview')
    check('repeat ensure does not duplicate the guide', overview2.json.folders.filter(folder => folder.name === '使用指南').length === 1)
    const guideId = guides[0].id
    const protectedUpdate = await postJson(app.base, 'folders/update', { id: guideId, name: '乱改' })
    const protectedDelete = await postJson(app.base, 'folders/delete', { id: guideId })
    check('built-in guide folder is protected from rename/delete', protectedUpdate.status === 400 && protectedDelete.status === 400)
  }

  console.log(failures === 0 ? '\nAI / 迁移 / 回顾 全部通过' : `\n失败 ${failures} 项`)
} finally {
  for (const server of servers) { try { server.close() } catch { /* ignore */ } }
  await sleep(80)
  for (const root of roots) { try { await fs.rm(root, { recursive: true, force: true }) } catch { /* ignore */ } }
}
process.exit(failures === 0 ? 0 : 1)
