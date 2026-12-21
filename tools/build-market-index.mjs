// 生成 DSH 插件市场索引（format 1），让从本仓库 Git 提交安装的日精进可以在
// 「插件 → 发现」里收到内置更新。发版顺序：先提交代码，再运行本脚本，最后提交 index.json。
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = packageJson.version
const indexPath = join(root, 'index.json')

const headPackage = JSON.parse(git('show', 'HEAD:package.json'))
if (headPackage.version !== version) {
  throw new Error(`package.json 是 ${version}，但 HEAD 里还是 ${headPackage.version}：先提交代码，再生成索引。`)
}
const dirty = git('status', '--porcelain', '--untracked-files=normal').split(/\r?\n/)
  .filter(line => line !== '' && line.slice(3) !== 'index.json')
if (dirty.length > 0) {
  throw new Error(`还有没提交的改动，先提交再生成索引：\n${dirty.join('\n')}`)
}

let previous
try {
  previous = JSON.parse(readFileSync(indexPath, 'utf8'))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
const previousPlugin = previous?.plugins?.find(plugin => plugin.name === packageJson.name)
const versions = [...(previousPlugin?.versions ?? [])]
if (!versions.some(entry => entry.version === version)) {
  const highest = versions.map(entry => entry.version).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)
  if (highest !== undefined && highest.localeCompare(version, 'en', { numeric: true }) > 0) {
    throw new Error(`package.json 的 ${version} 比索引里已有的 ${highest} 旧；发新版本请先升版本号。`)
  }
  versions.unshift({
    version,
    publishTimestamp: Math.floor(Date.now() / 1000),
    source: {
      type: 'git',
      url: 'https://github.com/Frank-lxy717/dsh-daily-review',
      commit: git('rev-parse', 'HEAD'),
    },
    engines: { dsh: packageJson.engines.dsh },
  })
}

const icon = `data:image/svg+xml;base64,${readFileSync(join(root, 'icon.svg')).toString('base64')}`
const index = {
  format: 1,
  title: { en: 'Daily Review (日精进) plugins', zh: '日精进插件源' },
  description: {
    en: 'Release feed for dsh-daily-review. Versions are pinned to commits in its GitHub repository.',
    zh: '日精进（dsh-daily-review）的发布源，每个版本固定到 GitHub 仓库里的一个提交。',
  },
  plugins: [{
    name: packageJson.name,
    title: { en: 'Daily Review', zh: '日精进' },
    description: {
      en: packageJson.description,
      zh: '给 DeepSeek Harness 的本地日精进存档：文件夹、模板、日期翻阅、搜索、摘要、话题回顾与 Agent 工具，原文是可移植的 Markdown；支持内置更新。',
    },
    author: 'Frank-lxy717',
    homepage: `${packageJson.repository.url.replace(/^git\+/, '').replace(/\.git$/, '')}#readme`,
    repository: { url: packageJson.repository.url.replace(/^git\+/, '').replace(/\.git$/, '') },
    icon,
    metadata: { keywords: packageJson.keywords },
    versions,
  }],
}
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
console.log(`index.json: ${packageJson.name}@${version} -> ${versions[0].source.commit}`)
