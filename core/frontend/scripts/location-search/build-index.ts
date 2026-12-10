// Builds the frontend location search index from what the repo already has:
// router routes, menu titles, ttag strings in .vue files and the en/pt_BR catalogs.
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import {
  basename, dirname, join, resolve,
} from 'path'
import { compileTemplate, parseComponent } from 'vue/compiler-sfc'

import type { Entry } from '../../src/libs/location-search/types'

const src = join(import.meta.dir, '../../src')
const string_regex = /(?:\bc\(\s*'([^']*)'\s*\)\s*\.\s*)?(?<![\w.])t`((?:[^`\\]|\\.)*)`/g
// A string used as an object property value, like { title: t`Compass` } or { generalDescription: t`...` }
const script_keys = /\b\w+\s*:\s*$/
const max_locations_per_component = 3

interface Node {
  type: number
  tag?: string
  text?: string
  attrsMap?: Record<string, string>
  children?: Node[]
  ifConditions?: { block: Node }[]
}

interface Tab { title: string, ctx: string, value?: string }
interface Message { msgid: string, ctx: string }
// parts keeps the separate strings of "{{ t`Add` }} <br> {{ t`static IP` }}" to translate each one
interface Found extends Message { tabs: Tab[], anchor?: string, parts?: Message[] }
interface Child { file: string, tabs: Tab[] }
interface Location { root: string, route: string, page: Tab, tabs: Tab[] }
interface Parsed { found: Found[], children: Child[] }

// ttag stores `${ expr }` as `${ 0 }`, `${ 1 }`... in the catalogs
function toMsgid(raw: string): string {
  let index = -1
  return raw.replace(/\$\{[^}]*\}/g, () => {
    index += 1
    return `\${ ${index} }`
  })
}

function unquote(lines: string[]): string {
  return lines.map((line) => JSON.parse(line)).join('')
}

function readPo(path: string): Map<string, string> {
  const messages = new Map<string, string>()
  for (const block of readFileSync(path, 'utf8').split(/\n\n+/)) {
    const fields: Record<string, string[]> = {}
    let current = ''
    for (const line of block.split('\n')) {
      const match = line.match(/^(msgctxt|msgid|msgstr(?:\[0\])?) (".*")$/)
      if (match) {
        current = match[1].replace('[0]', '')
        fields[current] = [match[2]]
      } else if (line.startsWith('"') && current) {
        fields[current].push(line)
      }
    }
    if (fields.msgid && fields.msgstr) {
      const ctx = fields.msgctxt ? unquote(fields.msgctxt) : ''
      messages.set(`${ctx}\u0004${unquote(fields.msgid)}`, unquote(fields.msgstr))
    }
  }
  return messages
}

function findStrings(text: string): (Message & { index: number })[] {
  return [...text.matchAll(string_regex)].map((match) => ({
    msgid: toMsgid(match[2]), ctx: match[1] ?? '', index: match.index ?? 0,
  })).filter((string) => !/\$\{(?! \d+ \})/.test(string.msgid)) // nested templates are not worth parsing
}

function normalizeName(name: string): string {
  return name.replace(/[-_]/g, '').toLowerCase()
}

function resolveImports(script: string, file: string): Map<string, string> {
  const imports = new Map<string, string>()
  for (const match of script.matchAll(/import\s+(\w+)\s+from\s+'([^']+\.vue)'/g)) {
    const path = match[2].startsWith('@/') ? join(src, match[2].slice(2)) : resolve(dirname(file), match[2])
    imports.set(match[1], path)
    imports.set(normalizeName(match[1]), path)
  }
  // Wizard: defineAsyncComponent(() => import('@/components/wizard/Wizard.vue'))
  for (const match of script.matchAll(/(\w+):\s*defineAsyncComponent\(\(\) => import\('([^']+\.vue)'\)\)/g)) {
    const path = match[2].startsWith('@/') ? join(src, match[2].slice(2)) : resolve(dirname(file), match[2])
    imports.set(match[1], path)
    imports.set(normalizeName(match[1]), path)
  }
  // components: { 'some-tag': SomeComponent }
  const components = script.match(/components:\s*\{([^}]*)\}/)?.[1] ?? ''
  for (const match of components.matchAll(/['"]?([\w-]+)['"]?\s*:\s*(\w+)/g)) {
    const path = imports.get(match[2])
    if (path) imports.set(normalizeName(match[1]), path)
  }
  return imports
}

// Objects like { title: t`Compass`, value: 'compass', component: CompassSetup } describe tabs
function findTabObjects(script: string): (Tab & { component?: string })[] {
  return [...script.matchAll(/\{[^{}]*?\btitle:\s*(?:c\('([^']*)'\)\.)?t`([^`]*)`[^{}]*\}/g)].map((match) => ({
    title: toMsgid(match[2]),
    ctx: match[1] ?? '',
    value: match[0].match(/\bvalue:\s*'([^']*)'/)?.[1],
    component: match[0].match(/\bcomponent:\s*(\w+)/)?.[1],
  }))
}

