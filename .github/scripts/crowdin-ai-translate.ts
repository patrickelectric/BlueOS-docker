import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
} from 'fs'

// Identifier of the project in the Crowdin badge of README.md
const project_identifier = 'blueos'
const api_url = process.env.CROWDIN_API_URL ?? 'https://api.crowdin.com/api/v2'
const english_po = 'core/frontend/src/i18n/en.po'
const page_size = 500
const max_strings_per_language = 50
const max_siblings = 20

export interface PoEntry {
  msgctxt: string
  msgid: string
  refs: string[]
}

interface CrowdinString {
  id: number
  text: unknown
  context: string
  identifier: string
  isHidden: boolean
  isDuplicate: boolean
}

interface Language {
  id: string
  name: string
  locale: string
}

interface Sibling {
  msgid: string
  translation: string | null
}

interface WorkItem {
  id: number
  msgctxt: string
  msgid: string
  files: string[]
  siblings: Sibling[]
  targets: { branch: string, string_id: number }[]
}

export interface Work {
  language: string
  name: string
  po_file: string
  missing: number
  items: WorkItem[]
}

export interface Answer {
  id: number
  status: string
  text?: unknown
  same?: boolean
  reason?: string
  sites?: string[]
}

interface Row {
  language: string
  msgid: string
}

export interface Report {
  submitted: (Row & { branch: string, text: string })[]
  needs_context: (Row & { msgctxt: string, reason: string, sites: string[] })[]
  rejected: (Row & { reason: string })[]
  skipped: (Row & { reason: string })[]
}

function unquote(line: string): string {
  return JSON.parse(line.slice(line.indexOf('"')))
}

export function parsePo(content: string): PoEntry[] {
  const entries: PoEntry[] = []
  for (const block of content.split(/\n\s*\n/)) {
    const entry: PoEntry = { msgctxt: '', msgid: '', refs: [] }
    let field: 'msgctxt' | 'msgid' | undefined
    for (const line of block.split('\n')) {
      if (line.startsWith('#:')) {
        entry.refs.push(...line.slice(2).trim().split(/\s+/))
      } else if (line.startsWith('msgctxt ') || line.startsWith('msgid ')) {
        field = line.startsWith('msgctxt ') ? 'msgctxt' : 'msgid'
        entry[field] = unquote(line)
      } else if (line.startsWith('"') && field) {
        entry[field] += unquote(line)
      } else {
        field = undefined
      }
    }
    if (entry.msgid) {
      entries.push(entry)
    }
  }
  return entries
}

// Search both fields since the Crowdin API does not document where a gettext msgctxt ends up
export function matchEntry(string: CrowdinString, entries: PoEntry[]): PoEntry | undefined {
  const candidates = entries.filter((entry) => entry.msgid === string.text)
  if (candidates.length <= 1) {
    return candidates[0]
  }
  const crowdin_context = `${string.context}\n${string.identifier}`
  const with_context = candidates.filter((entry) => entry.msgctxt && crowdin_context.includes(entry.msgctxt))
  if (with_context.length > 1) {
    return undefined
  }
  return with_context[0] ?? candidates.find((entry) => !entry.msgctxt)
}

const placeholder_pattern = /\$\{[^}]*\}/g
const tag_pattern = /<[^>]*>/g
const cjk_language = /^(ja|ko|zh)/
const cjk_character = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/

function sortedMatches(text: string, pattern: RegExp): string {
  return (text.match(pattern) ?? []).sort().join(' ')
}

export function checkTranslation(msgid: string, answer: Answer, language: string): string | undefined {
  const { text } = answer
  if (answer.status !== 'translated') {
    return `unknown status ${answer.status}`
  }
  if (typeof text !== 'string' || !text.trim()) {
    return 'empty translation'
  }
  if (sortedMatches(text, placeholder_pattern) !== sortedMatches(msgid, placeholder_pattern)) {
    return 'placeholders differ'
  }
  if (sortedMatches(text, tag_pattern) !== sortedMatches(msgid, tag_pattern)) {
    return 'HTML tags differ'
  }
  if (text === msgid && !answer.same) {
    return 'same as the English text'
  }
  if (cjk_language.test(language) && text !== msgid && !cjk_character.test(text)) {
    return 'not written in the target language'
  }
  return undefined
}

