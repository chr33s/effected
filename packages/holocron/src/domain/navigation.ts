/**
 * Enriched navigation tree models and pure traversal/lookup utilities.
 *
 * @since 0.1.0
 */
import { Option, Schema } from "effect"
import { isWithinBasePath, normalizePathname } from "../internal/helpers.ts"
import { ConfigAnchor, ConfigIcon } from "./config.ts"
import { PageFrontmatter } from "./frontmatter.ts"
import { NavHeading } from "./toc.ts"

/**
 * Fully enriched documentation page metadata in the navigation tree.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavPage = Schema.Struct({
  slug: Schema.String,
  href: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  headings: Schema.Array(NavHeading),
  icon: Schema.optional(ConfigIcon),
  frontmatter: PageFrontmatter
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavPage = typeof NavPage.Type

/**
 * Recursive enriched sidebar group.
 *
 * @since 0.1.0
 * @category models
 */
export interface NavGroup {
  readonly group: string
  readonly pages: ReadonlyArray<NavPage | NavGroup>
  readonly icon?: ConfigIcon | undefined
  readonly tag?: string | undefined
  readonly root?: string | undefined
  readonly rootPage?: NavPage | undefined
  readonly expanded?: boolean | undefined
  readonly hidden?: boolean | undefined
}

/**
 * Recursive schema for `NavGroup`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavGroup: Schema.Codec<NavGroup> = Schema.Struct({
  group: Schema.String,
  pages: Schema.Array(Schema.Union([NavPage, Schema.suspend(() => NavGroup)])),
  icon: Schema.optional(ConfigIcon),
  tag: Schema.optional(Schema.String),
  root: Schema.optional(Schema.String),
  rootPage: Schema.optional(NavPage),
  expanded: Schema.optional(Schema.Boolean),
  hidden: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavPageEntry = NavPage | NavGroup

/**
 * Enriched top-level navigation tab.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavTab = Schema.Struct({
  tab: Schema.String,
  icon: Schema.optional(ConfigIcon),
  hidden: Schema.optional(Schema.Boolean),
  align: Schema.optional(Schema.Literals(["left", "right"])),
  href: Schema.optional(Schema.String),
  groups: Schema.Array(NavGroup)
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavTab = typeof NavTab.Type

/**
 * Enriched version switcher entry.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavVersionItem = Schema.Struct({
  version: Schema.String,
  lang: Schema.optional(Schema.String),
  default: Schema.optional(Schema.Boolean),
  tag: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean),
  pageHrefs: Schema.Array(Schema.String),
  navigation: Schema.Struct({
    tabs: Schema.Array(NavTab),
    anchors: Schema.Array(ConfigAnchor)
  })
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavVersionItem = typeof NavVersionItem.Type

/**
 * Enriched dropdown switcher entry.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavDropdownItem = Schema.Struct({
  dropdown: Schema.String,
  icon: Schema.optional(ConfigIcon),
  iconColor: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean),
  href: Schema.optional(Schema.String),
  navigation: Schema.optional(
    Schema.Struct({
      tabs: Schema.Array(NavTab),
      anchors: Schema.Array(ConfigAnchor)
    })
  )
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavDropdownItem = typeof NavDropdownItem.Type

/**
 * @since 0.1.0
 * @category models
 */
export type Navigation = ReadonlyArray<NavTab>

/* ── Type guards ─────────────────────────────────────────────────────── */

/**
 * @since 0.1.0
 * @category guards
 */
export const isNavPage = (entry: NavPageEntry): entry is NavPage => "slug" in entry

/**
 * @since 0.1.0
 * @category guards
 */
export const isNavGroup = (entry: NavPageEntry): entry is NavGroup => "group" in entry

/**
 * @since 0.1.0
 * @category predicates
 */
export const isVisibleNavPage = (page: NavPage): boolean => page.frontmatter.hidden !== true

/**
 * Whether a sidebar group has any visible pages (or is an intentional empty
 * section-label divider).
 *
 * @since 0.1.0
 * @category predicates
 */