function findStaticTabs(node: Node): Tab[] {
  const tabs: Tab[] = []
  if (node.tag === 'v-tab' && !node.attrsMap?.['v-for']) {
    const [string] = (node.children ?? []).flatMap((child) => findStrings(child.text ?? ''))
    if (string) tabs.push({ title: string.msgid, ctx: string.ctx })
  }
  return [...tabs, ...(node.children ?? []).flatMap(findStaticTabs)]
}

function findAnchor(attrs: Record<string, string>): string | undefined {
  if (attrs['data-testid']) return `[data-testid="${attrs['data-testid']}"]`
  if (attrs.id && !attrs.id.includes('{')) return `#${attrs.id}`
  return undefined
}

export function parseVue(file: string): Parsed {
  const descriptor = parseComponent(readFileSync(file, 'utf8'), { filename: file })
  const script = descriptor.script?.content ?? ''
  const imports = resolveImports(script, file)
  const tab_objects = findTabObjects(script)
  const found: Found[] = []
  const children: Child[] = []

  for (const string of findStrings(script)) {
    if (script_keys.test(script.slice(Math.max(0, string.index - 40), string.index))) {
      found.push({ ...string, tabs: [] })
    }
  }
  if (!descriptor.template?.content) return { found, children }

  const { ast } = compileTemplate({ source: descriptor.template.content, filename: file, id: file })
  const static_tabs = findStaticTabs(ast as Node)

  function walk(node: Node, tabs: Tab[], anchor?: string): void {
    const attrs = node.attrsMap ?? {}
    let node_tabs = tabs
    // v-if="page.value === 'network'" picks the tab object with that value
    const condition = attrs['v-if'] ?? attrs['v-else-if'] ?? ''
    const tab_value = condition.match(/===\s*'([^']*)'/)?.[1]
    const tab = tab_objects.find((object) => object.value !== undefined && object.value === tab_value)
    if (tab) node_tabs = [...tabs, tab]
    if (node.tag === 'v-tab-item' && !attrs['v-for'] && static_tabs.length > 0) {
      node_tabs = [...tabs, static_tabs.shift() as Tab]
    }
    const node_anchor = findAnchor(attrs) ?? anchor

    if (node.tag === 'component' && attrs[':is']?.endsWith('.component')) {
      for (const object of tab_objects) {
        const path = object.component && imports.get(object.component)
        if (path) children.push({ file: path, tabs: [...node_tabs, object] })
      }
    }
    // <component :is="component"> over a list of tag names: bottomComponents: ['ping-info', ...]
    if (node.tag === 'component' && attrs[':is'] && !attrs[':is'].endsWith('.component')) {
      for (const name of script.matchAll(/'([a-z]+(?:-[a-z]+)+)'/g)) {
        const path = imports.get(normalizeName(name[1]))
        if (path) children.push({ file: path, tabs: node_tabs })
      }
    }
    const child_file = node.tag && imports.get(normalizeName(node.tag))
    if (child_file) children.push({ file: child_file, tabs: node_tabs })

    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith(':') || name.startsWith('v-bind:') || ['v-tooltip', 'v-html', 'v-text'].includes(name)) {
        found.push(...findStrings(value).map((string) => ({ ...string, tabs: node_tabs, anchor: node_anchor })))
      }
    }
    // Strings that are direct text of one element become a single entry
    const parts = (node.children ?? []).filter((child) => child.type === 2)
      .flatMap((child) => findStrings(child.text ?? ''))
    if (parts.length > 0) {
      found.push({
        msgid: parts.map((part) => part.msgid).join(' '),
        ctx: parts[0].ctx,
        tabs: node_tabs,
        anchor: node_anchor,
        parts,
      })
    }
    for (const child of node.children ?? []) if (child.type === 1) walk(child, node_tabs, node_anchor)
    for (const condition_block of (node.ifConditions ?? []).slice(1)) walk(condition_block.block, tabs, anchor)
  }
  walk(ast as Node, [])
  return { found, children }
}

function routeRoots(): { file: string, location: Location }[] {
  const router = readFileSync(join(src, 'router/index.ts'), 'utf8')
  const menus = readFileSync(join(src, 'menus.ts'), 'utf8')
  const imports = resolveImports(router, join(src, 'router/index.ts'))
  const roots: { file: string, location: Location }[] = []
  for (const match of router.matchAll(/path:\s*'([^']+)',\s*name:\s*'([^']+)',\s*component:\s*([^\n]+)/g)) {
    const [, path, name, component] = match
    // Skip routes that need a value we can not guess (extension ports, names, 404)
    if (path === '*' || /:\w+(?![?*\w])/.test(path)) continue
    const lazy = component.match(/import\('([^']+)'\)/)?.[1]
    const file = lazy ? resolve(join(src, 'router'), lazy) : imports.get(component.replace(/,$/, '').trim())
    if (!file) continue
    const base = path.replace(/\/:.*$/, '')
    const menu = menus.match(new RegExp(`title:\\s*t\`([^\`]+)\`,[^}]*route:\\s*'${base}'`))
    roots.push({
      file,
      location: {
        root: file, route: path, page: { title: menu?.[1] ?? name, ctx: '' }, tabs: [],
      },
    })
  }
  return roots
}

