import type { SqlQueryMethods } from 'comark-content/plugins/sql-query'
import type { SQLOperator } from 'comark-content/database/utils/query'
import type { AgentContentSource, AgentListEntry, AgentRequestEvent, AgentSectionSelector } from '../../shared/types'
import { createComarkSource } from './comark'
import type { ComarkLikeContent } from './comark'
import { titleCase } from './pipeline'

/** Set by v4's `v3-file-meta` plugin on files of a v3 `content.config.ts`, absent otherwise. */
interface FileMeta {
  collectionType?: 'page' | 'data'
}

interface ListedFile {
  path: string
  data?: { title?: string, description?: string, seo?: { title?: string } }
  meta: FileMeta & { key: string, type?: string, stem: string }
}

/** One comark-content instance, a v3 collection in v4's compatibility mode. */
interface ContentInstance extends Partial<SqlQueryMethods> {
  name: string
  list: () => Promise<ListedFile[]>
}

interface ContentSelector {
  contentCollection?: string
  contentFilters?: ContentFilter[]
}

interface ContentFilter {
  field: string
  operator: SQLOperator
  value?: string
}

// v3's flat field names address identity columns or frontmatter in the v4 index.
const columns = new Map([
  ['id', 'meta.key'],
  ['stem', 'meta.stem'],
  ['extension', 'meta.extension'],
  ['path', 'path']
])

/** v4's server `content`: one instance, or a hub of one per collection. */
type NuxtContent = ComarkLikeContent & Partial<ContentInstance> & { instances?: ContentInstance[] }

type NavigationItem = Awaited<ReturnType<ComarkLikeContent['navigation']>>[number]

/** The page title, as the v3 adapter reads it, rather than the navigation's. */
const pageTitle = (file: ListedFile) => file.data?.title || file.data?.seo?.title

/** A v3 `data` collection holds Markdown too, which v3 never served as a page. */
const isData = (file: { meta: object }) => (file.meta as FileMeta).collectionType === 'data'

/** comark gives a `.markdown` file no MIME type, only its extension. */
const isMarkdownPage = (file: { meta: object }) => {
  const { type, extension } = file.meta as { type?: string, extension?: string }
  return (type === 'text/markdown' || extension === '.markdown') && !isData(file)
}

/** A frontmatter field by its v3 name, dotted for a nested one. */
const pick = (data: unknown, field: string) => field.split('.').reduce<unknown>((node, key) => node && typeof node === 'object' && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined, data)

const isObject = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A filter on an object field, read as v3 did: it stored the object as JSON
 * text, where the v4 index flattens it into one column per key and leaves no
 * column for the field itself.
 */