export const hasVisibleSidebarEntries = (group: NavGroup): boolean => {
  if (group.hidden === true) {
    return false
  }
  if (group.rootPage !== undefined && isVisibleNavPage(group.rootPage)) {
    return true
  }
  if (group.rootPage !== undefined && group.pages.length === 0) {
    return false
  }
  if (group.pages.length === 0) {
    return true
  }
  for (const entry of group.pages) {
    if (isNavPage(entry) && isVisibleNavPage(entry)) {
      return true
    }
    if (isNavGroup(entry) && hasVisibleSidebarEntries(entry)) {
      return true
    }
  }
  return false
}

/* ── Slug & path normalization ───────────────────────────────────────── */

/**
 * Convert a page slug (e.g. `"index"`, `"guides/install"`, `"guides/index"`)
 * into its canonical URL pathname (e.g. `"/"`, `"/guides/install"`, `"/guides"`).
 *
 * @since 0.1.0
 * @category utilities
 */
export const slugToHref = (slug: string, basePath = ""): string => {
  const cleaned = slug
    .replaceAll(/^\/+|\/+$/g, "")
    .replace(/\.(mdx?|markdown)$/i, "")
    .replace(/(^|\/)index$/i, "")
  const path = cleaned.length === 0 ? "/" : `/${cleaned}`
  if (basePath.length === 0) {
    return path
  }
  return path === "/" ? basePath : `${basePath}${path}`
}

export { isWithinBasePath, normalizePathname }

/* ── Traversal & lookup ──────────────────────────────────────────────── */

const groupsContainHref = (groups: ReadonlyArray<NavGroup>, href: string): boolean => {
  for (const group of groups) {
    if (group.rootPage?.href === href) {
      return true
    }
    for (const entry of group.pages) {
      if (isNavPage(entry) && entry.href === href) {
        return true
      }
      if (isNavGroup(entry) && groupsContainHref([entry], href)) {
        return true
      }
    }
  }
  return false
}

/**
 * Find the active tab for a pathname, preferring a visible tab when several
 * contain it. Falls back to the first visible tab if none contains the
 * pathname directly, or to an empty tab if every tab is hidden.
 *
 * @since 0.1.0
 * @category lookup
 */
export const getActiveTab = (nav: Navigation, pathname: string): NavTab => {
  const target = normalizePathname(pathname)
  const matches = nav.filter((tab) => groupsContainHref(tab.groups, target))
  return (
    matches.find((tab) => tab.hidden !== true) ??
    matches[0] ??
    nav.find((tab) => tab.hidden !== true) ?? { tab: "", groups: [] }
  )
}

/**
 * Get the sidebar groups of the active tab for a pathname.
 *
 * @since 0.1.0
 * @category lookup
 */
export const getActiveGroups = (nav: Navigation, pathname: string): ReadonlyArray<NavGroup> =>
  getActiveTab(nav, pathname).groups

const findPageInGroups = (
  groups: ReadonlyArray<NavGroup>,
  predicate: (page: NavPage) => boolean
): Option.Option<NavPage> => {
  for (const group of groups) {
    if (group.rootPage !== undefined && predicate(group.rootPage)) {
      return Option.some(group.rootPage)
    }
    for (const entry of group.pages) {
      if (isNavPage(entry)) {
        if (predicate(entry)) {
          return Option.some(entry)
        }
      } else {
        const found = findPageInGroups([entry], predicate)
        if (Option.isSome(found)) {
          return found
        }
      }
    }
  }
  return Option.none()
}

/**
 * Find a page by slug anywhere in the navigation tree.
 *
 * @since 0.1.0
 * @category lookup
 */
export const findPage = (nav: Navigation, slug: string): Option.Option<NavPage> => {
  const cleaned = slug.replaceAll(/^\/+|\/+$/g, "")
  for (const tab of nav) {
    const found = findPageInGroups(tab.groups, (p) => p.slug === cleaned)
    if (Option.isSome(found)) {
      return found
    }
  }
  return Option.none()
}

/**
 * Find a page by normalized URL pathname anywhere in the navigation tree.
 *
 * @since 0.1.0
 * @category lookup
 */
