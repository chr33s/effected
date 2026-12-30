/**
 * Top-level Holocron documentation site component built on `effect/ui`,
 * `effect/ui/html`, and `effect/ui/kit`.
 *
 * Uses `effect/ui`'s `Route` and `Router` (`BrowserRouter.layer` in the
 * browser, `Router.static` on SSR, `Router.memory` in tests) for history,
 * Back/Forward, scroll restoration, and focus management, plus
 * `HtmlSubscription.shortcuts` for `⌘K` / `Ctrl+K` search.
 *
 * @since 0.1.0
 */
import { Command, Component, Head, Route, Router, UiSchema } from "effect/ui"
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html"
import { Effect, Match, Option, Schema } from "effect"
import {
  findFirstPageInTab,
  findPageByHref,
  getActiveGroups,
  getActiveTab,
  getBreadcrumbs,
  getPrevNextPages,
  normalizePathname
} from "../domain/navigation.ts"
import type { NavDropdownItem, NavVersionItem } from "../domain/navigation.ts"
import { HolocronSite, lookupPageByPathname } from "../domain/site.ts"
import { docLink, isSafeCssColor } from "../internal/helpers.ts"
import { renderHolocronDocument } from "../markdown/render.ts"
import {
  bannerView,
  footerView,
  navDrawerView,
  notFoundView,
  paginationView,
  tabBarView,
  tocPanelView
} from "./Chrome.ts"
import { NavSelect } from "./NavSelect.ts"
import { SearchDialog } from "./SearchDialog.ts"
import { sideNavView } from "./SideNav.ts"
import { ThemePreference, ThemeSelect } from "./ThemeSelect.ts"

/**
 * Route union for Holocron documentation sites (`/` and `/*`).
 * Provide `BrowserRouter.layer({ routes: HolocronRoute })` on the client,
 * `Router.static({ routes: HolocronRoute, url })` on the server, or
 * `Router.memory({ routes: HolocronRoute, url })` in tests.
 *
 * @since 0.1.0
 * @category routing
 */
export const HolocronRoute = Route.union({
  Home: Route.make("/"),
  Page: Route.make("/*")
})

/**
 * @since 0.1.0
 * @category models
 */
export type HolocronRoute = typeof HolocronRoute.Type

/**
 * Convert a documentation pathname or href into a typed `HolocronRoute`.
 *
 * @since 0.1.0
 * @category routing
 */
export const pathnameToRoute = (href: string): HolocronRoute => {
  const pathname = normalizePathname(href)
  if (pathname === "/") {
    return HolocronRoute.Home()
  }
  return HolocronRoute.Page({ params: { "*": pathname.slice(1) } })
}

/**
 * Convert a typed `HolocronRoute` back into its normalized pathname.
 *
 * @since 0.1.0
 * @category routing
 */
export const routeToPathname = (route: HolocronRoute): string =>
  Match.value(route).pipe(
    Match.tag("Home", () => "/"),
    Match.tag("Page", ({ params }) => normalizePathname(`/${params["*"]}`)),
    Match.exhaustive
  )

/**
 * Props for `HolocronApp`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const HolocronAppProps = Schema.Struct({
  site: HolocronSite,
  initialPathname: Schema.String
})

/**
 * @since 0.1.0
 * @category models
 */
export type HolocronAppProps = typeof HolocronAppProps.Type

const HolocronAppModel = Schema.Struct({
  pathname: Schema.String,
  pendingHash: Schema.String,
  theme: ThemePreference,
  systemDark: Schema.Boolean,
  searchOpen: Schema.Boolean,
  drawerOpen: Schema.Boolean,
  bannerDismissed: Schema.Boolean
})

const HolocronAppMessage = UiSchema.TaggedEnum({
  Navigated: { href: Schema.String },
  RouteChanged: { pathname: Schema.String },
  ChangedTheme: { theme: ThemePreference },
  SyncedTheme: { theme: ThemePreference },
  ChangedSystemScheme: { dark: Schema.Boolean },
  SetSearchOpen: { open: Schema.Boolean },
  ToggledSearch: {},
  SetDrawerOpen: { open: Schema.Boolean },
  DismissedBanner: {}
})