async function crowdin<T>(path: string, init: RequestInit = {}): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetch(`${api_url}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${process.env.CROWDIN_PERSONAL_TOKEN}`,
        'Content-Type': 'application/json',
      },
    })
    if (response.ok) {
      return response.json() as Promise<T>
    }
    const retry = response.status === 429 || response.status >= 500
    if (!retry || attempt === 3) {
      throw new Error(`Crowdin ${init.method ?? 'GET'} ${path} failed: ${response.status} ${await response.text()}`)
    }
    await Bun.sleep(attempt * 10_000)
  }
}

async function list<T>(path: string): Promise<T[]> {
  const items: T[] = []
  const separator = path.includes('?') ? '&' : '?'
  for (let offset = 0; ; offset += page_size) {
    const page = await crowdin<{ data: { data: T }[] }>(`${path}${separator}limit=${page_size}&offset=${offset}`)
    items.push(...page.data.map((item) => item.data))
    if (page.data.length < page_size) {
      return items
    }
  }
}

async function findProject(): Promise<{ id: number, targetLanguages: Language[] }> {
  if (!process.env.CROWDIN_PERSONAL_TOKEN) {
    throw new Error('CROWDIN_PERSONAL_TOKEN is not set')
  }
  const projects = await list<{ id: number, identifier: string }>('/projects')
  const project = projects.find((item) => item.identifier === project_identifier)
  if (!project) {
    throw new Error(`CROWDIN_PERSONAL_TOKEN has no access to the ${project_identifier} Crowdin project`)
  }
  return (await crowdin<{ data: { id: number, targetLanguages: Language[] } }>(`/projects/${project.id}`)).data
}

// Drops the branch directory since a component should sort the same on both branches
function component(item: WorkItem): string {
  return (item.files[0] ?? '').split('core/frontend/').pop() ?? ''
}

