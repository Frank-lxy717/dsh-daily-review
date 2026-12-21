/**
 * dsh-daily-review — host half.
 *
 * Owns the on-disk daily-review archive (directories are the source of truth),
 * a loopback-only JSON route family for the Web GUI half, and the five
 * `daily_review_*` agent tools.
 *
 * File format (one entry per .md file):
 *
 *   <root>/<folder>/YYYY-MM-DD.md          first entry of the day
 *   <root>/<folder>/YYYY-MM-DD 2.md        second entry of the day, N increments
 *   <root>/<folder>/YYYY-MM-DD 标题.md      when a title is set
 *   <root>/.daily-review/folders.json      folder metadata, templates and order
 *   <root>/.daily-review/backups/<day>/    pre-write copies, kept 10 days
 *   <root>/.daily-review/trash/<stamp>/    deleted entries, kept 7 days
 *
 * Every write backs up the previous file first, writes a temp file and renames
 * it over the target. Nothing outside the archive root is ever touched.
 */

import { promises as fs, createReadStream } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createAiService, fallbackSummary, fallbackAltSummary, fallbackTopicTags, summaryPieces } from './ai.js'

/** Hidden metadata directory inside the archive root. */
const META_DIR = '.daily-review'

/** Hidden folder holding files imported through the editor (drag / paste / picker). Leading dot keeps it out of the folder list. */
const ASSETS_DIR = '.assets'

/**
 * Route prefix claimed on the loopback web server.
 *
 * The web server matches a prefix route when `pathname === prefix` OR
 * `pathname.startsWith(prefix + '/')`, so the registered value must NOT carry
 * a trailing slash — `/api/dsh-daily-review/` would only ever match itself.
 */
const API_BASE = '/api/dsh-daily-review'

/** Request paths hang off API_BASE with one separating slash. */
const API_PREFIX = `${API_BASE}/`

/** Sections a brand-new folder's template starts with (大众版默认模板). */
const DEFAULT_SECTIONS = ['今天怎么样', '今天发生了什么', '值得记住的', '明天先做什么', '待办']

/** Built-in guide folder. Existing archives get it once through a non-destructive migration. */
const GUIDE_FOLDER_ID = 'f_builtin_guide'
const GUIDE_FOLDER_NAME = '使用指南'
const GUIDE_COLOR = '#C98A4B'
const GUIDE_TITLE = '日精进使用指南'
const GUIDE_SUMMARY = '先读这一篇：每天怎么用、编辑器每个按钮做什么、AI 摘要和话题怎么用、待办怎么顺延、数据保存在哪里。'
const GUIDE_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'guide.md')

/** Folders created on first launch when nothing exists yet. */
const PRESET_FOLDERS = ['学习', '工作', '生活', '总结']

/** Twelve preset colors for folder cards. */
const PALETTE = [
  '#6C8EBF', '#B8865B', '#7FA05B', '#A06B9F', '#C97B63', '#5FA3A6',
  '#8C8C99', '#C2A24A', '#6F8FB8', '#9B7B6B', '#6BA292', '#A8627B',
]

/** Default archive root, under the current user's home directory; overridable through plugin config. */
const DEFAULT_ROOT = path.join(os.homedir(), '日精进')

/** Largest JSON request body accepted on the route family. */
const MAX_BODY_BYTES = 24 * 1024 * 1024

/** Summary cap used by list/search payloads. */
const EXCERPT_LIMIT = 200

/** How much of a file the listing path reads before falling back to a full read. */
const HEAD_BYTES = 64 * 1024

/* ------------------------------------------------------------------ */
/* time helpers                                                        */
/* ------------------------------------------------------------------ */

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** Local calendar day as `YYYY-MM-DD`. */
function dateKey(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** Local timestamp with an explicit offset, e.g. `2026-10-25T23:10:00+08:00`. */
function stamp(date = new Date()) {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${dateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

/** Strict `YYYY-MM-DD` calendar-day check. */
function isDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(year, month - 1, day)
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day
}

/** Stable "today minus N days" string, used for retention windows. */
function daysAgoKey(days) {
  const now = new Date()
  now.setDate(now.getDate() - days)
  return dateKey(now)
}

/* ------------------------------------------------------------------ */
/* naming helpers                                                      */
/* ------------------------------------------------------------------ */

/** Windows-safe file-name fragment for a user supplied title. */
function safeTitle(title) {
  let value = String(title ?? '').trim()
  if (value === '') return ''
  value = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim()
  if (value.length > 60) value = value.slice(0, 60).trim()
  return value
}

/** Parse `YYYY-MM-DD[ 标题][ N].md`; null when the name is not an entry. */
function parseEntryName(fileName) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ ]([^]*))?\.md$/i.exec(fileName)
  if (match === null) return null
  const date = match[1]
  if (!isDateKey(date)) return null
  const rest = (match[2] ?? '').trim()
  let title = ''
  let seq = 0
  if (rest !== '') {
    if (/^\d+$/.test(rest)) {
      seq = Number(rest)
    } else {
      const tail = /^(.*?)\s+(\d+)$/.exec(rest)
      if (tail !== null && tail[1].trim() !== '') {
        title = tail[1].trim()
        seq = Number(tail[2])
      } else {
        title = rest
      }
    }
  }
  return { date, title, seq }
}

/* ------------------------------------------------------------------ */
/* frontmatter                                                         */
/* ------------------------------------------------------------------ */