export const findPageByHref = (nav: Navigation, pathname: string): Option.Option<NavPage> => {
  const target = normalizePathname(pathname)
  for (const tab of nav) {
    const found = findPageInGroups(tab.groups, (p) => p.href === target)
    if (Option.isSome(found)) {
      return found
    }
  }
  return Option.none()
}

const collectPagesInGroups = (
  groups: ReadonlyArray<NavGroup>,
  out: Array<NavPage>,
  onlyVisible: boolean
): void => {
  for (const group of groups) {
    if (onlyVisible && group.hidden === true) {
      continue
    }
    if (group.rootPage !== undefined && (!onlyVisible || isVisibleNavPage(group.rootPage))) {
      out.push(group.rootPage)
    }
    for (const entry of group.pages) {
      if (isNavPage(entry)) {
        if (!onlyVisible || isVisibleNavPage(entry)) {
          out.push(entry)
        }
      } else {
        collectPagesInGroups([entry], out, onlyVisible)
      }
    }
  }
}

/**
 * Collect all pages in navigation order.
 *
 * @since 0.1.0
 * @category traversal
 */
export const collectAllPages = (nav: Navigation): ReadonlyArray<NavPage> => {
  const pages: Array<NavPage> = []
  for (const tab of nav) {
    collectPagesInGroups(tab.groups, pages, false)
  }
  return pages
}

/**
 * Collect all visible (non-hidden) pages in navigation order.
 *
 * @since 0.1.0
 * @category traversal
 */
export const collectVisiblePages = (nav: Navigation): ReadonlyArray<NavPage> => {
  const pages: Array<NavPage> = []
  for (const tab of nav) {
    if (tab.hidden === true) {
      continue
    }
    collectPagesInGroups(tab.groups, pages, true)
  }
  return pages
}

/**
 * Find the first visible page in a tab (for tab link navigation).
 *
 * @since 0.1.0
 * @category lookup
 */
export const findFirstPageInTab = (tab: NavTab): Option.Option<NavPage> => {
  const pages: Array<NavPage> = []
  collectPagesInGroups(tab.groups, pages, true)
  return pages[0] !== undefined ? Option.some(pages[0]) : Option.none()
}

/**
 * Get the previous and next visible pages within the active tab for pagination.
 *
 * @since 0.1.0
 * @category traversal
 */
export const getPrevNextPages = (
  nav: Navigation,
  pathname: string
): { readonly prev: Option.Option<NavPage>; readonly next: Option.Option<NavPage> } => {
  const target = normalizePathname(pathname)
  const activeTab = getActiveTab(nav, target)
  const pages: Array<NavPage> = []
  collectPagesInGroups(activeTab.groups, pages, true)

  const index = pages.findIndex((p) => p.href === target)
  if (index === -1) {
    return { prev: Option.none(), next: Option.none() }
  }
  const prev = index > 0 ? pages[index - 1] : undefined
  const next = index + 1 < pages.length ? pages[index + 1] : undefined
  return {
    prev: prev !== undefined ? Option.some(prev) : Option.none(),
    next: next !== undefined ? Option.some(next) : Option.none()
  }
}

/**
 * Breadcrumb trail (tab name + ancestor group names) leading to a page.
 *
 * @since 0.1.0
 * @category traversal
 */
export const getBreadcrumbs = (nav: Navigation, pathname: string): ReadonlyArray<string> => {
  const target = normalizePathname(pathname)

  const walkGroups = (
    groups: ReadonlyArray<NavGroup>,
    trail: ReadonlyArray<string>
  ): ReadonlyArray<string> | undefined => {
    for (const group of groups) {
      const nextTrail = [...trail, group.group]
      if (group.rootPage?.href === target) {
        return nextTrail
      }
      for (const entry of group.pages) {
        if (isNavPage(entry) && entry.href === target) {
          return nextTrail
        }
        if (isNavGroup(entry)) {
          const found = walkGroups([entry], nextTrail)
          if (found !== undefined) {
            return found
          }
        }
      }
    }
    return undefined
  }

  for (const tab of nav) {
    const found = walkGroups(tab.groups, nav.length > 1 ? [tab.tab] : [])
    if (found !== undefined) {
      return found
    }
  }
  return []
}