async function collect(): Promise<void> {
  const project = await findProject()
  const branches = await list<{ id: number, name: string }>(`/projects/${project.id}/branches`)
  const files = await list<{ id: number, branchId: number | null, path: string }>(`/projects/${project.id}/files`)
  const items = new Map(project.targetLanguages.map((language) => [language.id, new Map<string, WorkItem>()]))
  const translated_keys = new Map(project.targetLanguages.map((language) => [language.id, new Set<string>()]))
  const unmatched: string[] = []

  for (const file of files.filter((item) => item.path.endsWith(english_po))) {
    const branch = branches.find((item) => item.id === file.branchId)?.name ?? 'master'
    // Falls back to the root because the workflow checks out master there and other branches in their own directory
    const root = existsSync(`${branch}/${english_po}`) ? `${branch}/` : ''
    const entries = parsePo(readFileSync(`${root}${english_po}`, 'utf8'))
    const strings = (await list<CrowdinString>(`/projects/${project.id}/strings?fileId=${file.id}`))
      .filter((string) => typeof string.text === 'string' && !string.isHidden && !string.isDuplicate)
    const matched: { string: CrowdinString, entry: PoEntry }[] = []
    for (const string of strings) {
      const entry = matchEntry(string, entries)
      if (entry) {
        matched.push({ string, entry })
      } else {
        unmatched.push(`${branch}: ${string.text}`)
      }
    }

    for (const language of project.targetLanguages) {
      const translations = await list<{ stringId: number, text: string }>(
        `/projects/${project.id}/languages/${language.id}/translations?fileId=${file.id}`,
      )
      const translated = new Map(translations.map((translation) => [translation.stringId, translation.text]))
      const strings_by_ref = new Map<string, Sibling[]>()
      for (const { string, entry } of matched) {
        for (const ref of entry.refs) {
          const siblings = strings_by_ref.get(ref) ?? []
          siblings.push({ msgid: entry.msgid, translation: translated.get(string.id) ?? null })
          strings_by_ref.set(ref, siblings)
        }
      }

      const language_items = items.get(language.id)!
      for (const { string, entry } of matched) {
        const key = `${entry.msgctxt}\u0004${entry.msgid}`
        if (translated.has(string.id)) {
          translated_keys.get(language.id)!.add(key)
          continue
        }
        const item = language_items.get(key) ?? {
          id: 0,
          msgctxt: entry.msgctxt,
          msgid: entry.msgid,
          files: [],
          siblings: entry.refs.flatMap((ref) => strings_by_ref.get(ref) ?? [])
            .filter((sibling, index, siblings) => sibling.msgid !== entry.msgid
              && siblings.findIndex((other) => other.msgid === sibling.msgid) === index)
            .slice(0, max_siblings),
          targets: [],
        }
        item.files = [...new Set([...item.files, ...entry.refs.map((ref) => `${root}core/frontend/${ref}`)])]
        item.targets.push({ branch, string_id: string.id })
        language_items.set(key, item)
      }
    }
  }

  mkdirSync('work', { recursive: true })
  const languages: string[] = []
  for (const language of project.targetLanguages) {
    // Left out since Crowdin reuses a text translated on one branch for the others
    const missing = [...items.get(language.id)!]
      .filter(([key]) => !translated_keys.get(language.id)!.has(key))
      .map(([, item]) => item)
      .sort((first, second) => component(first).localeCompare(component(second)))
    if (missing.length === 0) {
      continue
    }
    const work: Work = {
      language: language.id,
      name: language.name,
      po_file: `core/frontend/src/i18n/${language.locale.replace('-', '_')}.po`,
      missing: missing.length,
      items: missing.slice(0, max_strings_per_language).map((item, index) => ({ ...item, id: index + 1 })),
    }
    writeFileSync(`work/${language.id}.json`, JSON.stringify(work, null, 2))
    languages.push(language.id)
  }
  writeFileSync('work/collect.json', JSON.stringify({ languages, unmatched }, null, 2))
  appendFileSync(process.env.GITHUB_OUTPUT ?? '/dev/null', `languages=${JSON.stringify(languages)}\n`)
  console.log(`Untranslated strings for: ${languages.join(', ') || 'none'}`)
}

function readAnswers(path: string): Answer[] {
  if (!existsSync(path)) {
    return []
  }
  try {
    const { items } = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(items) ? items : []
  } catch (error) {
    console.warn(`Ignoring ${path}: ${error}`)
    return []
  }
}