function unquoteScalar(raw) {
  const value = raw.trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

function quoteScalar(value) {
  const text = String(value ?? '')
  if (text === '') return ''
  if (/^[A-Za-z0-9\u4e00-\u9fff][^:#\n"']*$/.test(text) && !/^\s|\s$/.test(text)) return text
  return JSON.stringify(text)
}

/** Minimal YAML reader for the six frontmatter keys this plugin writes. */
function parseFrontmatterBlock(head) {
  const out = {}
  let pendingListKey = null
  let pendingEmptyKey = null
  for (const rawLine of head.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const item = /^\s*-\s?(.*)$/.exec(line)
    if (item !== null && pendingEmptyKey !== null) {
      if (!Array.isArray(out[pendingEmptyKey])) out[pendingEmptyKey] = []
      out[pendingEmptyKey].push(unquoteScalar(item[1]))
      continue
    }
    const pair = /^([A-Za-z0-9_-]+):[ ]?(.*)$/.exec(line)
    if (pair === null) continue
    const key = pair[1]
    const rawValue = pair[2].trim()
    pendingEmptyKey = null
    pendingListKey = null
    if (rawValue === '') {
      pendingEmptyKey = key
      out[key] = ''
      continue
    }
    if (rawValue === '[]') {
      out[key] = []
      continue
    }
    out[key] = unquoteScalar(rawValue)
    if (rawValue !== '') pendingListKey = key
  }
  if (pendingListKey !== null && out[pendingListKey] === '') out[pendingListKey] = ''
  return out
}

/** Split a document into its frontmatter map (or null) and body. */
function splitFrontmatter(text) {
  const source = text.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  if (!source.startsWith('---')) return { meta: null, broken: false, body: source }
  const close = source.indexOf('\n---', 3)
  if (close < 0) return { meta: null, broken: true, body: source }
  const head = source.slice(3, close)
  let body = source.slice(close + 4)
  if (body.startsWith('\n')) body = body.slice(1)
  return { meta: parseFrontmatterBlock(head), broken: false, body }
}

function serializeFrontmatter(record) {
  const lines = ['---', `date: ${record.date}`, `title: ${quoteScalar(record.title)}`, `folder: ${quoteScalar(record.folder)}`]
  const sections = Array.isArray(record.sections) ? record.sections : []
  if (sections.length === 0) {
    lines.push('sections: []')
  } else {
    lines.push('sections:')
    for (const section of sections) lines.push(`  - ${quoteScalar(section)}`)
  }
  if (typeof record.summary === 'string' && record.summary.trim() !== '') {
    lines.push(`summary: ${quoteScalar(record.summary.trim())}`)
    lines.push(`summary_source: ${quoteScalar(record.summarySource || 'ai')}`)
    if (typeof record.summaryUpdated === 'string' && record.summaryUpdated !== '') lines.push(`summary_updated: ${quoteScalar(record.summaryUpdated)}`)
  }
  lines.push(`created: ${record.created}`, `updated: ${record.updated}`, '---', '')
  return lines.join('\n')
}

/** `## ` headings in document order. */
function sectionsFromBody(body) {
  const out = []
  for (const line of body.split('\n')) {
    const match = /^##[ ]+(.+?)[ ]*$/.exec(line)
    if (match !== null && match[1].trim() !== '') out.push(match[1].trim())
  }
  return out
}

/** Plain-text excerpt used by list and search payloads. */
function excerptOf(body, limit = EXCERPT_LIMIT) {
  const text = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^#{1,6}[ ]+.*$/gm, '')
    .replace(/^[ ]*[-+*][ ]+/gm, '')
    .replace(/^[ ]*\d+\.[ ]+/gm, '')
    .replace(/[*_`>~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.slice(0, limit)
}

/** First meaningful line of the body (used as the card subtitle). */
function firstLineOf(body, limit = 80) {
  for (const rawLine of String(body ?? '').split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('---')) continue
    return line.replace(/^[-+*][ ]+/, '').slice(0, limit)
  }
  return ''
}

/** Character count ignoring whitespace. */
function wordCount(body) {
  return String(body ?? '').replace(/\s+/g, '').length
}

/**
 * Tags are plain `@话题` text at a word boundary. Inline code and fenced code
 * are examples, not real tags, so they are removed before matching.
 */
function tagsFromBody(body) {
  const source = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const re = /(^|[\s，。；：、！？（）()【】「」『』《》“”‘’"'·—>])@([\p{L}\p{N}_-]{1,24})/gu
  const out = []
  let match
  while ((match = re.exec(source)) !== null) {
    const name = match[2]
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

const STANDALONE_TAG_LINE = /^[ \t]*@[\p{L}\p{N}_-]{1,24}(?:[ \t]+@[\p{L}\p{N}_-]{1,24})*[ \t]*$/u

/** Tags written by the old auto-tagger on their own line(s); safe to replace during topic cleanup. */
function standaloneTagsFromBody(body) {
  const out = []
  let inFence = false
  for (const line of String(body ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue }
    if (inFence || !STANDALONE_TAG_LINE.test(line)) continue
    for (const tag of tagsFromBody(line)) if (!out.includes(tag)) out.push(tag)
  }
  return out
}

function removeStandaloneTagLines(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) { inFence = !inFence; out.push(line); continue }
    if (!inFence && STANDALONE_TAG_LINE.test(line)) continue
    out.push(line)
  }
  return out.join('\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n'
}

function inlineTagsFromBody(body) {
  return tagsFromBody(removeStandaloneTagLines(body))
}

/** Content-only fingerprint: checkbox state and tag-only lines do not trigger a new AI summary. */
function summaryFingerprint(body) {
  return String(body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/^[ ]*[-+*][ ]+\[[xX]\][ ]+/gm, '- [ ] ')
    .replace(/^[ ]*[-+*][ ]+\[ \][ ]+/gm, '- [ ] ')
    .replace(/^[ \t]*@[\p{L}\p{N}_-]+(?:[ \t]+@[\p{L}\p{N}_-]+)*[ \t]*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Small deterministic extractive summary for the built-in guide only. */
function guideFallbackSummary(body) {
  return fallbackSummary(body)
}

function summarizeForDisk(body) {
  const pieces = summaryPieces(body)
  return pieces.length > 0 ? pieces.join(' ') : String(body ?? '').trim().slice(0, 120)
}

function hashString(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function mulberry32(seed) {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6D2B79F5) >>> 0
    let t = value
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const CORE_REVIEW_TAGS = ['反脆弱', '判断力', '验证', '复盘']

/** Starter controlled vocabulary: 10 subjects + 6 note types. AI may only pick from the user's topic library. */
const DEFAULT_TOPICS = [
  { name: '学习', group: '主题' }, { name: '工作', group: '主题' }, { name: '表达', group: '主题' },
  { name: '关系', group: '主题' }, { name: '情绪', group: '主题' }, { name: '思维', group: '主题' },
  { name: '行动', group: '主题' }, { name: '生活', group: '主题' }, { name: '健康', group: '主题' },
  { name: '审美', group: '主题' },
  { name: '复盘', group: '类型' }, { name: '方法', group: '类型' }, { name: '灵感', group: '类型' },
  { name: '计划', group: '类型' }, { name: '素材', group: '类型' }, { name: '问题', group: '类型' },
]
const TOPIC_GROUPS = ['主题', '类型']
/** Recommended size shown as guidance only. Never used to reject or truncate topics. */
const RECOMMENDED_TOPICS = 40

/* ------------------------------------------------------------------ */
/* archive                                                             */
/* ------------------------------------------------------------------ */

class Archive {
  constructor(rootDir, options = {}) {
    this.root = path.resolve(rootDir)
    this.backupDays = Number.isFinite(options.backupDays) ? Math.max(1, options.backupDays) : 10
    this.trashDays = Number.isFinite(options.trashDays) ? Math.max(1, options.trashDays) : 7
    this.cache = new Map()
    this.ready = null
    this.ai = options.ai ?? null
    this.summaryJobs = new Map()
    this.reviewPick = null
    this.preferencesWrite = Promise.resolve()
    this.backfill = null
  }

  get metaDir() {
    return path.join(this.root, META_DIR)
  }

  get foldersFile() {
    return path.join(this.metaDir, 'folders.json')
  }

  get preferencesFile() {
    return path.join(this.metaDir, 'preferences.json')
  }

  get topicsFile() {
    return path.join(this.metaDir, 'topics.json')
  }

  setAiService(ai) {
    this.ai = ai
  }

  /* ---------------- low-level io ---------------- */

  async _atomicWrite(target, content) {
    await fs.mkdir(path.dirname(target), { recursive: true })
    const temp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await fs.writeFile(temp, content, 'utf8')
    try {
      await fs.rename(temp, target)
    } catch (error) {
      try {
        await fs.rm(target, { force: true })
        await fs.rename(temp, target)
      } catch {
        await fs.rm(temp, { force: true }).catch(() => {})
        throw error
      }
    }
  }

  async _pathExists(target) {
    try {
      await fs.stat(target)
      return true
    } catch {
      return false
    }
  }

  /** Copy an existing entry into today's backup bucket before it is rewritten. */
  async backupFile(folderName, fileName) {
    const source = path.join(this.root, folderName, fileName)
    if (!(await this._pathExists(source))) return
    const target = path.join(this.metaDir, 'backups', dateKey(), folderName, fileName)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(source, target)
  }

  /** Timestamped bucket shared by one deletion: the md and the copied assets it referenced go into the same bucket. */
  _trashStamp() {
    const now = new Date()
    return `${dateKey(now)}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}${String(now.getMilliseconds()).padStart(3, '0')}`
  }

  /** Move an entry into the trash bucket (date-stamped, never a plain unlink). */
  async trashFile(folderName, fileName, stampFolder = null) {
    const source = path.join(this.root, folderName, fileName)
    if (!(await this._pathExists(source))) return
    const bucket = stampFolder === null ? this._trashStamp() : stampFolder
    const target = path.join(this.metaDir, 'trash', bucket, folderName, fileName)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.rename(source, target)
    this.cache.delete(`${folderName}/${fileName}`)
    return bucket
  }

  /** Every .assets file still referenced (relative or absolute) by any existing entry. */
  async _collectReferencedAssets() {
    const referenced = new Set()
    for (const folderName of await this._diskFolderNames()) {
      const dir = path.join(this.root, folderName)
      for (const fileName of await this._listDirNames(dir)) {
        if (!fileName.toLowerCase().endsWith('.md')) continue
        let text
        try {
          text = await fs.readFile(path.join(dir, fileName), 'utf8')
        } catch {
          continue
        }
        for (const ref of extractAssetReferences(text, this.root, folderName)) referenced.add(assetKey(ref.path))
      }
    }
    return referenced
  }

  /** Remove now-empty date directories under .assets; never removes the .assets root itself. */
  async _pruneEmptyAssetDirs(startDir) {
    const assetsRoot = path.resolve(this.root, ASSETS_DIR)
    let current = path.resolve(startDir)
    while (true) {
      const relative = path.relative(assetsRoot, current)
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) break
      let names
      try {
        names = await fs.readdir(current)
      } catch {
        break
      }
      if (names.length > 0) break
      try {
        await fs.rmdir(current)
      } catch {
        break
      }
      current = path.dirname(current)
    }
  }

  /**
   * Move the copied assets that belonged to a deleted entry into the same trash bucket as the md.
   * Anything referenced by another surviving entry is left in place.
   */
  async _trashReferencedAssets(assetPaths, stampFolder) {
    const moved = []
    const failed = []
    if (assetPaths.length === 0) return { moved, failed }
    const stillReferenced = await this._collectReferencedAssets()
    const assetsRoot = path.join(this.root, ASSETS_DIR)
    for (const assetPath of assetPaths) {
      if (stillReferenced.has(assetKey(assetPath))) continue
      let info
      try {
        info = await fs.stat(assetPath)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      const relative = path.relative(assetsRoot, assetPath)
      const target = path.join(this.metaDir, 'trash', stampFolder, ASSETS_DIR, relative)
      try {
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.rename(assetPath, target)
        moved.push(relative.split(path.sep).join('/'))
        await this._pruneEmptyAssetDirs(path.dirname(assetPath))
      } catch (error) {
        failed.push({ path: relative.split(path.sep).join('/'), error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { moved, failed }
  }

  /** Drop backups older than the retention window and trash older than its own. */
  async cleanup() {
    try {
      const backupRoot = path.join(this.metaDir, 'backups')
      const backupFloor = daysAgoKey(this.backupDays)
      for (const name of await this._listDirNames(backupRoot)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < backupFloor) {
          await fs.rm(path.join(backupRoot, name), { recursive: true, force: true })
        }
      }
    } catch {
      /* retention is best-effort */
    }
    try {
      const trashRoot = path.join(this.metaDir, 'trash')
      const trashFloor = daysAgoKey(this.trashDays)
      for (const name of await this._listDirNames(trashRoot)) {
        const day = name.slice(0, 10)
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < trashFloor) {
          await fs.rm(path.join(trashRoot, name), { recursive: true, force: true })
        }
      }
    } catch {
      /* retention is best-effort */
    }
  }

  async _listDirNames(target) {
    try {
      const entries = await fs.readdir(target, { withFileTypes: true })
      return entries.map(entry => entry.name)
    } catch {
      return []
    }
  }

  /* ---------------- folders.json ---------------- */

  _defaultPreferences() {
    return {
      version: 1,
      reviewEnabled: true,
      allowedFolders: null,
      cycleDate: '',
      cycle: 0,
      guideInstalled: false,
      reviewMeta: {},
    }
  }

  _normalizePreferences(raw) {
    const base = this._defaultPreferences()
    if (raw === null || typeof raw !== 'object') return base
    base.reviewEnabled = raw.reviewEnabled !== false
    base.allowedFolders = Array.isArray(raw.allowedFolders)
      ? raw.allowedFolders.filter(id => typeof id === 'string' && id !== '')
      : null
    base.cycleDate = typeof raw.cycleDate === 'string' ? raw.cycleDate : ''
    base.cycle = Number.isFinite(raw.cycle) ? Math.max(0, Math.trunc(raw.cycle)) : 0
    base.guideInstalled = raw.guideInstalled === true
    base.reviewMeta = raw.reviewMeta !== null && typeof raw.reviewMeta === 'object' && !Array.isArray(raw.reviewMeta) ? { ...raw.reviewMeta } : {}
    return base
  }

  async readPreferences() {
    try {
      const raw = await fs.readFile(this.preferencesFile, 'utf8')
      return this._normalizePreferences(JSON.parse(raw))
    } catch {
      return this._defaultPreferences()
    }
  }

  async writePreferences(prefs) {
    const task = this.preferencesWrite.catch(() => {}).then(() => this._atomicWrite(this.preferencesFile, `${JSON.stringify(prefs, null, 2)}\n`))
    this.preferencesWrite = task
    await task
  }

  async updatePreferences(patch = {}) {
    await this.ensure()
    const prefs = await this.readPreferences()
    if (typeof patch.reviewEnabled === 'boolean') prefs.reviewEnabled = patch.reviewEnabled
    if (patch.allowedFolders === null) prefs.allowedFolders = null
    else if (Array.isArray(patch.allowedFolders)) prefs.allowedFolders = patch.allowedFolders.filter(id => typeof id === 'string' && id !== '')
    if (typeof patch.cycleDate === 'string') prefs.cycleDate = patch.cycleDate
    if (Number.isFinite(patch.cycle)) prefs.cycle = Math.max(0, Math.trunc(patch.cycle))
    await this.writePreferences(prefs)
    return prefs
  }

  _cleanTopicList(list) {
    if (!Array.isArray(list)) return []
    const out = []
    for (const item of list) {
      const rawName = typeof item === 'string' ? item : item?.name
      const name = String(rawName ?? '').replace(/^[@#\s]+/, '').replace(/\s+/g, '').slice(0, 16)
      if (!/^[\p{L}\p{N}_-]{1,16}$/u.test(name) || out.some(topic => topic.name === name)) continue
      const group = TOPIC_GROUPS.includes(item?.group) ? item.group : '主题'
      out.push({ name, group })
    }
    return out
  }

  async readTopicsDoc() {
    try {
      const raw = await fs.readFile(this.topicsFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.topics)) throw new Error('bad topics file')
      return { version: 1, topics: this._cleanTopicList(parsed.topics) }
    } catch {
      return { version: 1, topics: DEFAULT_TOPICS.map(topic => ({ ...topic })) }
    }
  }

  async updateTopicVocabulary(topics) {
    await this.ensure()
    const cleaned = this._cleanTopicList(topics)
    await this._atomicWrite(this.topicsFile, `${JSON.stringify({ version: 1, topics: cleaned }, null, 2)}\n`)
    return { version: 1, topics: cleaned }
  }

  async readFoldersDoc() {
    try {
      const raw = await fs.readFile(this.foldersFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.folders)) return null
      const folders = []
      for (const item of parsed.folders) {
        if (item === null || typeof item !== 'object') continue
        if (typeof item.name !== 'string' || item.name.trim() === '') continue
        folders.push(this._normalizeFolder(item, folders.length))
      }
      return { version: 1, folders }
    } catch {
      return null
    }
  }

  async writeFoldersDoc(doc) {
    await this._atomicWrite(this.foldersFile, `${JSON.stringify(doc, null, 2)}\n`)
  }

  _normalizeFolder(item, fallbackOrder) {
    const sections = Array.isArray(item.template?.sections) ? item.template.sections : []
    const normalizedSections = []
    sections.forEach((section, index) => {
      if (section === null || typeof section !== 'object') return
      const name = typeof section.name === 'string' ? section.name.trim() : ''
      if (name === '') return
      const id = typeof section.id === 'string' && section.id.trim() !== '' ? section.id : `s${index + 1}`
      normalizedSections.push({ id, name })
    })
    const folder = {
      id: typeof item.id === 'string' && item.id.trim() !== '' ? item.id : `f_${Math.random().toString(36).slice(2, 10)}`,
      name: item.name.trim(),
      color: typeof item.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(item.color) ? item.color : PALETTE[fallbackOrder % PALETTE.length],
      order: Number.isFinite(item.order) ? item.order : fallbackOrder,
      template: { sections: normalizedSections },
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : stamp(),
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : stamp(),
      missing: false,
    }
    if (item.builtin === true) folder.builtin = true
    return folder
  }

  _newFolder(name, order) {
    return {
      id: `f_${Math.random().toString(36).slice(2, 10)}`,
      name,
      color: PALETTE[Math.max(0, order) % PALETTE.length],
      order,
      template: {
        sections: DEFAULT_SECTIONS.map((sectionName, index) => ({ id: `s${index + 1}`, name: sectionName })),
      },
      createdAt: stamp(),
      updatedAt: stamp(),
      missing: false,
    }
  }

  async _diskFolderNames() {
    try {
      const entries = await fs.readdir(this.root, { withFileTypes: true })
      return entries
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => entry.name)
        .sort()
    } catch {
      return []
    }
  }

  /* ---------------- bootstrap ---------------- */

  async ensure() {
    if (this.ready === null) this.ready = this._ensureOnce().catch(error => {
      this.ready = null
      throw error
    })
    await this.ready
    // The whole .daily-review directory can be deleted by hand (acceptance:
    // the index is only a cache). Rebuild it from the directories on disk.
    if (!(await this._pathExists(this.foldersFile))) {
      this.ready = this._ensureOnce().catch(error => {
        this.ready = null
        throw error
      })
      await this.ready
    }
    return this.ready
  }

  async _ensureOnce() {
    await fs.mkdir(this.root, { recursive: true })
    await fs.mkdir(this.metaDir, { recursive: true })
    const diskNames = await this._diskFolderNames()
    const doc = await this.readFoldersDoc()
    const prefs = await this.readPreferences()
    let prefsChanged = false
    if (doc === null) {
      const names = [GUIDE_FOLDER_NAME, ...PRESET_FOLDERS.slice()]
      for (const name of diskNames) if (!names.includes(name)) names.push(name)
      const folders = names.map((name, index) => {
        const folder = this._newFolder(name, name === GUIDE_FOLDER_NAME ? -1 : index)
        if (name === GUIDE_FOLDER_NAME) {
          folder.id = GUIDE_FOLDER_ID
          folder.color = GUIDE_COLOR
          folder.builtin = true
          folder.template = { sections: [{ id: 's1', name: '说明' }] }
        }
        return folder
      })
      for (const folder of folders) await fs.mkdir(path.join(this.root, folder.name), { recursive: true })
      await this.writeFoldersDoc({ version: 1, folders })
      const guide = folders.find(folder => folder.id === GUIDE_FOLDER_ID)
      if (guide) {
        try {
          const namesInside = await this._listDirNames(path.join(this.root, guide.name))
          if (!namesInside.some(name => name.toLowerCase().endsWith('.md'))) await this._installGuideEntry(guide.name)
        } catch {
          /* guide installation is best-effort and never blocks archive activation */
        }
      }
      prefs.guideInstalled = true
      prefsChanged = true
    } else {
      let changed = false
      for (const folder of doc.folders) {
        try {
          await fs.mkdir(path.join(this.root, folder.name), { recursive: true })
        } catch {
          /* an unusable name should not break activation */
        }
      }
      const known = new Set(doc.folders.map(folder => folder.name))
      for (const name of diskNames) {
        if (known.has(name)) continue
        doc.folders.push(this._newFolder(name, doc.folders.length))
        changed = true
      }

      // Non-destructive update migration: add the built-in guide once.
      // Never rewrite an existing folder's template, color, order or entries.
      if (!prefs.guideInstalled) {
        const existingBuiltin = doc.folders.find(folder => folder.id === GUIDE_FOLDER_ID || folder.builtin === true)
        const nameConflict = doc.folders.find(folder => folder.name === GUIDE_FOLDER_NAME)
        if (existingBuiltin) {
          prefs.guideInstalled = true
          prefsChanged = true
        } else if (nameConflict) {
          // The user already owns a folder with that name: leave it untouched.
          prefs.guideInstalled = true
          prefsChanged = true
        } else {
          const guide = this._newFolder(GUIDE_FOLDER_NAME, -1)
          guide.id = GUIDE_FOLDER_ID
          guide.color = GUIDE_COLOR
          guide.builtin = true
          guide.template = { sections: [{ id: 's1', name: '说明' }] }
          let guideAdded = false
          try {
            await fs.mkdir(path.join(this.root, guide.name), { recursive: true })
            await this._installGuideEntry(guide.name)
            doc.folders.push(guide)
            guideAdded = true
          } catch {
            /* If the folder could not be created, retry on the next activation. */
          }
          if (guideAdded) {
            changed = true
            prefs.guideInstalled = true
            prefsChanged = true
          }
        }
      }
      if (changed) await this.writeFoldersDoc({ version: 1, folders: doc.folders })
    }
    if (prefsChanged) await this.writePreferences(prefs)
    await this.cleanup()
  }

  async _installGuideEntry(folderName) {
    const body = (await fs.readFile(GUIDE_SOURCE, 'utf8')).replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n'
    const today = dateKey()
    const now = stamp()
    const fileName = await this._allocateFileName(folderName, today, GUIDE_TITLE)
    const document = serializeFrontmatter({
      date: today,
      title: GUIDE_TITLE,
      folder: folderName,
      sections: sectionsFromBody(body),
      created: now,
      updated: now,
      summary: GUIDE_SUMMARY,
      summarySource: 'ai',
      summaryUpdated: now,
    }) + body
    await this._atomicWrite(path.join(this.root, folderName, fileName), document)
    this.cache.delete(`${folderName}/${fileName}`)
    return fileName
  }

  /* ---------------- folder operations ---------------- */

  async listFolders() {
    await this.ensure()
    const doc = (await this.readFoldersDoc()) ?? { version: 1, folders: [] }
    const diskNames = new Set(await this._diskFolderNames())
    const folders = doc.folders
      .filter(folder => diskNames.has(folder.name))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    return folders
  }

  async createFolder({ name, color, sections }) {
    await this.ensure()
    const cleanName = String(name ?? '').trim()
    if (cleanName === '') throw new ArchiveError('文件夹名不能为空。', 'invalid-name')
    if (/[\\/:*?"<>|\u0000-\u001f]/.test(cleanName) || cleanName.startsWith('.')) {
      throw new ArchiveError('文件夹名不能包含 \\ / : * ? " < > | 或以点开头。', 'invalid-name')
    }
    const doc = (await this.readFoldersDoc()) ?? { version: 1, folders: [] }
    if (doc.folders.some(folder => folder.name === cleanName)) {
      throw new ArchiveError(`已经有同名文件夹「${cleanName}」了。`, 'duplicate-name')
    }
    if ((await this._diskFolderNames()).includes(cleanName)) {
      throw new ArchiveError(`根目录下已经存在同名目录「${cleanName}」。`, 'duplicate-name')
    }
    const cleanedSections = this._cleanSections(sections)
    const order = doc.folders.reduce((max, folder) => Math.max(max, folder.order), -1) + 1
    const folder = this._newFolder(cleanName, order)
    folder.color = typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : folder.color
    if (cleanedSections.length > 0) folder.template.sections = cleanedSections
    await fs.mkdir(path.join(this.root, cleanName), { recursive: true })
    doc.folders.push(folder)
    await this.writeFoldersDoc({ version: 1, folders: doc.folders })
    return folder
  }

  _cleanSections(sections) {
    if (!Array.isArray(sections)) return []
    const out = []
    sections.forEach((section, index) => {
      const name = typeof section === 'string' ? section : section?.name
      const clean = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : ''
      if (clean === '') return
      const id = typeof section?.id === 'string' && section.id.trim() !== '' ? section.id.trim() : `s${index + 1}`
      out.push({ id, name: clean })
    })
    return out
  }

  async updateFolder({ id, name, color, sections }) {
    await this.ensure()
    const doc = (await this.readFoldersDoc()) ?? { version: 1, folders: [] }
    const folder = doc.folders.find(candidate => candidate.id === id)
    if (folder === undefined) throw new ArchiveError('找不到这个文件夹。', 'folder-not-found')
    if (folder.builtin === true) throw new ArchiveError('内置使用指南文件夹不能改名、换颜色或删除。', 'builtin-folder')
    if (typeof name === 'string') {
      const cleanName = name.trim()
      if (cleanName === '') throw new ArchiveError('文件夹名不能为空。', 'invalid-name')
      if (/[\\/:*?"<>|\u0000-\u001f]/.test(cleanName) || cleanName.startsWith('.')) {
        throw new ArchiveError('文件夹名不能包含 \\ / : * ? " < > | 或以点开头。', 'invalid-name')
      }
      if (cleanName !== folder.name) {
        if (doc.folders.some(candidate => candidate.id !== id && candidate.name === cleanName)) {
          throw new ArchiveError(`已经有同名文件夹「${cleanName}」了。`, 'duplicate-name')
        }
        const source = path.join(this.root, folder.name)
        const target = path.join(this.root, cleanName)
        if (await this._pathExists(target)) throw new ArchiveError(`根目录下已经存在同名目录「${cleanName}」。`, 'duplicate-name')
        await fs.rename(source, target)
        this.cache.clear()
        folder.name = cleanName
      }
    }
    if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) folder.color = color
    if (Array.isArray(sections)) folder.template = { sections: this._cleanSections(sections) }
    folder.updatedAt = stamp()
    await this.writeFoldersDoc({ version: 1, folders: doc.folders })
    return folder
  }

  async reorderFolders(ids) {
    await this.ensure()
    const doc = (await this.readFoldersDoc()) ?? { version: 1, folders: [] }
    if (!Array.isArray(ids)) throw new ArchiveError('排序需要一组文件夹 id。', 'invalid-order')
    const orderById = new Map()
    ids.forEach((id, index) => orderById.set(String(id), index))
    let next = ids.length
    for (const folder of doc.folders) {
      if (orderById.has(folder.id)) folder.order = orderById.get(folder.id)
      else folder.order = next++
      folder.updatedAt = stamp()
    }
    doc.folders.sort((a, b) => a.order - b.order)
    await this.writeFoldersDoc({ version: 1, folders: doc.folders })
    return doc.folders
  }

  async deleteFolder(id) {
    await this.ensure()
    const doc = (await this.readFoldersDoc()) ?? { version: 1, folders: [] }
    const index = doc.folders.findIndex(candidate => candidate.id === id)
    if (index < 0) throw new ArchiveError('找不到这个文件夹。', 'folder-not-found')
    const folder = doc.folders[index]
    if (folder.builtin === true) throw new ArchiveError('内置使用指南文件夹不能删除。', 'builtin-folder')
    const dir = path.join(this.root, folder.name)
    const files = await this._listDirNames(dir)
    const mdFiles = files.filter(name => name.toLowerCase().endsWith('.md'))
    const candidates = new Map()
    for (const fileName of mdFiles) {
      let text
      try {
        text = await fs.readFile(path.join(dir, fileName), 'utf8')
      } catch {
        continue
      }
      for (const ref of extractAssetReferences(text, this.root, folder.name)) {
        if (ref.relative) candidates.set(assetKey(ref.path), ref.path)
      }
    }
    const bucket = this._trashStamp()
    for (const fileName of mdFiles) await this._cancelSummary(`${folder.name}/${fileName}`)
    for (const fileName of mdFiles) await this.trashFile(folder.name, fileName, bucket)
    const assets = await this._trashReferencedAssets([...candidates.values()], bucket)
    for (const fileName of await this._listDirNames(dir)) {
      await fs.rm(path.join(dir, fileName), { recursive: true, force: true })
    }
    await fs.rm(dir, { recursive: true, force: true })
    doc.folders.splice(index, 1)
    await this.writeFoldersDoc({ version: 1, folders: doc.folders })
    return { name: folder.name, moved: mdFiles.length, assetsMoved: assets.moved, assetsFailed: assets.failed }
  }

  /* ---------------- entry reads ---------------- */

  _entryFromFile(folderName, fileName, parsedName, text, stat) {
    const { meta, broken, body } = splitFrontmatter(text)
    let entryDate = parsedName.date
    let title = parsedName.title
    let sections = []
    let created = ''
    let updated = ''
    let formatBroken = broken
    if (meta !== null) {
      if (isDateKey(meta.date)) entryDate = meta.date
      else if (typeof meta.date === 'string' && meta.date.trim() !== '') formatBroken = true
      if (typeof meta.title === 'string' && meta.title.trim() !== '') title = meta.title.trim()
      if (Array.isArray(meta.sections)) {
        sections = meta.sections.filter(section => typeof section === 'string' && section.trim() !== '').map(section => section.trim())
      }
      created = typeof meta.created === 'string' ? meta.created : ''
      updated = typeof meta.updated === 'string' ? meta.updated : ''
    }
    if (sections.length === 0) sections = sectionsFromBody(body)
    const fallbackTime = stat !== undefined ? new Date(stat.mtimeMs) : new Date()
    const summary = meta !== null && typeof meta.summary === 'string' ? meta.summary.trim() : ''
    const summarySource = meta !== null && typeof meta.summary_source === 'string' ? meta.summary_source.trim() : ''
    const summaryUpdated = meta !== null && typeof meta.summary_updated === 'string' ? meta.summary_updated : ''
    return {
      id: `${folderName}/${fileName}`,
      folder: folderName,
      file: fileName,
      date: entryDate,
      title,
      seq: parsedName.seq,
      sections,
      created: created !== '' ? created : stamp(fallbackTime),
      updated: updated !== '' ? updated : stamp(fallbackTime),
      body,
      words: wordCount(body),
      excerpt: excerptOf(body),
      firstLine: firstLineOf(body),
      summary,
      summarySource,
      summaryUpdated,
      summaryPending: false,
      tags: tagsFromBody(body),
      broken: formatBroken,
    }
  }

  async _readEntry(folderName, fileName) {
    const target = path.join(this.root, folderName, fileName)
    let stat
    try {
      stat = await fs.stat(target)
    } catch {
      return null
    }
    if (!stat.isFile()) return null
    const cacheKey = `${folderName}/${fileName}`
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      cached.entry.summaryPending = this.summaryJobs.has(cacheKey) && cached.entry.summarySource !== 'user'
      return cached.entry
    }
    const parsedName = parseEntryName(fileName)
    if (parsedName === null) return null
    let text
    try {
      if (stat.size > HEAD_BYTES) {
        const handle = await fs.open(target, 'r')
        try {
          const buffer = Buffer.alloc(HEAD_BYTES)
          const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0)
          const head = buffer.subarray(0, bytesRead).toString('utf8')
          text = head.includes('\n---', 3) ? await fs.readFile(target, 'utf8') : head
        } finally {
          await handle.close()
        }
      } else {
        text = await fs.readFile(target, 'utf8')
      }
    } catch {
      return null
    }
    const entry = this._entryFromFile(folderName, fileName, parsedName, text, stat)
    entry.summaryPending = this.summaryJobs.has(cacheKey) && entry.summarySource !== 'user'
    this.cache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, entry })
    return entry
  }

  async listEntries({ folder, from, to } = {}) {
    await this.ensure()
    const folders = await this.listFolders()
    const targets = folder === undefined || folder === null || folder === ''
      ? folders
      : folders.filter(candidate => candidate.name === folder)
    const entries = []
    for (const target of targets) {
      const dir = path.join(this.root, target.name)
      let names = []
      try {
        names = await fs.readdir(dir)
      } catch {
        continue
      }
      for (const fileName of names) {
        if (!fileName.toLowerCase().endsWith('.md')) continue
        if (parseEntryName(fileName) === null) continue
        const entry = await this._readEntry(target.name, fileName)
        if (entry === null) continue
        if (typeof from === 'string' && from !== '' && entry.date < from) continue
        if (typeof to === 'string' && to !== '' && entry.date > to) continue
        entries.push(entry)
      }
    }
    entries.sort(compareEntries)
    return entries
  }

  async readEntryById(id) {
    const parsed = parseId(id)
    if (parsed === null) throw new ArchiveError('条目 id 不合法。', 'invalid-id')
    await this.ensure()
    const entry = await this._readEntry(parsed.folder, parsed.file)
    if (entry === null) throw new ArchiveError('找不到这条记录，可能已经被移动或删除。', 'entry-not-found')
    return entry
  }

  /** Resolve one entry by folder + date (+ optional title / sequence). */
  async findEntry({ folder, date, title }) {
    const entries = await this.listEntries({ folder })
    const sameDay = entries.filter(entry => entry.date === date)
    if (sameDay.length === 0) return null
    if (typeof title === 'string' && title.trim() !== '') {
      const wanted = title.trim()
      const exact = sameDay.find(entry => entry.title === wanted)
      if (exact !== undefined) return exact
      const loose = sameDay.find(entry => entry.title.trim() !== '' && (entry.title.includes(wanted) || wanted.includes(entry.title)))
      if (loose !== undefined) return loose
    }
    return sameDay[0]
  }

  /* ---------------- entry writes ---------------- */

  async _allocateFileName(folderName, date, title) {
    const base = title === '' ? date : `${date} ${title}`
    const dir = path.join(this.root, folderName)
    for (let index = 1; index < 10000; index += 1) {
      const fileName = index === 1 ? `${base}.md` : `${base} ${index}.md`
      if (!(await this._pathExists(path.join(dir, fileName)))) return fileName
    }
    throw new ArchiveError('同一天同名文件太多了，换个标题吧。', 'too-many-files')
  }

  async writeEntry({ id, folder, date, title, body, sections, mode }) {
    await this.ensure()
    const cleanFolder = String(folder ?? '').trim()
    if (cleanFolder === '') throw new ArchiveError('必须指定文件夹。', 'invalid-folder')
    const cleanDate = String(date ?? '').trim()
    if (!isDateKey(cleanDate)) throw new ArchiveError('日期必须是 YYYY-MM-DD。', 'invalid-date')
    const cleanTitle = safeTitle(title)
    const cleanBody = String(body ?? '').replace(/\r\n/g, '\n')
    if (cleanBody.trim() === '') throw new ArchiveError('正文是空的，不能保存。', 'empty-body')
    const folders = await this.listFolders()
    if (!folders.some(candidate => candidate.name === cleanFolder)) {
      throw new ArchiveError(`没有名为「${cleanFolder}」的文件夹。`, 'folder-not-found')
    }
    let sectionNames = this._cleanSections(sections).map(section => section.name)
    if (sectionNames.length === 0) sectionNames = sectionsFromBody(cleanBody)

    const existing = parseId(id)
    const now = stamp()
    if (existing !== null) {
      await this._cancelSummary(`${existing.folder}/${existing.file}`)
      const current = await this._readEntry(existing.folder, existing.file)
      if (current === null) throw new ArchiveError('要更新的记录已经不存在了。', 'entry-not-found')
      const samePlace = existing.folder === cleanFolder && current.date === cleanDate && this._titleKey(current.title) === this._titleKey(cleanTitle)
      const created = current.created
      const contentChanged = summaryFingerprint(current.body) !== summaryFingerprint(cleanBody)
      const keepSummary = current.summarySource === 'user' || !contentChanged
      const summaryFields = keepSummary
        ? { summary: current.summary, summarySource: current.summarySource, summaryUpdated: current.summaryUpdated }
        : { summary: '', summarySource: '', summaryUpdated: '' }
      const needsSummary = !keepSummary
      if (samePlace) {
        await this.backupFile(existing.folder, existing.file)
        const document = serializeFrontmatter({
          date: cleanDate,
          title: cleanTitle,
          folder: cleanFolder,
          sections: sectionNames,
          created,
          updated: now,
          ...summaryFields,
        }) + cleanBody
        await this._atomicWrite(path.join(this.root, cleanFolder, existing.file), document)
        this.cache.delete(`${cleanFolder}/${existing.file}`)
        const nextId = `${cleanFolder}/${existing.file}`
        if (needsSummary) this._requestSummary(nextId)
        return this.readEntryById(nextId)
      }
      const nextFile = await this._allocateFileName(cleanFolder, cleanDate, cleanTitle)
      await this.backupFile(existing.folder, existing.file)
      const document = serializeFrontmatter({
        date: cleanDate,
        title: cleanTitle,
        folder: cleanFolder,
        sections: sectionNames,
        created,
        updated: now,
        ...summaryFields,
      }) + cleanBody
      await this._atomicWrite(path.join(this.root, cleanFolder, nextFile), document)
      await fs.rm(path.join(this.root, existing.folder, existing.file), { force: true })
      this.cache.delete(`${existing.folder}/${existing.file}`)
      this.cache.delete(`${cleanFolder}/${nextFile}`)
      const nextId = `${cleanFolder}/${nextFile}`
      if (needsSummary) this._requestSummary(nextId)
      return this.readEntryById(nextId)
    }

    const nextFile = await this._allocateFileName(cleanFolder, cleanDate, cleanTitle)
    const document = serializeFrontmatter({
      date: cleanDate,
      title: cleanTitle,
      folder: cleanFolder,
      sections: sectionNames,
      created: now,
      updated: now,
    }) + cleanBody
    await this._atomicWrite(path.join(this.root, cleanFolder, nextFile), document)
    this.cache.delete(`${cleanFolder}/${nextFile}`)
    const nextId = `${cleanFolder}/${nextFile}`
    this._requestSummary(nextId)
    return this.readEntryById(nextId)
  }

  _titleKey(title) {
    return safeTitle(title)
  }

  /* ---------------- AI summary jobs ---------------- */

  async _writeSummaryFields(entry, fields) {
    const parsed = parseId(entry.id)
    if (parsed === null) throw new ArchiveError('条目 id 不合法。', 'invalid-id')
    await this.backupFile(parsed.folder, parsed.file)
    const document = serializeFrontmatter({
      date: entry.date,
      title: entry.title,
      folder: entry.folder,
      sections: entry.sections,
      created: entry.created,
      updated: entry.updated,
      summary: fields.summary,
      summarySource: fields.summarySource,
      summaryUpdated: stamp(),
    }) + entry.body
    await this._atomicWrite(path.join(this.root, parsed.folder, parsed.file), document)
    this.cache.delete(entry.id)
    return this.readEntryById(entry.id)
  }

  /**
   * Queue one automatic summary. The first read after queueing exposes
   * summaryPending for the UI; the markdown is rewritten once the model (or
   * local fallback) returns. A manual summary always wins.
   */
  _requestSummary(id) {
    if (!this.ai || typeof this.ai.generateSummary !== 'function') return
    if (this.summaryJobs.has(id)) return
    const parsed = parseId(id)
    if (parsed === null) return
    const job = { startedAt: Date.now(), phase: 'generating', cancelled: false, promise: null }
    this.summaryJobs.set(id, job)
    this.cache.delete(id)
    job.promise = (async () => {
      let retry = false
      try {
        const entry = await this._readEntry(parsed.folder, parsed.file)
        if (entry === null || entry.summarySource === 'user' || job.cancelled) return
        let result
        try {
          result = await this.ai.generateSummary(entry)
        } catch {
          result = { summary: fallbackSummary(entry.body), source: 'local', degraded: true }
        }
        const summary = typeof result?.summary === 'string' && result.summary.trim() !== '' ? result.summary.trim() : fallbackSummary(entry.body)
        const summarySource = result?.source === 'ai' ? 'ai' : (result?.source === 'local' ? 'local' : 'ai')
        const latest = await this._readEntry(parsed.folder, parsed.file)
        if (latest === null || latest.summarySource === 'user' || job.cancelled) return
        if (latest.body !== entry.body) {
          // Content changed while the model was thinking; never write a stale summary.
          retry = true
          return
        }
        job.phase = 'writing'
        if (job.cancelled) return
        await this._writeSummaryFields(latest, { summary, summarySource })
      } catch {
        /* A summary is helpful, never required for saving or reading a note. */
      } finally {
        if (this.summaryJobs.get(id) === job) this.summaryJobs.delete(id)
        this.cache.delete(id)
        if (retry && !job.cancelled) this._requestSummary(id)
      }
    })()
  }

  async _cancelSummary(id) {
    const job = this.summaryJobs.get(id)
    if (!job) return
    job.cancelled = true
    if (job.phase === 'writing' && job.promise) {
      try { await job.promise } catch { /* ignore */ }
    }
  }

  async ensureSummary(id) {
    const entry = await this.readEntryById(id)
    if (entry.summarySource === 'user') return entry
    if (entry.summary.trim() !== '') return entry
    this._requestSummary(id)
    return this.readEntryById(id)
  }

  async updateSummary(id, { summary, source } = {}) {
    const entry = await this.readEntryById(id)
    await this._cancelSummary(id)
    const clean = String(summary ?? '').replace(/\s+/g, ' ').trim()
    if (clean === '') throw new ArchiveError('摘要不能为空。', 'empty-summary')
    if (clean.length > 500) throw new ArchiveError('摘要最多 500 个字。', 'summary-too-long')
    return this._writeSummaryFields(entry, { summary: clean, summarySource: source === 'ai' ? 'ai' : 'user' })
  }

  async rewriteSummary(id, options = {}) {
    const entry = await this.readEntryById(id)
    if (!this.ai || typeof this.ai.generateSummary !== 'function') {
      throw new ArchiveError('DSH 的模型服务暂时不可用。', 'ai-unavailable')
    }
    const result = await this.ai.generateSummary(entry, { rewrite: true, avoid: typeof options.avoid === 'string' ? options.avoid : entry.summary })
    return result
  }

  getBackfillStatus() {
    const job = this.backfill
    if (job === null || job === undefined) {
      return { running: false, total: 0, done: 0, ai: 0, local: 0, failed: 0, cancelRequested: false, startedAt: null, finishedAt: null, currentTitle: null }
    }
    return {
      running: job.running === true,
      total: job.total,
      done: job.done,
      ai: job.ai,
      local: job.local,
      failed: job.failed,
      cancelRequested: job.cancelRequested === true,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      currentTitle: job.currentTitle ?? null,
    }
  }

  async startSummaryBackfill() {
    await this.ensure()
    if (this.backfill !== null && this.backfill.running === true) return this.getBackfillStatus()
    const folders = await this.listFolders()
    const builtin = new Set(folders.filter(folder => folder.builtin === true).map(folder => folder.name))
    const entries = await this.listEntries({})
    const targets = entries.filter(entry => {
      if (builtin.has(entry.folder) || entry.summarySource === 'user') return false
      if (typeof entry.summary === 'string' && entry.summary.trim() !== '' && entry.summarySource !== 'local') return false
      return true
    })
    const job = { running: true, total: targets.length, done: 0, ai: 0, local: 0, failed: 0, cancelRequested: false, startedAt: stamp(), finishedAt: null, currentTitle: null }
    this.backfill = job
    if (targets.length === 0) {
      job.running = false
      job.finishedAt = stamp()
      return this.getBackfillStatus()
    }
    void this._runSummaryBackfill(targets, job)
    return this.getBackfillStatus()
  }

  async _runSummaryBackfill(targets, job) {
    for (const target of targets) {
      if (job.cancelRequested) break
      const parsed = parseId(target.id)
      if (parsed === null) { job.done += 1; continue }
      await this._cancelSummary(target.id)
      let entry = await this._readEntry(parsed.folder, parsed.file)
      if (entry === null) { job.done += 1; continue }
      if (entry.summarySource === 'user' || (typeof entry.summary === 'string' && entry.summary.trim() !== '' && entry.summarySource !== 'local')) {
        job.done += 1
        continue
      }
      job.currentTitle = entry.title || `${entry.folder} · ${entry.date}`
      let result
      try {
        result = this.ai && typeof this.ai.generateSummary === 'function'
          ? await this.ai.generateSummary(entry)
          : { summary: fallbackSummary(entry.body), source: 'local', degraded: true }
      } catch {
        result = { summary: fallbackSummary(entry.body), source: 'local', degraded: true }
      }
      if (job.cancelRequested) break
      const latest = await this._readEntry(parsed.folder, parsed.file)
      if (latest === null) { job.done += 1; job.failed += 1; continue }
      if (latest.summarySource === 'user') { job.done += 1; continue }
      if (latest.body !== entry.body) { job.done += 1; job.failed += 1; continue }
      try {
        const summary = typeof result?.summary === 'string' && result.summary.trim() !== '' ? result.summary.trim() : fallbackSummary(latest.body)
        const source = result?.source === 'ai' ? 'ai' : 'local'
        await this._writeSummaryFields(latest, { summary, summarySource: source })
        job.done += 1
        if (source === 'ai') job.ai += 1
        else job.local += 1
      } catch {
        job.done += 1
        job.failed += 1
      }
    }
    job.currentTitle = null
    job.running = false
    job.finishedAt = stamp()
  }

  cancelSummaryBackfill() {
    if (this.backfill !== null && this.backfill !== undefined && this.backfill.running === true) this.backfill.cancelRequested = true
    return this.getBackfillStatus()
  }

  async applyTopicSuggestions(items, vocabulary = null) {
    if (!Array.isArray(items)) throw new ArchiveError('话题建议格式不对。', 'invalid-topics')
    const chosen = Array.isArray(vocabulary) && vocabulary.length > 0
      ? { version: 1, topics: this._cleanTopicList(vocabulary) }
      : await this.readTopicsDoc()
    const allowed = new Set(chosen.topics.map(topic => topic.name))
    let entriesChanged = 0
    let tagsAdded = 0
    let tagsRemoved = 0
    for (const item of items) {
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string') continue
      const parsed = parseId(item.id)
      if (parsed === null) continue
      const entry = await this._readEntry(parsed.folder, parsed.file)
      if (entry === null) continue
      await this._cancelSummary(entry.id)
      const oldStandalone = standaloneTagsFromBody(entry.body)
      const inlineTags = inlineTagsFromBody(entry.body)
      const existing = new Set(inlineTags)
      const proposed = []
      for (const raw of Array.isArray(item.tags) ? item.tags : []) {
        const tag = String(raw ?? '').replace(/^[@#]+/, '').replace(/[\s,，。；;、]+/g, '').slice(0, 16)
        if (!allowed.has(tag) || proposed.includes(tag)) continue
        proposed.push(tag)
        if (proposed.length >= 2) break
      }
      const sameAsOld = oldStandalone.length > 0 && oldStandalone.length === proposed.length && oldStandalone.every(tag => proposed.includes(tag))
      if (sameAsOld) continue
      const toAppend = proposed.filter(tag => !existing.has(tag))
      if (oldStandalone.length === 0 && toAppend.length === 0) continue
      let base = oldStandalone.length > 0 ? removeStandaloneTagLines(entry.body) : entry.body
      let body = base.replace(/\s+$/, '')
      if (toAppend.length > 0) body = `${body === '' ? '' : body + '\n\n'}${toAppend.map(tag => `@${tag}`).join(' ')}\n`
      else body += '\n'
      if (body === entry.body) continue
      await this.backupFile(parsed.folder, parsed.file)
      const now = stamp()
      const document = serializeFrontmatter({
        date: entry.date,
        title: entry.title,
        folder: entry.folder,
        sections: entry.sections,
        created: entry.created,
        updated: now,
        summary: entry.summary,
        summarySource: entry.summarySource,
        summaryUpdated: entry.summaryUpdated,
      }) + body
      await this._atomicWrite(path.join(this.root, parsed.folder, parsed.file), document)
      this.cache.delete(entry.id)
      entriesChanged += 1
      tagsAdded += toAppend.length
      tagsRemoved += oldStandalone.length
    }
    if (Array.isArray(vocabulary) && vocabulary.length > 0) await this.updateTopicVocabulary(chosen.topics)
    return { entries: entriesChanged, tags: tagsAdded, removed: tagsRemoved, vocabulary: chosen.topics.length }
  }

  async deleteEntry(id) {
    const parsed = parseId(id)
    if (parsed === null) throw new ArchiveError('条目 id 不合法。', 'invalid-id')
    await this.ensure()
    await this._cancelSummary(id)
    const entry = await this._readEntry(parsed.folder, parsed.file)
    if (entry === null) throw new ArchiveError('找不到这条记录。', 'entry-not-found')
    const candidates = new Map()
    for (const ref of extractAssetReferences(entry.body, this.root, parsed.folder)) {
      if (ref.relative) candidates.set(assetKey(ref.path), ref.path)
    }
    const bucket = this._trashStamp()
    await this.trashFile(parsed.folder, parsed.file, bucket)
    const assets = await this._trashReferencedAssets([...candidates.values()], bucket)
    return { id, trashed: true, assetsMoved: assets.moved, assetsFailed: assets.failed }
  }

  /* ---------------- search / calendar / stats ---------------- */

  async search({ query, folder, from, to, limit = 60 }) {
    const tokens = String(query ?? '').trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    const wantedTags = []
    const keywords = []
    for (const token of tokens) {
      if (token.startsWith('@') && token.length > 1) wantedTags.push(token.slice(1))
      else keywords.push(token)
    }
    const entries = await this.listEntries({ folder, from, to })
    const hits = []
    for (const entry of entries) {
      if (wantedTags.length > 0 && !wantedTags.every(tag => entry.tags.includes(tag))) continue
      const haystack = `${entry.title}\n${entry.body}`.toLowerCase()
      if (!keywords.every(word => haystack.includes(word.toLowerCase()))) continue
      let field = 'body'
      let snippet = entry.excerpt || entry.firstLine || entry.title
      let earliest = -1
      let earliestLength = 0
      const lowerBody = entry.body.toLowerCase()
      for (const word of keywords) {
        const index = lowerBody.indexOf(word.toLowerCase())
        if (index >= 0 && (earliest < 0 || index < earliest)) {
          earliest = index
          earliestLength = word.length
        }
      }
      if (earliest >= 0) {
        snippet = snippetAround(entry.body, earliest, earliestLength)
      } else if (keywords.length > 0) {
        field = 'title'
        snippet = entry.title
      }
      hits.push({
        id: entry.id,
        folder: entry.folder,
        date: entry.date,
        title: entry.title,
        field,
        snippet,
        tags: entry.tags,
      })
      if (hits.length >= limit) break
    }
    return hits
  }

  /* ---------------- overview review card ---------------- */

  _reviewWeight(entry, meta, now) {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const date = new Date(`${entry.date}T00:00:00`)
    const ageDays = Number.isFinite(date.getTime()) ? Math.max(0, Math.round((today.getTime() - date.getTime()) / 86400000)) : 0
    let weight = 1
    weight += Math.min(ageDays / 14, 3) * 0.9
    if (!meta.lastReviewedAt) {
      weight += 0.9
    } else {
      const reviewed = Date.parse(meta.lastReviewedAt)
      if (Number.isFinite(reviewed)) {
        const since = (now - reviewed) / 86400000
        if (since >= 0 && since < 3) weight *= 0.45
        weight += Math.min(Math.max(since, 0) / 21, 2) * 0.35
      }
    }
    const openTasks = (String(entry.body ?? '').match(/^\s*[-*]\s+\[ \]\s+/gm) ?? []).length
    weight += Math.min(openTasks, 3) * 0.4
    if (entry.tags.some(tag => CORE_REVIEW_TAGS.includes(tag))) weight += 0.55
    if (meta.lastSkippedAt) {
      const skipped = Date.parse(meta.lastSkippedAt)
      if (Number.isFinite(skipped) && (now - skipped) / 86400000 < 7) weight *= 0.5
    }
    if (entry.words < 25) weight *= 0.55
    return Math.max(0.03, weight)
  }

  _pickReviewEntry(entries, prefs, avoidId) {
    if (entries.length === 0) return null
    const seed = `${dateKey()}:${prefs.cycle ?? 0}`
    const random = mulberry32(hashString(seed))
    const now = Date.now()
    const metaMap = prefs.reviewMeta ?? {}
    const items = entries.map(entry => {
      const meta = metaMap[entry.id] ?? {}
      let weight = this._reviewWeight(entry, meta, now)
      if (avoidId && entry.id === avoidId && entries.length > 1) weight *= 0.025
      return { entry, weight }
    })
    const total = items.reduce((sum, item) => sum + item.weight, 0)
    let roll = random() * total
    for (const item of items) {
      if (roll < item.weight) return item.entry
      roll -= item.weight
    }
    return items[items.length - 1].entry
  }

  async _reviewEntries(prefs) {
    const folders = await this.listFolders()
    const byName = new Map(folders.map(folder => [folder.name, folder]))
    const entries = await this.listEntries({})
    const today = dateKey()
    return entries.filter(entry => {
      if (!(entry.date < today)) return false
      const folder = byName.get(entry.folder)
      if (!folder || folder.builtin === true) return false
      if (Array.isArray(prefs.allowedFolders) && !prefs.allowedFolders.includes(folder.id)) return false
      return entry.words >= 8
    })
  }

  async pickReview({ next = false } = {}) {
    await this.ensure()
    const today = dateKey()
    let prefs = await this.readPreferences()
    if (prefs.reviewEnabled === false) {
      this.reviewPick = null
      return null
    }
    let prefsChanged = false
    if (prefs.cycleDate !== today) {
      prefs.cycleDate = today
      prefs.cycle = 0
      prefsChanged = true
    }
    const oldKey = `${today}:${prefs.cycle ?? 0}`
    let avoidId = null
    if (next === true) {
      let currentId = this.reviewPick && this.reviewPick.key === oldKey ? this.reviewPick.id : null
      if (!currentId) {
        const entries = await this._reviewEntries(prefs)
        currentId = this._pickReviewEntry(entries, prefs, null)?.id ?? null
      }
      if (currentId) {
        const meta = prefs.reviewMeta[currentId] ?? {}
        prefs.reviewMeta[currentId] = { ...meta, lastSkippedAt: stamp() }
        avoidId = currentId
      }
      prefs.cycle = (prefs.cycle ?? 0) + 1
      prefs.cycleDate = today
      prefsChanged = true
    }
    if (prefsChanged) await this.writePreferences(prefs)
    const key = `${today}:${prefs.cycle ?? 0}`
    const entries = await this._reviewEntries(prefs)
    if (this.reviewPick && this.reviewPick.key === key && entries.some(entry => entry.id === this.reviewPick.id)) {
      return this.readEntryById(this.reviewPick.id)
    }
    const picked = this._pickReviewEntry(entries, prefs, avoidId)
    this.reviewPick = picked ? { key, id: picked.id } : null
    return picked
  }

  async markReviewSeen(id) {
    await this.ensure()
    const entry = await this.readEntryById(id)
    const prefs = await this.readPreferences()
    const meta = prefs.reviewMeta[id] ?? {}
    prefs.reviewMeta[id] = {
      ...meta,
      count: Number.isFinite(meta.count) ? meta.count + 1 : 1,
      lastReviewedAt: stamp(),
    }
    await this.writePreferences(prefs)
    return { id: entry.id }
  }

  async calendar({ folder, month }) {
    const entries = await this.listEntries({ folder })
    const counts = {}
    for (const entry of entries) {
      if (typeof month === 'string' && month !== '' && !entry.date.startsWith(month)) continue
      counts[entry.date] = (counts[entry.date] ?? 0) + 1
    }
    return counts
  }

  async stats({ folder } = {}) {
    const entries = await this.listEntries({ folder })
    const today = dateKey()
    const thisMonth = today.slice(0, 7)
    const monthDates = new Set()
    let monthCount = 0
    for (const entry of entries) {
      if (entry.date.startsWith(thisMonth)) {
        monthCount += 1
        monthDates.add(entry.date)
      }
    }
    const daySet = new Set(entries.map(entry => entry.date))
    let streak = 0
    const cursor = new Date()
    if (!daySet.has(dateKey(cursor))) cursor.setDate(cursor.getDate() - 1)
    while (daySet.has(dateKey(cursor))) {
      streak += 1
      cursor.setDate(cursor.getDate() - 1)
    }
    return {
      total: entries.length,
      monthEntries: monthCount,
      monthDays: monthDates.size,
      streak,
      days: daySet.size,
      lastDate: entries.length > 0 ? entries[0].date : '',
    }
  }

  /** Per-folder cards: count, last date, days written this month. */
  async overview() {
    const folders = await this.listFolders()
    const entries = await this.listEntries({})
    const thisMonth = dateKey().slice(0, 7)
    const monthByDate = new Map()
    let monthEntries = 0
    for (const entry of entries) {
      if (!entry.date.startsWith(thisMonth)) continue
      monthEntries += 1
      monthByDate.set(entry.date, (monthByDate.get(entry.date) ?? 0) + 1)
    }
    const daySet = new Set(entries.map(entry => entry.date))
    let streak = 0
    const cursor = new Date()
    if (!daySet.has(dateKey(cursor))) cursor.setDate(cursor.getDate() - 1)
    while (daySet.has(dateKey(cursor))) {
      streak += 1
      cursor.setDate(cursor.getDate() - 1)
    }
    const cards = folders.map(folder => {
      const own = entries.filter(entry => entry.folder === folder.name)
      const monthDays = new Set(own.filter(entry => entry.date.startsWith(thisMonth)).map(entry => entry.date)).size
      return {
        id: folder.id,
        name: folder.name,
        color: folder.color,
        order: folder.order,
        builtin: folder.builtin === true,
        template: folder.template,
        count: own.length,
        lastDate: own.length > 0 ? own[0].date : '',
        monthDays,
        sections: folder.template.sections.map(section => section.name),
      }
    })
    return {
      rootDir: this.root,
      folders: cards,
      stats: {
        total: entries.length,
        monthEntries,
        monthDays: monthByDate.size,
        streak,
        days: daySet.size,
      },
    }
  }
}

/** Error carrying a stable machine code for route/tool responses. */
class ArchiveError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'ArchiveError'
    this.code = code
  }
}

/** Split `folder/file.md` into its parts; null when the shape is wrong. */
function parseId(id) {
  if (typeof id !== 'string' || id.trim() === '') return null
  const value = id.trim().replace(/\\/g, '/')
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return null
  const folder = value.slice(0, slash)
  const file = value.slice(slash + 1)
  if (file.includes('/') || folder.includes('/')) return null
  if (folder === '.' || folder === '..' || file === '.' || file === '..') return null
  if (!file.toLowerCase().endsWith('.md')) return null
  return { folder, file }
}

function compareEntries(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1
  if (a.created !== b.created) return a.created < b.created ? 1 : -1
  if (a.seq !== b.seq) return b.seq - a.seq
  return a.file < b.file ? 1 : -1
}

/** ±30 characters around a match, with ellipses. */
function snippetAround(body, index, length) {
  const pad = 30
  const start = Math.max(0, index - pad)
  const end = Math.min(body.length, index + length + pad)
  const head = body.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${head}${end < body.length ? '…' : ''}`
}

/* ------------------------------------------------------------------ */
/* HTTP route family                                                   */
/* ------------------------------------------------------------------ */

function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(res, status, value) {
  if (res.writableEnded) return
  const payload = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ArchiveError('请求体太大了。', 'body-too-large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ArchiveError('请求体不是合法 JSON。', 'invalid-json')
  }
}

function parseQuery(url) {
  const out = {}
  for (const [key, value] of url.searchParams.entries()) out[key] = value
  return out
}

/* ------------------------------------------------------------------ */
/* local media (images / audio embedded in entries) and file opening   */
/* ------------------------------------------------------------------ */

/** File types the reader may serve from local disk into the page. */
const MEDIA_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/opus', '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
}

/** Largest local media file the reader will stream into the page. */
const MAX_MEDIA_BYTES = 1024 * 1024 * 1024

/** Largest file the editor will import into the archive in one upload. */
const MAX_UPLOAD_BYTES = 256 * 1024 * 1024

/** Windows-safe, collision-free-ish display name for an imported file. Never contains path separators. */
function sanitizeAssetName(raw) {
  let value = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|#%]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  value = value.replace(/^[.\s]+/g, '').replace(/[.\s]+$/g, '')
  if (value === '') return 'file'
  let ext = path.extname(value)
  let base = ext === '' ? value : value.slice(0, value.length - ext.length)
  if (!/^\.[A-Za-z0-9]{1,12}$/.test(ext)) {
    ext = ''
    base = value
  }
  base = base.trim()
  if (base === '') base = 'file'
  if (base.length > 80) base = base.slice(0, 80).trim() || 'file'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = '_' + base
  return base + ext
}

/** Read a raw binary request body into memory, with a hard size ceiling. */
async function readBinaryBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) {
      throw new ArchiveError(`文件太大了，单个文件最多 ${Math.floor(limit / 1024 / 1024)} MB。`, 'file-too-large')
    }
    chunks.push(buffer)
  }
  if (size === 0) throw new ArchiveError('文件内容是空的。', 'empty-file')
  return Buffer.concat(chunks, size)
}