const ScrollToHash = Command.make(
  "Holocron.ScrollToHash",
  { args: { hash: Schema.String } },
  ({ hash }) =>
    Effect.sync(() => {
      if (typeof window === "undefined" || hash.length <= 1) {
        return Component.noop
      }
      const id = hash.slice(1)
      if (window.location.hash !== hash) {
        window.history.replaceState(null, "", `${window.location.pathname}${hash}`)
      }
      document.getElementById(id)?.scrollIntoView()
      return Component.noop
    })
)

const extractHash = (href: string): string => {
  const idx = href.indexOf("#")
  return idx === -1 ? "" : href.slice(idx)
}

const isThemePreference = (value: string | null): value is ThemePreference =>
  value === "system" || value === "light" || value === "dark"

const PersistTheme = Command.make(
  "Holocron.PersistTheme",
  { args: { theme: ThemePreference } },
  ({ theme }) =>
    Effect.sync(() => {
      if (typeof window === "undefined") {
        return Component.noop
      }
      try {
        window.localStorage.setItem("holocron-theme", theme)
      } catch {
        // ignore storage errors in private mode
      }
      return Component.noop
    })
)

const ReadStoredTheme = Command.make("Holocron.ReadStoredTheme", {}, () =>
  Effect.sync(() => {
    if (typeof window === "undefined") {
      return Component.noop
    }
    try {
      const stored = window.localStorage.getItem("holocron-theme")
      if (isThemePreference(stored)) {
        return HolocronAppMessage.SyncedTheme({ theme: stored })
      }
    } catch {
      // ignore storage errors
    }
    return Component.noop
  })
)

const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)"

// The `dark` class on `<html>` is derived from the model, so it follows both the
// picked preference and live OS scheme changes while `system` is selected.
const isDarkModel = (model: {
  readonly theme: ThemePreference
  readonly systemDark: boolean
}): boolean => model.theme === "dark" || (model.theme === "system" && model.systemDark)

const resolveActiveVersion = (
  versions: ReadonlyArray<NavVersionItem>,
  pathname: string
): NavVersionItem | undefined => {
  const visible = versions.filter((v) => v.hidden !== true)
  if (visible.length === 0) {
    return undefined
  }
  return (
    visible.find((v) => v.pageHrefs.includes(pathname)) ??
    visible.find((v) => v.default === true) ??
    visible[0]
  )
}

const resolveActiveDropdown = (
  dropdowns: ReadonlyArray<NavDropdownItem>,
  pathname: string
): NavDropdownItem | undefined => {
  const visible = dropdowns.filter((d) => d.hidden !== true)
  if (visible.length === 0) {
    return undefined
  }
  for (const d of visible) {
    if (d.navigation !== undefined && Option.isSome(findPageByHref(d.navigation.tabs, pathname))) {
      return d
    }
    if (d.href !== undefined && normalizePathname(d.href) === pathname) {
      return d
    }
  }
  return visible[0]
}

const firstHrefOfVersion = (version: NavVersionItem, fallbackHref: string): string => {
  for (const tab of version.navigation.tabs) {
    if (tab.hidden === true) {
      continue
    }
    const first = findFirstPageInTab(tab)
    if (Option.isSome(first)) {
      return first.value.href
    }
  }
  return fallbackHref
}

const firstHrefOfDropdown = (dropdown: NavDropdownItem, fallbackHref: string): string => {
  if (dropdown.href !== undefined) {
    return dropdown.href
  }
  if (dropdown.navigation !== undefined) {
    for (const tab of dropdown.navigation.tabs) {
      if (tab.hidden === true) {
        continue
      }
      const first = findFirstPageInTab(tab)
      if (Option.isSome(first)) {
        return first.value.href
      }
    }
  }
  return fallbackHref
}

/**
 * Full Holocron documentation application component.
 *
 * @since 0.1.0
 * @category components
 */