// Every component used by App.vue (tray menus, power menu...) is a place of its own
function appRoots(): { file: string, location: Location }[] {
  const app = join(src, 'App.vue')
  const source = readFileSync(app, 'utf8')
  const imports = resolveImports(parseComponent(source).script?.content ?? '', app)
  const tags = [...source.matchAll(/<([\w-]+)[\s>]/g)].map((match) => match[1])
  return [...new Set(tags)].flatMap((tag) => {
    const file = imports.get(normalizeName(tag))
    const parsed = file && parseVue(file)
    if (!parsed || parsed.found.length + parsed.children.length === 0) return []
    const title = basename(file, '.vue').replace(/([a-z])([A-Z])/g, '$1 $2')
    return [{
      file,
      location: {
        root: file, route: `app:${tag}`, page: { title, ctx: '' }, tabs: [],
      },
    }]
  })
}

// Tabs fill the optional route parameters (/vehicle/setup/:tab?/:subtab?), the others need a click
function fillRoute(location: Location): { path: string, click_tabs: Tab[] } {
  let path = location.route
  const click_tabs: Tab[] = []
  for (const tab of location.tabs) {
    const param = path.match(/:\w+\?/)
    if (param && tab.value) path = path.replace(param[0], tab.value)
    else click_tabs.push(tab)
  }
  return { path: path.replace(/\/:\w+[?*]/g, ''), click_tabs }
}

function locationKey(location: Location): string {
  return location.route + location.tabs.map((tab) => tab.title).join('>')
}

export function buildIndex(): Entry[] {
  const en = readPo(join(src, 'i18n/en.po'))
  const pt = readPo(join(src, 'i18n/pt_BR.po'))
  function translate(message: Message, catalog: Map<string, string>): string {
    return (catalog.get(`${message.ctx}\u0004${message.msgid}`) || message.msgid).replace(/\$\{ \d+ \}/g, '…')
  }
  function titles(tabs: Tab[], catalog: Map<string, string>): string {
    return tabs.map((tab) => translate({ msgid: tab.title, ctx: tab.ctx }, catalog)).join(' › ')
  }

  const parsed = new Map<string, Parsed>()
  function parse(file: string): Parsed {
    if (!parsed.has(file)) parsed.set(file, parseVue(file))
    return parsed.get(file) as Parsed
  }

  // Walk the component tree from each route and App.vue component, remembering the tabs on the way
  const locations = new Map<string, Location[]>()
  const queue = [...routeRoots(), ...appRoots()]
  while (queue.length > 0) {
    const { file, location } = queue.shift() as { file: string, location: Location }
    const known = locations.get(file) ?? []
    if (known.some((item) => locationKey(item) === locationKey(location))) continue
    if (known.length > max_locations_per_component) continue
    locations.set(file, [...known, location])
    for (const child of parse(file).children) {
      queue.push({ file: child.file, location: { ...location, tabs: [...location.tabs, ...child.tabs] } })
    }
  }

  const entries: Entry[] = []
  for (const [file, file_locations] of locations) {
    // Shared widgets reachable from everywhere do not point to a place
    if (file_locations.length > max_locations_per_component) continue
    for (const location of file_locations) {
      const page_entry = { msgid: location.page.title, ctx: '', tabs: [] }
      const { found } = parse(file)
      for (const string of file === location.root ? [page_entry, ...found] : found) {
        const parts = string.parts ?? [string]
        const tabs = [...location.tabs, ...string.tabs]
        const { path, click_tabs } = fillRoute({ ...location, tabs })
        entries.push({
          en: parts.map((part) => translate(part, en)).join(' '),
          pt: parts.map((part) => translate(part, pt)).join(' '),
          place_en: titles([location.page, ...tabs], en),
          place_pt: titles([location.page, ...tabs], pt),
          path,
          click_tabs: click_tabs.map((tab) => [titles([tab], en), titles([tab], pt)]),
          anchor: string.anchor,
          file: file.slice(src.length + 1),
        })
      }
    }
  }
  // Page descriptions from the menu
  const menus = readFileSync(join(src, 'menus.ts'), 'utf8')
  for (const match of menus.matchAll(/title:\s*t`([^`]+)`[^}]*route:\s*'([^']+)'[^}]*text:\s*t`([^`]+)`/g)) {
    const title = translate({ msgid: match[1], ctx: '' }, en)
    const page = entries.find((entry) => entry.path === match[2] && entry.en === title)
    const text = { msgid: match[3], ctx: '' }
    if (page) entries.push({ ...page, en: translate(text, en), pt: translate(text, pt) })
  }

  const seen = new Set<string>()
  return entries.filter((entry) => {
    const key = `${entry.en}|${entry.place_en}`
    if (seen.has(key) || entry.en.replace(/[…\s]/g, '').length < 2) return false
    seen.add(key)
    return true
  })
}

if (import.meta.main) {
  const output = join(import.meta.dir, '../../public/assets/location-search')
  const entries = buildIndex()
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'index.json'), JSON.stringify(entries))
  console.log(`Location search index: ${entries.length} entries`)
}