/** Write an imported file without ever overwriting an existing one: name.ext, name-2.ext, name-3.ext … */
async function writeUniqueAsset(dir, fileName, buffer) {
  const ext = path.extname(fileName)
  const base = ext === '' ? fileName : fileName.slice(0, fileName.length - ext.length)
  for (let attempt = 1; attempt <= 2000; attempt += 1) {
    const candidate = attempt === 1 ? fileName : `${base}-${attempt}${ext}`
    try {
      await fs.writeFile(path.join(dir, candidate), buffer, { flag: 'wx' })
      return candidate
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'EEXIST') continue
      throw error
    }
  }
  throw new ArchiveError('同名文件太多了，改个名字再试。', 'name-collision')
}

/** POST assets/upload?name=…&date=YYYY-MM-DD (raw binary body) → save under <root>/.assets/<date>/ and return the relative markdown path. */
async function handleAssetUpload(req, res, rootDir, query) {
  const buffer = await readBinaryBody(req, MAX_UPLOAD_BYTES)
  const safeName = sanitizeAssetName(query.name)
  const dateFolder = isDateKey(query.date) ? query.date : dateKey()
  const dir = path.join(rootDir, ASSETS_DIR, dateFolder)
  await fs.mkdir(dir, { recursive: true })
  const savedName = await writeUniqueAsset(dir, safeName, buffer)
  sendJson(res, 200, {
    ok: true,
    name: savedName,
    dir: dateFolder,
    path: `../${ASSETS_DIR}/${dateFolder}/${savedName}`,
    size: buffer.length,
  })
}