function matchesObjectFilter(data: unknown, { field, operator, value }: ContentFilter): boolean {
  const raw = pick(data, field)
  const text = raw === undefined || raw === null ? null : typeof raw === 'object' ? JSON.stringify(raw) : String(raw)
  if (operator === 'IS NULL' || operator === 'IS NOT NULL') {
    return (text === null) === (operator === 'IS NULL')
  }
  if (text === null) {
    return false
  }
  switch (operator) {
    case '=': return text === value
    case '<>': return text !== value
    case 'LIKE':
    case 'NOT LIKE': {
      const pattern = (value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.')
      return new RegExp(`^${pattern}$`, 'is').test(text) === (operator === 'LIKE')
    }
  }
  throw new Error(`\`${operator}\` is not supported on the object field \`${field}\``)
}

/** Every instance's files, in hub order. */
async function listInstances(content: NuxtContent): Promise<{ name: string, files: ListedFile[] }[]> {
  const instances = content.instances || [content as ContentInstance]
  return Promise.all(instances.map(async instance => ({ name: instance.name, files: await instance.list() })))
}

/** The tree without the given paths, and without the folders left empty by it. */
function prune(items: NavigationItem[], paths: Set<string>): NavigationItem[] {
  return items.flatMap((item) => {
    if (!item.children?.length) {
      return paths.has(item.path) ? [] : [item]
    }
    const children = prune(item.children, paths)
    if (!children.length && (item.page === false || paths.has(item.path))) {
      return []
    }
    // A data index over pages stays as their folder, never as a page.
    return [paths.has(item.path) ? { ...item, page: false as const, children } : { ...item, children }]
  })
}

/**
 * v4's `content` with only the pages v3 served: navigation is a single tree
 * over every instance, so it lists a `data` collection's Markdown as well.
 */
function pagesOnly(content: NuxtContent): ComarkLikeContent {
  return {
    async get(key, opts) {
      const file = await content.get(key, opts)
      // A page collection can hold an index.yml, which leaves the homepage to the index hook.
      return !file || isData(file) || (key === '/' && !isMarkdownPage(file)) ? null : file
    },
    async navigation() {
      const files = (await listInstances(content)).flatMap(instance => instance.files)
      const data = new Set(files.filter(isData).map(file => file.path))
      const tree = await content.navigation()
      return data.size ? prune(tree, data) : tree
    }
  }
}

/**
 * The built-in `@nuxt/content` v4 adapter: the comark adapter, with the
 * listing the v3 adapter gives. Pages are titled from their frontmatter and,
 * in v3 compatibility mode, grouped by the instance they come from, which v4
 * creates per collection.
 */
export function createContentSource(getContent: (event: AgentRequestEvent) => NuxtContent | Promise<NuxtContent>): AgentContentSource {
  const comark = createComarkSource(async event => pagesOnly(await getContent(event)))
  return {
    ...comark,

    async list(selector: AgentSectionSelector | undefined, event: AgentRequestEvent) {
      const content = await getContent(event)
      const { contentCollection, contentFilters } = (selector || {}) as ContentSelector
      // A `navigation` selector walks the tree, which carries `navigation.title`.
      // So does a single `server/content.ts` source: with no collection to
      // name a section, the top-level navigation nodes do, as on comark.
      if (!contentCollection && (selector || !content.instances)) {
        const entries = await comark.list!(selector, event)
        if (!entries) {
          return null
        }
        const files = (await listInstances(content)).flatMap(instance => instance.files)
        const titles = new Map(files.map(file => [file.path, pageTitle(file)]))
        return entries.map(entry => ({ ...entry, title: titles.get(entry.route) || entry.title }))
      }

      let collections
      if (contentCollection) {
        const instance = (content.instances || [content as ContentInstance]).find(item => item.name === contentCollection)
        // Content installs sql-query on each instance in compatibility mode.
        if (!instance?.query) {
          return null
        }
        let files = await instance.list()
        if (files[0] && isData(files[0])) {
          return null
        }
        if (contentFilters?.length) {
          const query = instance.query().select('meta.key')
          const objectFilters: ContentFilter[] = []
          let queried = false
          let none = false
          for (const filter of contentFilters) {
            const { field, operator, value } = filter
            // The index flattens one level of frontmatter, so `seo.title` is `data.seo.title`.
            const column = columns.get(field) ?? `data.${field}`
            if (column === `data.${field}`) {
              const values = files.map(file => pick(file.data, field))
              // The index only has a column for frontmatter some file sets, and
              // v3 read a missing one as NULL: `IS NULL` holds, nothing else does.
              if (values.every(item => item === undefined)) {
                none ||= operator !== 'IS NULL'
                continue
              }
              // Its column holds NULL wherever the field is an object.
              if (values.some(isObject)) {
                objectFilters.push(filter)
                continue
              }
            }
            // v3 stored the extension without its dot, v4 with it.
            query.where(column, operator, field === 'extension' && typeof value === 'string' && !value.startsWith('.') ? `.${value}` : value)
            queried = true
          }
          // The SQL index omits some frontmatter, so keep the original list entries.
          // A field nested deeper than the index flattens throws, and the bridge drops the section.
          const keys = none ? new Set<string>() : queried ? new Set((await query.all()).map(row => row.meta!.key)) : null
          files = files.filter(file => (!keys || keys.has(file.meta.key)) && objectFilters.every(filter => matchesObjectFilter(file.data, filter)))
        }
        collections = [{ name: instance.name, files }]
      } else {
        collections = await listInstances(content)
      }

      return collections.flatMap(({ name, files }) => files
        .filter(isMarkdownPage)
        // By `stem`, as v3 orders its query, with the homepage back on top.
        .sort((a, b) => Number(b.path === '/') - Number(a.path === '/') || (a.meta.stem < b.meta.stem ? -1 : a.meta.stem > b.meta.stem ? 1 : 0))
        .map((file): AgentListEntry => ({
          route: file.path,
          title: pageTitle(file),
          description: file.data?.description,
          section: titleCase(name)
        })))
    }
  }
}