function cell(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function count(rows: Row[], language: string): number {
  return rows.filter((row) => row.language === language).length
}

export function renderReport(works: Work[], report: Report, unmatched: string[], dry_run: boolean): string {
  const lines = [`## Crowdin AI translation${dry_run ? ' (dry run, nothing was sent to Crowdin)' : ''}`, '']
  if (works.length === 0) {
    lines.push('Every string has a translation.')
  } else {
    lines.push('| Language | Missing | Sent to Claude | Submitted | Needs context | Rejected | Skipped |')
    lines.push('|---|---|---|---|---|---|---|')
    lines.push(...works.map((work) => `| ${work.language} | ${work.missing} | ${work.items.length} `
      + `| ${count(report.submitted, work.language)} | ${count(report.needs_context, work.language)} `
      + `| ${count(report.rejected, work.language)} | ${count(report.skipped, work.language)} |`))
  }

  if (report.needs_context.length > 0) {
    lines.push('', '### Needs context', '')
    lines.push('Claude did not translate these strings, their call sites need different translations.')
    lines.push('Give each call site its own msgctxt with `c(\'context\').t`.', '')
    const groups = new Map<string, Report['needs_context']>()
    for (const row of report.needs_context) {
      const key = `${row.msgctxt}\u0004${row.msgid}`
      const rows = groups.get(key) ?? []
      rows.push(row)
      groups.set(key, rows)
    }
    for (const rows of groups.values()) {
      const [first] = rows
      const context = first.msgctxt ? ` (msgctxt \`${first.msgctxt}\`)` : ''
      const languages = rows.map((row) => row.language).join(', ')
      lines.push(`- \`${cell(first.msgid)}\`${context}, ${languages}: ${cell(first.reason)}`)
      lines.push(...[...new Set(rows.flatMap((row) => row.sites))].map((site) => `  - ${cell(site)}`))
    }
  }

  for (const [title, rows] of [['Rejected', report.rejected], ['Skipped', report.skipped]] as const) {
    if (rows.length > 0) {
      lines.push('', `### ${title}`, '', '| Language | Text | Reason |', '|---|---|---|')
      lines.push(...rows.map((row) => `| ${row.language} | ${cell(row.msgid)} | ${row.reason} |`))
    }
  }

  if (unmatched.length > 0) {
    lines.push('', '### Not found in en.po', '')
    lines.push(...unmatched.map((text) => `- ${cell(text)}`))
  }

  if (report.submitted.length > 0) {
    const title = `${dry_run ? 'Would submit' : 'Submitted'} (${report.submitted.length})`
    lines.push('', `<details><summary>${title}</summary>`, '')
    lines.push('| Language | Branch | Text | Translation |', '|---|---|---|---|')
    lines.push(...report.submitted.map((row) => `| ${row.language} | ${row.branch} `
      + `| ${cell(row.msgid)} | ${cell(row.text)} |`))
    lines.push('', '</details>')
  }
  return `${lines.join('\n')}\n`
}

async function submit(): Promise<void> {
  const dry_run = process.env.DRY_RUN === 'true'
  const project = await findProject()
  const { unmatched } = JSON.parse(readFileSync('work/collect.json', 'utf8'))
  const works: Work[] = readdirSync('work')
    .filter((name) => name !== 'collect.json')
    .map((name) => JSON.parse(readFileSync(`work/${name}`, 'utf8')))
  const report: Report = {
    submitted: [], needs_context: [], rejected: [], skipped: [],
  }

  for (const work of works) {
    const answers = readAnswers(`answers/${work.language}.json`)
    for (const item of work.items) {
      const row = { language: work.language, msgid: item.msgid }
      const answer = answers.find((candidate) => candidate.id === item.id)
      if (!answer) {
        report.skipped.push({ ...row, reason: 'no answer from Claude' })
        continue
      }
      if (answer.status === 'needs_context') {
        const sites = Array.isArray(answer.sites) ? answer.sites.map(String) : []
        report.needs_context.push({
          ...row, msgctxt: item.msgctxt, reason: String(answer.reason ?? ''), sites,
        })
        continue
      }
      const problem = checkTranslation(item.msgid, answer, work.language)
      if (problem) {
        report.rejected.push({ ...row, reason: problem })
        continue
      }
      const text = answer.text as string
      for (const target of item.targets) {
        // Someone may have translated it since collect ran, never add a second translation
        const existing = await crowdin<{ data: unknown[] }>(
          `/projects/${project.id}/translations?stringId=${target.string_id}&languageId=${work.language}&limit=1`,
        )
        if (existing.data.length > 0) {
          report.skipped.push({ ...row, reason: `already translated on ${target.branch}` })
          continue
        }
        if (!dry_run) {
          await crowdin(`/projects/${project.id}/translations`, {
            method: 'POST',
            body: JSON.stringify({ stringId: target.string_id, languageId: work.language, text }),
          })
        }
        report.submitted.push({ ...row, branch: target.branch, text })
      }
    }
  }

  const summary = renderReport(works, report, unmatched, dry_run)
  mkdirSync('report', { recursive: true })
  writeFileSync('report/report.json', JSON.stringify(report, null, 2))
  writeFileSync('report/summary.md', summary)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY ?? '/dev/null', summary)
  console.log(summary)
}

if (import.meta.main) {
  const commands: Record<string, () => Promise<void>> = { collect, submit }
  const command = commands[process.argv[2]]
  if (!command) {
    console.error('Usage: bun crowdin-ai-translate.ts collect|submit')
    process.exit(1)
  }
  await command().catch((error) => {
    console.error(`::error::${error.message}`)
    process.exit(1)
  })
}