export const HolocronApp = Html.component({
  name: "HolocronApp",
  props: HolocronAppProps,
  model: HolocronAppModel,
  message: HolocronAppMessage
}).make({
  init: ($) => {
    const base = $.set({
      pathname: normalizePathname($.props.initialPathname),
      pendingHash: "",
      theme: $.props.site.config.appearance.default,
      systemDark: false,
      searchOpen: false,
      drawerOpen: false,
      bannerDismissed: false
    })
    return $.props.site.config.appearance.strict ? base : base.run(ReadStoredTheme.make())
  },
  subscriptions: ($) => [
    Router.subscription(HolocronRoute, pathnameToRoute($.model.pathname), (route) =>
      HolocronAppMessage.RouteChanged({ pathname: routeToPathname(route) })
    ),
    HtmlSubscription.onMediaQuery(SYSTEM_DARK_QUERY, (dark) =>
      HolocronAppMessage.ChangedSystemScheme({ dark })
    ),
    ...($.props.site.config.search.enabled
      ? [
          HtmlSubscription.shortcuts([
            {
              key: "k",
              mod: true,
              whileModal: true,
              message: HolocronAppMessage.ToggledSearch()
            }
          ])
        ]
      : [])
  ],
  head: ($) => {
    const pageOpt = lookupPageByPathname($.props.site, $.model.pathname)
    const config = $.props.site.config
    const pageTitle = Option.isSome(pageOpt)
      ? `${pageOpt.value.meta.title} — ${config.name}`
      : `Page not found — ${config.name}`
    const description =
      Option.isSome(pageOpt) && pageOpt.value.meta.description !== undefined
        ? pageOpt.value.meta.description
        : config.description

    const canonicalUrl = Option.isSome(pageOpt)
      ? (pageOpt.value.meta.frontmatter.canonical ??
        (config.seo.siteUrl !== undefined ? `${config.seo.siteUrl}${$.model.pathname}` : undefined))
      : undefined

    const emittedMetaKeys = new Set<string>([
      "og:type",
      "og:site_name",
      "og:title",
      "twitter:card",
      "twitter:title"
    ])
    if (description !== undefined) {
      emittedMetaKeys.add("description")
      emittedMetaKeys.add("og:description")
      emittedMetaKeys.add("twitter:description")
    }
    if (canonicalUrl !== undefined) {
      emittedMetaKeys.add("og:url")
    }
    if (config.seo.ogImage !== undefined) {
      emittedMetaKeys.add("og:image")
      emittedMetaKeys.add("twitter:image")
    }
    if (config.seo.twitterHandle !== undefined) {
      emittedMetaKeys.add("twitter:site")
    }
    if (
      Option.isNone(pageOpt) ||
      pageOpt.value.meta.frontmatter.robots !== undefined ||
      pageOpt.value.meta.frontmatter.hidden === true
    ) {
      emittedMetaKeys.add("robots")
    }
    if (
      Option.isSome(pageOpt) &&
      pageOpt.value.meta.frontmatter.keywords !== undefined &&
      pageOpt.value.meta.frontmatter.keywords.length > 0
    ) {
      emittedMetaKeys.add("keywords")
    }

    const entries: Array<HtmlHead.Entry> = [
      HtmlHead.lang("en"),
      Head.title(pageTitle),
      HtmlHead.meta({ property: "og:type", content: "website" }),
      HtmlHead.meta({ property: "og:site_name", content: config.name }),
      HtmlHead.meta({ property: "og:title", content: pageTitle }),
      HtmlHead.meta({ name: "twitter:card", content: "summary_large_image" }),
      HtmlHead.meta({ name: "twitter:title", content: pageTitle }),
      ...(description !== undefined
        ? [
            HtmlHead.meta({ name: "description", content: description }),
            HtmlHead.meta({ property: "og:description", content: description }),
            HtmlHead.meta({ name: "twitter:description", content: description })
          ]
        : []),
      ...(canonicalUrl !== undefined
        ? [
            HtmlHead.link({ rel: "canonical", href: canonicalUrl }),
            HtmlHead.meta({ property: "og:url", content: canonicalUrl })
          ]
        : []),
      ...(config.seo.ogImage !== undefined
        ? [
            HtmlHead.meta({ property: "og:image", content: config.seo.ogImage }),
            HtmlHead.meta({ name: "twitter:image", content: config.seo.ogImage })
          ]
        : []),
      ...(config.seo.twitterHandle !== undefined
        ? [HtmlHead.meta({ name: "twitter:site", content: config.seo.twitterHandle })]
        : []),
      ...(Option.isNone(pageOpt) ? [HtmlHead.meta({ name: "robots", content: "noindex" })] : []),
      ...(isDarkModel($.model) ? [HtmlHead.htmlClass("dark")] : [])
    ]

    for (const [key, value] of Object.entries(config.seo.metatags)) {
      if (emittedMetaKeys.has(key)) {
        continue
      }
      if (key.startsWith("og:")) {
        entries.push(HtmlHead.meta({ property: key, content: value }))
      } else {
        entries.push(HtmlHead.meta({ name: key, content: value }))
      }
    }

    if (config.favicon !== undefined) {
      const iconHref = isDarkModel($.model) ? config.favicon.dark : config.favicon.light
      entries.push(HtmlHead.link({ rel: "icon", href: iconHref }))
    }

    if (Option.isSome(pageOpt)) {
      const fm = pageOpt.value.meta.frontmatter
      if (fm.robots !== undefined) {
        entries.push(HtmlHead.meta({ name: "robots", content: fm.robots }))
      } else if (fm.hidden === true) {
        entries.push(HtmlHead.meta({ name: "robots", content: "noindex" }))
      }
      if (fm.keywords !== undefined && fm.keywords.length > 0) {
        entries.push(HtmlHead.meta({ name: "keywords", content: fm.keywords.join(", ") }))
      }
      entries.push(
        HtmlHead.jsonLd({
          "@context": "https://schema.org",
          "@type": "TechArticle",
          headline: pageOpt.value.meta.title,
          ...(description !== undefined ? { description } : null),
          ...(canonicalUrl !== undefined ? { url: canonicalUrl } : null),
          isPartOf: { "@type": "WebSite", name: config.name }
        })
      )
    }

    return entries
  },
  update: {
    Navigated: ($, { href }) => {
      const hash = extractHash(href)
      const targetPathname = normalizePathname(href)
      if (targetPathname === $.model.pathname && hash.length > 1) {
        return $.evolve({ searchOpen: false, drawerOpen: false, pendingHash: "" }).run(
          ScrollToHash.make({ hash })
        )
      }
      return $.evolve({
        searchOpen: false,
        drawerOpen: false,
        pendingHash: hash.length > 1 ? hash : ""
      }).run(Command.asNoop(Router.push(HolocronRoute, pathnameToRoute(href))))
    },
    RouteChanged: ($, { pathname }) => {
      const hash = $.model.pendingHash
      const base = $.evolve({
        pathname: normalizePathname(pathname),
        pendingHash: "",
        searchOpen: false,
        drawerOpen: false
      })
      return hash.length > 1 ? base.run(ScrollToHash.make({ hash })) : base
    },
    ChangedTheme: ($, { theme }) => $.evolve({ theme }).run(PersistTheme.make({ theme })),
    SyncedTheme: ($, { theme }) => $.evolve({ theme }),
    ChangedSystemScheme: ($, { dark }) => $.evolve({ systemDark: dark }),
    SetSearchOpen: ($, { open }) => $.evolve({ searchOpen: open }),
    ToggledSearch: ($) => $.evolve({ searchOpen: !$.model.searchOpen }),
    SetDrawerOpen: ($, { open }) => $.evolve({ drawerOpen: open }),
    DismissedBanner: ($) => $.evolve({ bannerDismissed: true })
  },
  view: (h, model) => {
    const { site } = h.props
    const { config } = site
    const fallbackHref = config.basePath || "/"
    const visibleVersions = site.versions.filter((v) => v.hidden !== true)
    const visibleDropdowns = site.dropdowns.filter((d) => d.hidden !== true)
    const activeVersion = resolveActiveVersion(visibleVersions, model.pathname)
    const activeDropdown = resolveActiveDropdown(visibleDropdowns, model.pathname)
    const effectiveNav =
      activeVersion?.navigation.tabs ?? activeDropdown?.navigation?.tabs ?? site.navigation
    const effectiveAnchors =
      activeVersion?.navigation.anchors ??
      activeDropdown?.navigation?.anchors ??
      config.navigation.anchors

    const activeTab = getActiveTab(effectiveNav, model.pathname)
    const activeGroups = getActiveGroups(effectiveNav, model.pathname)
    const pageOpt = lookupPageByPathname(site, model.pathname)
    const breadcrumbs = getBreadcrumbs(effectiveNav, model.pathname)
    const prevNext = getPrevNextPages(effectiveNav, model.pathname)
    const onNavigate = (href: string) => HolocronAppMessage.Navigated({ href })

    const pageMode = Option.isSome(pageOpt)
      ? (pageOpt.value.meta.frontmatter.mode ?? "default")
      : "default"
    const showToc =
      Option.isSome(pageOpt) && pageMode === "default" && pageOpt.value.meta.headings.length > 0

    const sidebarNode = sideNavView(h, {
      groups: activeGroups,
      anchors: effectiveAnchors,
      pathname: model.pathname,
      basePath: config.basePath,
      onNavigate
    })

    const versionSelect = (key: string) =>
      visibleVersions.length > 1 && activeVersion !== undefined
        ? NavSelect(h, {
            key,
            props: {
              label: "Documentation version",
              value: activeVersion.version,
              items: visibleVersions.map((v) => ({ value: v.version, label: v.version }))
            },
            onEmit: {
              Changed: ({ value }) => {
                const target = visibleVersions.find((v) => v.version === value)
                return target !== undefined
                  ? HolocronAppMessage.Navigated({ href: firstHrefOfVersion(target, fallbackHref) })
                  : undefined
              }
            }
          })
        : undefined

    const dropdownSelect = (key: string) =>
      visibleDropdowns.length > 1 && activeDropdown !== undefined
        ? NavSelect(h, {
            key,
            props: {
              label: "Documentation product",
              value: activeDropdown.dropdown,
              items: visibleDropdowns.map((d) => ({
                value: d.dropdown,
                label: d.dropdown
              }))
            },
            onEmit: {
              Changed: ({ value }) => {
                const target = visibleDropdowns.find((d) => d.dropdown === value)
                return target !== undefined
                  ? HolocronAppMessage.Navigated({
                      href: firstHrefOfDropdown(target, fallbackHref)
                    })
                  : undefined
              }
            }
          })
        : undefined

    const primaryLight = config.colors.dark ?? config.colors.primary
    const primaryDark = config.colors.light ?? config.colors.primary
    const appStyle: Record<string, string> = {}
    if (isSafeCssColor(primaryLight)) {
      appStyle["--hc-primary-light"] = primaryLight
    }
    if (isSafeCssColor(primaryDark)) {
      appStyle["--hc-primary-dark"] = primaryDark
    }
    if (
      config.colors.background?.light !== undefined &&
      isSafeCssColor(config.colors.background.light)
    ) {
      appStyle["--hc-bg-light"] = config.colors.background.light
    }
    if (
      config.colors.background?.dark !== undefined &&
      isSafeCssColor(config.colors.background.dark)
    ) {
      appStyle["--hc-bg-dark"] = config.colors.background.dark
    }

    const logoSrc = isDarkModel(model)
      ? (config.logo.dark ?? config.logo.light)
      : (config.logo.light ?? config.logo.dark)

    const drawerSwitchers =
      visibleVersions.length > 1 || visibleDropdowns.length > 1
        ? h.div
            .class("hc-drawer-switchers")
            .children(
              versionSelect("drawer-version-select"),
              dropdownSelect("drawer-dropdown-select")
            )
        : undefined

    return h.div
      .class("hc-app")
      .attr("data-theme", model.theme)
      .attr("data-mode", pageMode)
      .style(appStyle)
      .children(
        config.banner !== undefined
          ? bannerView(h, {
              content: config.banner.content,
              dismissible: config.banner.dismissible,
              dismissed: model.bannerDismissed,
              onDismiss: HolocronAppMessage.DismissedBanner()
            })
          : undefined,
        h.header.class("hc-header").children(
          h.div.class("hc-header-inner").children(
            h.div.class("hc-header-left").children(
              navDrawerView(h, {
                open: model.drawerOpen,
                siteName: config.name,
                onOpen: HolocronAppMessage.SetDrawerOpen({ open: true }),
                onClose: HolocronAppMessage.SetDrawerOpen({ open: false }),
                content: h.div.children(drawerSwitchers, sidebarNode)
              }),
              docLink(h, {
                href: config.logo.href,
                className: "hc-brand",
                basePath: config.basePath,
                onNavigate
              }).children(
                logoSrc !== undefined
                  ? h.img.attr("src", logoSrc).attr("alt", config.name).class("hc-brand-logo")
                  : undefined,
                h.span.class("hc-brand-name").children(config.logo.text ?? config.name)
              ),
              versionSelect("version-select"),
              dropdownSelect("dropdown-select")
            ),
            h.div.class("hc-header-right").children(
              config.search.enabled
                ? SearchDialog(h, {
                    key: "search",
                    props: {
                      open: model.searchOpen,
                      entries: site.searchIndex,
                      prompt: config.search.prompt
                    },
                    onEmit: {
                      Opened: () => HolocronAppMessage.SetSearchOpen({ open: true }),
                      Closed: () => HolocronAppMessage.SetSearchOpen({ open: false }),
                      Navigated: ({ href }) => HolocronAppMessage.Navigated({ href })
                    }
                  })
                : undefined,
              config.navbar.links.map((link, idx) =>
                docLink(h, {
                  key: `${link.href}-${idx}`,
                  href: link.href,
                  className: "hc-header-link",
                  basePath: config.basePath,
                  onNavigate
                }).children(link.label)
              ),
              config.navbar.primary !== undefined
                ? docLink(h, {
                    href: config.navbar.primary.href,
                    className: "hc-header-cta",
                    basePath: config.basePath,
                    onNavigate
                  }).children(config.navbar.primary.label)
                : undefined,
              !config.appearance.strict
                ? ThemeSelect(h, {
                    key: "theme-select",
                    props: { value: model.theme },
                    onEmit: {
                      Changed: ({ theme }) => HolocronAppMessage.ChangedTheme({ theme })
                    }
                  })
                : undefined
            )
          ),
          tabBarView(h, {
            tabs: effectiveNav,
            activeTabName: activeTab.tab,
            basePath: config.basePath,
            onNavigate
          })
        ),
        h.div.class("hc-shell").children(
          pageMode !== "custom" && pageMode !== "center"
            ? h.aside.class("hc-sidebar-col").children(sidebarNode)
            : undefined,
          h.main.class("hc-main-col").children(
            Option.isSome(pageOpt)
              ? h.article
                  .key(pageOpt.value.meta.slug)
                  .class("hc-article")
                  .children(
                    breadcrumbs.length > 0
                      ? h.div.class("hc-breadcrumbs").children(breadcrumbs.join(" / "))
                      : undefined,
                    h.header
                      .class("hc-page-header")
                      .children(
                        h.h1.class("hc-page-title").children(pageOpt.value.meta.title),
                        pageOpt.value.meta.description !== undefined
                          ? h.p
                              .class("hc-page-description")
                              .children(pageOpt.value.meta.description)
                          : undefined
                      ),
                    renderHolocronDocument(h, pageOpt.value.document, {
                      onNavigate,
                      basePath: config.basePath,
                      currentPathname: model.pathname,
                      demoteH1: true,
                      stripLeadingTitle: pageOpt.value.meta.title,
                      highlightedCode: pageOpt.value.highlightedCode
                    }),
                    paginationView(h, {
                      prev: prevNext.prev,
                      next: prevNext.next,
                      basePath: config.basePath,
                      onNavigate
                    }),
                    footerView(h, config, onNavigate)
                  )
              : h.div.class("hc-article").children(
                  notFoundView(h, {
                    pathname: model.pathname,
                    homeHref: config.logo.href,
                    basePath: config.basePath,
                    onNavigate
                  }),
                  footerView(h, config, onNavigate)
                )
          ),
          showToc && Option.isSome(pageOpt)
            ? h.div.class("hc-toc-col").children(tocPanelView(h, pageOpt.value.meta.headings))
            : undefined
        )
      )
  }
})
