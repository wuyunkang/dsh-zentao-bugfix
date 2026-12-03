import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const repository = 'https://github.com/wuyunkang/dsh-zentao-bugfix.git'
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

export function buildIndex(releases) {
  const versions = releases.map(({ tag, version, commit, time }) => {
    if (tag !== `v${version}` || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('标签与插件版本不一致')
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('版本必须固定到完整提交')
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('发布时间不合法')
    return { version, publishTimestamp: time, source: { type: 'git', url: repository, commit } }
  })
  if (!versions.length) throw new Error('没有可发布版本')
  return {
    format: 1,
    title: '禅道工作台插件',
    plugins: [{ name: 'dsh-zentao-bugfix', title: '禅道工作台', description: '禅道 Bug 工作台与日志工时补录',
      homepage: 'https://github.com/wuyunkang/dsh-zentao-bugfix', versions }],
  }
}

function publishIndex() {
  const tags = git('tag', '--list', 'v*').split('\n').filter(Boolean)
  const releases = tags.map(tag => {
    const commit = git('rev-parse', `${tag}^{commit}`)
    const manifest = JSON.parse(git('show', `${commit}:package.json`))
    return { tag, version: manifest.version, commit, time: Number(git('show', '-s', '--format=%ct', commit)) }
  })
  writeFileSync('market-index.json', JSON.stringify(buildIndex(releases), null, 2) + '\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) publishIndex()