/** Case-insensitive key on Windows so the same copied file is recognised regardless of path casing. */
function assetKey(filePath) {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath
}

/** Return the absolute path when it is strictly inside <root>/.assets, otherwise null. */
function assetPathInside(rootDir, candidate) {
  const assetsRoot = path.resolve(rootDir, ASSETS_DIR)
  const absolute = path.resolve(candidate)
  const relative = path.relative(assetsRoot, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null
  return absolute
}

/** Raw and percent-decoded variants of a path destination. */
function pathVariants(value) {
  const variants = [value]
  if (/%[0-9a-fA-F]{2}/.test(value)) {
    try {
      const decoded = decodeURIComponent(value)
      if (decoded !== value) variants.push(decoded)
    } catch {
      /* keep the raw value only */
    }
  }
  return variants
}

/**
 * Pull markdown image / link destinations out of an entry and keep those that resolve inside
 * <root>/.assets. Fenced code blocks and inline code are ignored. Each result carries whether
 * its destination was written as a relative path; absolute paths and file:// URLs are flagged false.
 */
function extractAssetReferences(text, rootDir, folderName) {
  const refs = new Map()
  const cleaned = String(text ?? '')
    .replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '')
    .replace(/`[^`\n]*`/g, '')
  const pattern = /!?\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\n]+?)\s*\)/g
  let match
  while ((match = pattern.exec(cleaned)) !== null) {
    let dest = match[1].trim()
    if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim()
    if (dest === '') continue
    let relativeSyntax = false
    let candidates
    if (/^file:/i.test(dest)) {
      try {
        candidates = [fileURLToPath(dest)]
      } catch {
        candidates = []
      }
    } else if (/^[a-zA-Z]:[\\/]/.test(dest) || dest.startsWith('\\\\') || dest.startsWith('/')) {
      candidates = pathVariants(dest)
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
      continue
    } else {
      relativeSyntax = true
      const base = path.join(rootDir, folderName)
      candidates = pathVariants(dest).map(value => path.resolve(base, value))
    }
    for (const candidate of candidates) {
      const inside = assetPathInside(rootDir, candidate)
      if (inside === null) continue
      const key = assetKey(inside)
      const existing = refs.get(key)
      if (existing === undefined || (relativeSyntax && !existing.relative)) refs.set(key, { path: inside, relative: relativeSyntax })
    }
  }
  return [...refs.values()]
}

/** Resolve a markdown destination (absolute, file://, or relative to the entry's folder). */
function resolveLocalCandidate(value, rootDir, folder) {
  if (path.isAbsolute(value)) return path.normalize(value)
  let base = rootDir
  if (typeof folder === 'string') {
    const clean = folder.trim()
    if (clean !== '' && clean !== '.' && clean !== '..' && !/[\\/]/.test(clean)) base = path.join(rootDir, clean)
  }
  return path.resolve(base, value)
}

/** Find an existing regular file named by a markdown destination. */
async function resolveExistingFile(raw, rootDir, folder) {
  let value = String(raw ?? '').trim()
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim()
  if (value === '') return { ok: false, status: 400, code: 'invalid-path', error: '文件路径为空。' }
  if (/^file:/i.test(value)) {
    try {
      value = fileURLToPath(value)
    } catch {
      return { ok: false, status: 400, code: 'invalid-path', error: '这不是一个可用的文件地址。' }
    }
  }
  const variants = [value]
  if (/%[0-9a-fA-F]{2}/.test(value)) {
    try {
      const decoded = decodeURIComponent(value)
      if (decoded !== value) variants.push(decoded)
    } catch {
      /* keep the raw value */
    }
  }
  for (const variant of variants) {
    const target = resolveLocalCandidate(variant, rootDir, folder)
    let info
    try {
      info = await fs.stat(target)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    return { ok: true, target, stat: info }
  }
  return { ok: false, status: 404, code: 'media-not-found', error: '找不到这个文件：' + value }
}

/** Parse a single `bytes=` range header. */
function parseRangeHeader(header, size) {
  if (typeof header !== 'string' || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null || (match[1] === '' && match[2] === '')) return null
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return { invalid: true }
  return { start, end }
}

/** Stream a local image / audio / video file to the page (loopback only, caller checked). */
async function serveMedia(req, res, rootDir, query) {
  const found = await resolveExistingFile(query.path, rootDir, query.folder)
  if (!found.ok) {
    sendJson(res, found.status, { error: found.error, code: found.code })
    return
  }
  const type = MEDIA_TYPES[path.extname(found.target).toLowerCase()]
  if (type === undefined) {
    sendJson(res, 415, { error: '这种文件不能在日精进里直接显示：' + path.basename(found.target), code: 'unsupported-media' })
    return
  }
  const size = found.stat.size
  if (size > MAX_MEDIA_BYTES) {
    sendJson(res, 413, { error: '文件太大了，没法在页面里显示。', code: 'media-too-large' })
    return
  }
  const headers = {
    'content-type': type,
    'cache-control': 'no-cache',
    'accept-ranges': 'bytes',
  }
  const range = parseRangeHeader(req.headers?.range, size)
  if (range !== null && range.invalid) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` })
    res.end()
    return
  }
  try {
    if (range !== null) {
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': range.end - range.start + 1,
      })
    } else {
      res.writeHead(200, { ...headers, 'content-length': size })
    }
  } catch {
    sendJson(res, 500, { error: '读取文件失败。', code: 'media-read-failed' })
    return
  }
  const stream = createReadStream(found.target, range === null ? undefined : { start: range.start, end: range.end })
  stream.on('error', () => {
    try {
      res.destroy()
    } catch {
      /* already closed */
    }
  })
  stream.pipe(res)
}

/** Append one line to the local open log; logging must never block opening a file. */
async function appendOpenLog(line) {
  try {
    const dir = path.join(os.homedir(), '.dsh')
    await fs.mkdir(dir, { recursive: true })
    await fs.appendFile(path.join(dir, 'daily-review-open.log'), `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

/** Ask Electron to open the file with its default handler. */
async function openViaElectronShell(target) {
  const electron = await import('electron')
  const shell = electron?.shell ?? electron?.default?.shell
  if (shell === undefined || shell === null || typeof shell.openPath !== 'function') {
    throw new Error('当前运行时没有 Electron shell.openPath')
  }
  const message = await shell.openPath(target)
  if (message !== '' && message !== undefined && message !== null) throw new Error(String(message))
}

/** Windows: let PowerShell's Start-Process invoke the file association, and report failures instead of firing and forgetting. */
function openViaWindowsShell(target) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:DSH_DR_OPEN_TARGET'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: { ...process.env, DSH_DR_OPEN_TARGET: target },
      })
    } catch (error) {
      reject(error)
      return
    }
    let stderr = ''
    child.stderr.on('data', chunk => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8')
    })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() === '' ? `PowerShell 退出码 ${code}` : stderr.trim()))
    })
  })
}

/** POSIX fallback: hand the path to open / xdg-open. */
function openViaPlatformLauncher(target) {
  return new Promise((resolve, reject) => {
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
    let child
    try {
      child = spawn(command, [target], { stdio: 'ignore' })
    } catch (error) {
      reject(error)
      return
    }
    let stderr = ''
    child.once('error', reject)
    child.on('exit', code => {
      if (code === 0 || code === null) resolve()
      else reject(new Error(`${command} 退出码 ${code}${stderr === '' ? '' : '：' + stderr}`))
    })
  })
}

/**
 * Open a local file with the system default program.
 * On Windows the PowerShell file-association route goes first (it is what Explorer's
 * "open" does); the Electron shell is only the fallback. Every attempt leaves a line
 * in ~/.dsh/daily-review-open.log so "nothing happened" can be told apart from "opened
 * in a background window".
 */
async function openWithSystem(target) {
  const runtime = process.versions.electron !== undefined ? `electron ${process.versions.electron}` : `node ${process.version}`
  await appendOpenLog(`open start target="${target}" platform=${process.platform} runtime=${runtime}`)
  const errors = []
  const attempt = async (via, action) => {
    try {
      await action()
      await appendOpenLog(`open ok via=${via}`)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`${via}：${message}`)
      await appendOpenLog(`open fail via=${via}: ${message}`)
      return false
    }
  }
  if (process.platform === 'win32') {
    if (await attempt('windows-shell', () => openViaWindowsShell(target))) return
    if (await attempt('electron-shell', () => openViaElectronShell(target))) return
  } else {
    if (await attempt('electron-shell', () => openViaElectronShell(target))) return
    if (await attempt('platform-launcher', () => openViaPlatformLauncher(target))) return
  }
  throw new ArchiveError('没能打开这个文件：' + errors.join('；'), 'open-failed')
}

function createApiHandler(archive) {
  return async function dailyReviewApi(req, res) {
    try {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { error: '本机回环访问之外不可用。', code: 'forbidden' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== API_BASE && !url.pathname.startsWith(API_PREFIX)) {
        sendJson(res, 404, { error: 'unknown route', code: 'not-found' })
        return
      }
      const action = url.pathname.slice(API_BASE.length).replace(/^\//, '').replace(/\/$/, '')
      const query = parseQuery(url)
      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'GET') {
        switch (action) {
          case 'overview':
            sendJson(res, 200, await archive.overview())
            return
          case 'entries': {
            const entries = await archive.listEntries({
              folder: query.folder,
              from: query.from,
              to: query.to,
            })
            sendJson(res, 200, {
              entries: entries.map(entry => ({
                id: entry.id,
                folder: entry.folder,
                file: entry.file,
                date: entry.date,
                title: entry.title,
                sections: entry.sections,
                words: entry.words,
                excerpt: entry.excerpt,
                firstLine: entry.firstLine,
                summary: entry.summary,
                summarySource: entry.summarySource,
                summaryUpdated: entry.summaryUpdated,
                summaryPending: entry.summaryPending === true,
                tags: entry.tags,
                created: entry.created,
                updated: entry.updated,
                broken: entry.broken,
              })),
            })
            return
          }
          case 'entry': {
            const entry = await archive.readEntryById(query.id)
            sendJson(res, 200, { entry })
            return
          }
          case 'search': {
            const hits = await archive.search({
              query: query.q ?? '',
              folder: query.scope === 'all' ? undefined : query.folder,
              from: query.from,
              to: query.to,
            })
            sendJson(res, 200, { hits })
            return
          }
          case 'calendar': {
            const counts = await archive.calendar({ folder: query.folder, month: query.month })
            sendJson(res, 200, { days: counts })
            return
          }
          case 'stats': {
            sendJson(res, 200, await archive.stats({ folder: query.folder }))
            return
          }
          case 'preferences': {
            await archive.ensure()
            sendJson(res, 200, { preferences: await archive.readPreferences() })
            return
          }
          case 'topics/vocabulary': {
            const doc = await archive.readTopicsDoc()
            sendJson(res, 200, { topics: doc.topics, defaults: DEFAULT_TOPICS, maxPerEntry: 2, recommendedTopics: RECOMMENDED_TOPICS })
            return
          }
          case 'summaries/backfill/status':
            sendJson(res, 200, { status: archive.getBackfillStatus() })
            return
          case 'review': {
            const entry = await archive.pickReview({ next: false })
            sendJson(res, 200, { entry })
            return
          }
          case 'config':
            sendJson(res, 200, { rootDir: archive.root })
            return
          case 'media':
            await serveMedia(req, res, archive.root, query)
            return
          default:
            sendJson(res, 404, { error: 'unknown route', code: 'not-found' })
            return
        }
      }

      if (method === 'POST') {
        if (action === 'assets/upload') {
          await handleAssetUpload(req, res, archive.root, query)
          return
        }
        const body = await readJsonBody(req)
        switch (action) {
          case 'folders/create':
            sendJson(res, 200, { folder: await archive.createFolder(body) })
            return
          case 'folders/update':
            sendJson(res, 200, { folder: await archive.updateFolder(body) })
            return
          case 'folders/reorder':
            sendJson(res, 200, { folders: await archive.reorderFolders(body.ids) })
            return
          case 'folders/delete':
            sendJson(res, 200, { deleted: await archive.deleteFolder(body.id) })
            return
          case 'entry/save':
            sendJson(res, 200, { entry: await archive.writeEntry(body) })
            return
          case 'entry/delete':
            sendJson(res, 200, { deleted: await archive.deleteEntry(body.id) })
            return
          case 'preferences/update':
            sendJson(res, 200, { preferences: await archive.updatePreferences(body) })
            return
          case 'review/next':
            sendJson(res, 200, { entry: await archive.pickReview({ next: true }) })
            return
          case 'review/seen':
            sendJson(res, 200, { ok: await archive.markReviewSeen(body.id) })
            return
          case 'entry/summary/ensure':
            sendJson(res, 200, { entry: await archive.ensureSummary(body.id) })
            return
          case 'entry/summary/update':
            sendJson(res, 200, { entry: await archive.updateSummary(body.id, { summary: body.summary, source: body.source }) })
            return
          case 'entry/summary/rewrite':
            sendJson(res, 200, { result: await archive.rewriteSummary(body.id, { avoid: body.avoid }) })
            return
          case 'topics/suggest': {
            const scope = body.scope === 'all' ? 'all' : 'folder'
            const folders = await archive.listFolders()
            const builtinNames = new Set(folders.filter(folder => folder.builtin === true).map(folder => folder.name))
            const entries = (await archive.listEntries({ folder: scope === 'all' ? undefined : body.folder }))
              .filter(entry => !builtinNames.has(entry.folder))
            const topicsDoc = await archive.readTopicsDoc()
            const organized = await archive.ai.suggestTopics(entries, { vocabulary: topicsDoc.topics, recommendedTopics: RECOMMENDED_TOPICS })
            const suggestions = organized.items
            const byId = new Map(entries.map(entry => [entry.id, entry]))
            const items = suggestions.map(item => {
              const entry = byId.get(item.id)
              return {
                ...item,
                title: entry?.title ?? '',
                date: entry?.date ?? '',
                folder: entry?.folder ?? '',
                excerpt: entry?.excerpt ?? '',
                currentTags: entry?.tags ?? [],
                standaloneTags: entry === undefined ? [] : standaloneTagsFromBody(entry.body),
                inlineTags: entry === undefined ? [] : inlineTagsFromBody(entry.body),
              }
            })
            sendJson(res, 200, { items, total: entries.length, scope, folder: scope === 'folder' ? body.folder : null, vocabulary: organized.vocabulary, planDegraded: organized.planDegraded === true, recommendedTopics: RECOMMENDED_TOPICS })
            return
          }
          case 'topics/apply':
            sendJson(res, 200, { result: await archive.applyTopicSuggestions(body.items, body.vocabulary) })
            return
          case 'topics/vocabulary/update': {
            const doc = await archive.updateTopicVocabulary(body.topics)
            sendJson(res, 200, { topics: doc.topics, defaults: DEFAULT_TOPICS, maxPerEntry: 2, recommendedTopics: RECOMMENDED_TOPICS })
            return
          }
          case 'summaries/backfill/start':
            sendJson(res, 200, { status: await archive.startSummaryBackfill() })
            return
          case 'summaries/backfill/cancel':
            sendJson(res, 200, { status: archive.cancelSummaryBackfill() })
            return
          case 'open': {
            const found = await resolveExistingFile(body.path, archive.root, body.folder)
            if (!found.ok) {
              sendJson(res, found.status, { error: found.error, code: found.code })
              return
            }
            await openWithSystem(found.target)
            sendJson(res, 200, { opened: true, path: found.target })
            return
          }
          default:
            sendJson(res, 404, { error: 'unknown route', code: 'not-found' })
            return
        }
      }

      sendJson(res, 405, { error: 'method not allowed', code: 'method-not-allowed' })
    } catch (error) {
      const code = error instanceof ArchiveError ? error.code : 'internal-error'
      const status = code === 'internal-error' ? 500 : 400
      sendJson(res, status, {
        error: error instanceof Error ? error.message : String(error),
        code,
      })
    }
  }
}

/* ------------------------------------------------------------------ */
/* agent tools                                                         */
/* ------------------------------------------------------------------ */

function textResult(value) {
  return [{ type: 'text', text: value }]
}

function entrySummaryLine(entry, index) {
  const title = entry.title === '' ? '' : ` 《${entry.title}》`
  return `${index + 1}. ${entry.date}${title} — ${entry.folder} · ${entry.words} 字 · ${entry.firstLine || entry.excerpt || '（空）'}`
}

function buildTools(archive) {
  const foldersTool = {
    name: 'daily_review_folders',
    description: 'List the user\'s daily-review (日精进) folders with entry counts, last date and each folder\'s section template. Call this first when the user asks to review or read their daily notes.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rootDir: { type: 'string' },
          folders: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                count: { type: 'integer' },
                lastDate: { type: 'string' },
                monthDays: { type: 'integer' },
                sections: { type: 'array', items: { type: 'string' } },
              },
              required: ['name', 'count', 'lastDate', 'monthDays', 'sections'],
            },
          },
        },
        required: ['rootDir', 'folders'],
      },
      render(_args, value) {
        const lines = [`日精进根目录：${value.rootDir}`]
        if (value.folders.length === 0) lines.push('（还没有任何文件夹）')
        for (const folder of value.folders) {
          lines.push(`- ${folder.name}：${folder.count} 篇${folder.lastDate === '' ? '' : `，最近 ${folder.lastDate}`}，本月 ${folder.monthDays} 天`)
          if (folder.sections.length > 0) lines.push(`  - 板块：${folder.sections.join(' / ')}`)
        }
        return textResult(lines.join('\n'))
      },
    },
    async execute() {
      const overview = await archive.overview()
      // Project onto exactly the declared output contract: the host rejects
      // undeclared properties because the schema sets additionalProperties:false.
      return {
        rootDir: overview.rootDir,
        folders: overview.folders.map(folder => ({
          name: folder.name,
          count: folder.count,
          lastDate: folder.lastDate,
          monthDays: folder.monthDays,
          sections: folder.sections,
        })),
      }
    },
  }

  const listTool = {
    name: 'daily_review_list',
    description: 'List daily-review entry summaries (date, title, first line, word count) without the full text. Optionally narrow by folder and by an inclusive YYYY-MM-DD date range.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        folder: { type: 'string', description: 'Folder name; omit to list every folder.' },
        from: { type: 'string', description: 'Inclusive start date, YYYY-MM-DD.' },
        to: { type: 'string', description: 'Inclusive end date, YYYY-MM-DD.' },
        limit: { type: 'integer', description: 'Maximum entries to return (default 50).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                folder: { type: 'string' },
                date: { type: 'string' },
                title: { type: 'string' },
                firstLine: { type: 'string' },
                words: { type: 'integer' },
                sections: { type: 'array', items: { type: 'string' } },
              },
              required: ['id', 'folder', 'date', 'title', 'firstLine', 'words', 'sections'],
            },
          },
        },
        required: ['total', 'entries'],
      },
      render(_args, value) {
        if (value.entries.length === 0) return textResult('这段时间没有日精进记录。')
        const lines = value.entries.map(entrySummaryLine)
        if (value.total > value.entries.length) lines.push(`（共 ${value.total} 篇，这里只列出前 ${value.entries.length} 篇）`)
        return textResult(lines.join('\n'))
      },
    },
    async execute(args) {
      const all = await archive.listEntries({ folder: args.folder, from: args.from, to: args.to })
      const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(500, args.limit)) : 50
      return {
        total: all.length,
        entries: all.slice(0, limit).map(entry => ({
          id: entry.id,
          folder: entry.folder,
          date: entry.date,
          title: entry.title,
          firstLine: entry.firstLine,
          words: entry.words,
          sections: entry.sections,
        })),
      }
    },
  }

  const readTool = {
    name: 'daily_review_read',
    description: 'Read one daily-review entry in full. Identify it either by id (from daily_review_list) or by folder plus date, optionally with a title when several entries share that day.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Entry id such as "学习/2026-10-25.md".' },
        folder: { type: 'string', description: 'Folder name, when using folder + date.' },
        date: { type: 'string', description: 'Entry date, YYYY-MM-DD.' },
        title: { type: 'string', description: 'Optional title to disambiguate several entries on one day.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          folder: { type: 'string' },
          date: { type: 'string' },
          title: { type: 'string' },
          sections: { type: 'array', items: { type: 'string' } },
          words: { type: 'integer' },
          body: { type: 'string' },
          found: { type: 'boolean' },
          note: { type: 'string' },
        },
        required: ['found', 'id', 'folder', 'date', 'title', 'sections', 'words', 'body'],
      },
      render(_args, value) {
        if (!value.found) return textResult(value.note ?? '没有找到这条记录。')
        const lines = [`${value.folder} · ${value.date}${value.title === '' ? '' : ` · ${value.title}`}（${value.words} 字）`]
        if (value.note !== undefined && value.note !== '') lines.push(value.note)
        lines.push('', value.body)
        return textResult(lines.join('\n'))
      },
    },
    async execute(args) {
      let entry = null
      if (typeof args.id === 'string' && args.id.trim() !== '') {
        try {
          entry = await archive.readEntryById(args.id)
        } catch {
          entry = null
        }
      } else if (typeof args.folder === 'string' && typeof args.date === 'string') {
        entry = await archive.findEntry({ folder: args.folder, date: args.date, title: args.title })
      }
      if (entry === null) {
        return {
          found: false,
          id: '',
          folder: typeof args.folder === 'string' ? args.folder : '',
          date: typeof args.date === 'string' ? args.date : '',
          title: '',
          sections: [],
          words: 0,
          body: '',
          note: '没有找到这条记录：先调用 daily_review_list 确认文件夹名和日期。',
        }
      }
      return {
        found: true,
        id: entry.id,
        folder: entry.folder,
        date: entry.date,
        title: entry.title,
        sections: entry.sections,
        words: entry.words,
        body: entry.body,
        note: entry.broken ? '这篇的 frontmatter 格式异常，内容按文件名日期读出。' : '',
      }
    },
  }

  const searchTool = {
    name: 'daily_review_search',
    description: 'Full-text search across daily-review entries and return a ±30 character snippet around each match. Use it to find recurring patterns before writing a review.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Text to look for (case-insensitive).' },
        folder: { type: 'string', description: 'Limit to one folder.' },
        from: { type: 'string', description: 'Inclusive start date, YYYY-MM-DD.' },
        to: { type: 'string', description: 'Inclusive end date, YYYY-MM-DD.' },
      },
      // 必填只能表达在这里。写成 `query: { required: true }` 是「参数方言」，
      // 不是 JSON Schema —— 宿主的 checkSchemaNode 会判定
      // `properties.query.required is not supported on type "string"`，
      // 工具注册即非法，会话里每一轮请求都会带着它被接口拒掉。
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                folder: { type: 'string' },
                date: { type: 'string' },
                title: { type: 'string' },
                field: { type: 'string' },
                snippet: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
              },
              required: ['id', 'folder', 'date', 'title', 'field', 'snippet'],
            },
          },
        },
        required: ['total', 'hits'],
      },
      render(_args, value) {
        if (value.hits.length === 0) return textResult('没有匹配的记录。')
        const lines = value.hits.map(hit => `${hit.date} · ${hit.folder}${hit.title === '' ? '' : ` 《${hit.title}》`}\n   ${hit.snippet}`)
        return textResult(`${value.total} 条匹配：\n${lines.join('\n')}`)
      },
    },
    async execute(args) {
      const hits = await archive.search({
        query: typeof args.query === 'string' ? args.query : '',
        folder: args.folder,
        from: args.from,
        to: args.to,
      })
      return { total: hits.length, hits }
    },
  }

  const writeTool = {
    name: 'daily_review_write',
    description: 'Write a daily-review entry. Only call this when the user explicitly asks you to save or append something to their daily review; never invent content on your own. mode "append" appends to that day\'s entry (creating it when missing), "create" always creates a new entry (same-day entries get a sequence number), and "overwrite" replaces an existing entry only after the user confirms. Every write backs up the previous file first.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        folder: { type: 'string', description: 'Folder name; it must already exist.' },
        date: { type: 'string', description: 'Entry date, YYYY-MM-DD.' },
        body: { type: 'string', description: 'Markdown body to write. Use "## 板块名" headings that match the folder template when you have no better structure.' },
        title: { type: 'string', description: 'Optional entry title.' },
        mode: { type: 'string', description: 'append (default) | create | overwrite.' },
        sections: { type: 'array', items: { type: 'string' }, description: 'Section names in order; omit to derive them from the "## " headings in body.' },
        id: { type: 'string', description: 'Entry id to overwrite; required for mode "overwrite".' },
        confirm: { type: 'boolean', description: 'Must be true for overwrite; the user has to agree to replacing existing content.' },
      },
      // 同上：必填集中在根节点，不能写在单个属性里。
      required: ['folder', 'date', 'body'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          folder: { type: 'string' },
          date: { type: 'string' },
          title: { type: 'string' },
          words: { type: 'integer' },
          mode: { type: 'string' },
        },
        required: ['id', 'folder', 'date', 'title', 'words', 'mode'],
      },
      render(_args, value) {
        return textResult(`已写入 ${value.folder} · ${value.date}${value.title === '' ? '' : ` · ${value.title}`}（${value.mode}，${value.words} 字）：${value.id}`)
      },
    },
    async execute(args) {
      const mode = args.mode === 'create' || args.mode === 'overwrite' ? args.mode : 'append'
      const folder = typeof args.folder === 'string' ? args.folder : ''
      const date = typeof args.date === 'string' ? args.date : ''
      const body = typeof args.body === 'string' ? args.body : ''
      if (mode === 'overwrite') {
        if (args.confirm !== true) {
          throw new ArchiveError('覆盖会替换掉已有正文：请先向用户确认，再带 confirm: true 重新调用。', 'overwrite-needs-confirm')
        }
        if (typeof args.id !== 'string' || args.id.trim() === '') {
          throw new ArchiveError('overwrite 需要提供要替换的条目 id。', 'overwrite-needs-id')
        }
        const entry = await archive.writeEntry({
          id: args.id,
          folder,
          date,
          title: args.title,
          body,
          sections: args.sections,
          mode,
        })
        return { id: entry.id, folder: entry.folder, date: entry.date, title: entry.title, words: entry.words, mode }
      }
      if (mode === 'create') {
        const entry = await archive.writeEntry({ folder, date, title: args.title, body, sections: args.sections, mode })
        return { id: entry.id, folder: entry.folder, date: entry.date, title: entry.title, words: entry.words, mode }
      }
      const existing = await archive.findEntry({ folder, date, title: args.title })
      const addition = body.replace(/^\n+/, '')
      const separator = existing === null || existing.body.trim() === '' ? '' : '\n\n'
      const sections = args.sections ?? existing?.sections
      const merged = existing === null ? addition : `${existing.body.replace(/\s+$/, '')}${separator}${addition}`
      const entry = await archive.writeEntry({
        id: existing?.id,
        folder,
        date,
        title: args.title ?? existing?.title ?? '',
        body: merged,
        sections,
        mode,
      })
      return { id: entry.id, folder: entry.folder, date: entry.date, title: entry.title, words: entry.words, mode }
    },
  }

  return [foldersTool, listTool, readTool, searchTool, writeTool]
}

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

/**
 * Resolve Schemastery.
 *
 * A bundle installed from a local directory is *linked*, so Node resolves bare
 * specifiers from the authoring directory rather than from the profile. The
 * host process may also lack DSH_PROFILE_DIR. Therefore: try the bare import,
 * then probe the known locations of the profile's own copy (the Harness always
 * ships schemastery there) before giving up and running without a Config.
 */
async function loadSchemastery() {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    return loaded?.default ?? loaded
  } catch {
    /* expected for a linked directory install */
  }
  const roots = []
  const pushRoot = value => {
    if (typeof value === 'string' && value.trim() !== '' && !roots.includes(value)) roots.push(value)
  }
  pushRoot(process.env.DSH_PROFILE_DIR)
  pushRoot(process.env.DSH_HOME)
  const home = os.homedir()
  pushRoot(path.join(home, '.dsh'))
  const profilesRoot = path.join(home, '.dsh', 'profiles')
  try {
    for (const name of await fs.readdir(profilesRoot)) pushRoot(path.join(profilesRoot, name))
  } catch {
    /* no profiles directory */
  }
  for (const root of roots) {
    for (const candidate of [
      path.join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
      path.join(root, '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
    ]) {
      try {
        await fs.access(candidate)
        const loaded = await import(pathToFileURL(candidate).href)
        return loaded?.default ?? loaded
      } catch {
        /* try the next candidate */
      }
    }
  }
  return null
}

const schema = await loadSchemastery()

export const Config = schema === null
  ? undefined
  : schema.object({
    // 日精进存档根目录：每个文件夹是它的一个子目录
    rootDir: schema.string().default(DEFAULT_ROOT),
    // 写入前备份保留天数
    backupDays: schema.natural().default(10),
    // 回收站保留天数
    trashDays: schema.natural().default(7),
  })

/** Optional: the tool registry is required, the web server only exists in Web profiles. */
export const inject = ['tools']

export const name = 'daily-review'

/** Append one activation trace so a silent host-half failure is diagnosable. */
async function writeBootTrace(lines) {
  try {
    const target = path.join(os.homedir(), '.dsh', 'daily-review-boot.log')
    await fs.appendFile(target, `${lines.join('\n')}\n`, 'utf8')
  } catch {
    /* diagnostics must never break activation */
  }
}

export function apply(ctx, config) {
  const trace = [`--- ${new Date().toISOString()} apply ---`]
  const mark = message => {
    trace.push(message)
  }
  try {
    const rootDir = typeof config?.rootDir === 'string' && config.rootDir.trim() !== '' ? config.rootDir.trim() : DEFAULT_ROOT
    mark(`rootDir=${rootDir}`)
    const archive = new Archive(rootDir, {
      backupDays: config?.backupDays,
      trashDays: config?.trashDays,
    })
    archive.setAiService(createAiService(ctx))

    ctx.effect(() => {
      void archive.ensure().catch(error => {
        mark(`ensure failed: ${error instanceof Error ? error.message : String(error)}`)
        try {
          ctx.logger?.warn?.(`[dsh-daily-review] 初始化存档目录失败：${error instanceof Error ? error.message : String(error)}`)
        } catch {
          /* logging must never fail activation */
        }
      })
      return () => {
        archive.cache.clear()
      }
    }, 'daily-review: archive bootstrap')
    mark('archive effect registered')

    // Loopback JSON routes for the Web GUI half. Resolve the web server through
    // every seam Cordis offers (dynamic inject, then the direct service), and
    // record which one worked so a missing route is never a silent mystery.
    const holder = { server: null }
    const locate = scope => {
      if (scope === undefined || scope === null) return null
      try {
        const direct = scope.webServer
        if (direct !== undefined && direct !== null && typeof direct.register === 'function') return direct
      } catch {
        /* accessing an undeclared service can throw */
      }
      try {
        const viaGet = typeof scope.get === 'function' ? scope.get('webServer') : undefined
        if (viaGet !== undefined && viaGet !== null && typeof viaGet.register === 'function') return viaGet
      } catch {
        /* ignore */
      }
      return null
    }
    const registerWith = (scope, label) => {
      if (holder.server !== null) return true
      const server = locate(scope)
      if (server === null) {
        mark(`${label}: webServer unavailable`)
        return false
      }
      try {
        scope.effect(
          () => server.register({ kind: 'prefix', path: API_BASE, handler: createApiHandler(archive) }),
          'daily-review: api routes',
        )
        holder.server = server
        mark(`${label}: route registered`)
        return true
      } catch (error) {
        mark(`${label}: register failed: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    }

    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['webServer'], injected => {
          registerWith(injected, 'inject(webServer)')
        })
      } catch (error) {
        mark(`inject threw: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      mark('ctx.inject is not a function')
    }
    if (holder.server === null) registerWith(ctx, 'direct ctx')

    // Agent tools (read-only ones plus one guarded write tool).
    let toolCount = 0
    for (const definition of buildTools(archive)) {
      ctx.effect(() => ctx.tools.register(definition), `daily-review: tool ${definition.name}`)
      toolCount += 1
    }
    mark(`tools registered: ${toolCount}`)
  } catch (error) {
    mark(`APPLY FAILED: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  } finally {
    void writeBootTrace(trace)
  }
}
