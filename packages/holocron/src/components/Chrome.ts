/**
 * Editorial site chrome views: Announcement Banner, Top Tab Bar, Mobile Nav
 * Drawer, Table of Contents Panel, Prev/Next Pagination, Footer, and NotFound.
 *
 * @since 0.1.0
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Drawer, NavigationLinks } from "effect/ui/kit"
import { Option } from "effect"
import type { HolocronConfig } from "../domain/config.ts"
import { findFirstPageInTab } from "../domain/navigation.ts"
import type { NavPage, NavTab } from "../domain/navigation.ts"
import { buildTocTree } from "../domain/toc.ts"
import type { NavHeading, TocTreeNode } from "../domain/toc.ts"
import { docLink } from "../internal/helpers.ts"

/**
 * Dismissible top announcement banner.
 *
 * @since 0.1.0
 * @category views
 */
export const bannerView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly content: string
    readonly dismissible: boolean
    readonly dismissed: boolean
    readonly onDismiss: Msg
  }
) => {
  if (options.dismissed) {
    return undefined
  }
  return h.div
    .class("hc-banner")
    .attr("role", "region")
    .attr("aria-label", "Announcement")
    .children(
      h.div
        .class("hc-banner-inner")
        .children(
          h.span.class("hc-banner-content").children(options.content),
          options.dismissible
            ? h.button
                .attr("type", "button")
                .class("hc-banner-dismiss")
                .attr("aria-label", "Dismiss announcement")
                .on("click", options.onDismiss)
                .children("×")
            : undefined
        )
    )
}

/**
 * Top tab bar rendered below/within the header when a site has multiple tabs.
 *
 * @since 0.1.0
 * @category views
 */
export const tabBarView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly tabs: ReadonlyArray<NavTab>
    readonly activeTabName: string
    readonly basePath?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  const visible = options.tabs.filter((t) => t.hidden !== true)
  if (visible.length <= 1) {
    return undefined
  }
  const fallbackHref =
    options.basePath !== undefined && options.basePath.length > 0 ? options.basePath : "/"

  return NavigationLinks(h, {
    key: "tab-bar",
    props: { orientation: "horizontal" },
    view: (nav) =>
      nav.root(h.nav.class("hc-tab-bar").attr("aria-label", "Documentation sections")).children(
        nav.list(h.ul.class("hc-tab-list")).children(
          visible.map((tab, idx) => {
            const firstPage = findFirstPageInTab(tab)
            const href =
              tab.href ?? (Option.isSome(firstPage) ? firstPage.value.href : fallbackHref)
            return nav.item(h.li.key(`${tab.tab}-${idx}`)).children(
              nav
                .link({
                  element: docLink(h, {
                    href,
                    className: "hc-tab-link",
                    basePath: options.basePath,
                    onNavigate: options.onNavigate
                  }),
                  active: tab.tab === options.activeTabName
                })
                .children(tab.tab)
            )
          })
        )
      )
  })
}

/**
 * Mobile navigation drawer built with `effect/ui/kit` `Drawer`.
 *
 * @since 0.1.0
 * @category views
 */
export const navDrawerView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly open: boolean
    readonly siteName: string
    readonly onOpen: Msg
    readonly onClose: Msg
    readonly content: View.Content<Msg>
  }
) =>
  Drawer(h, {
    props: {
      open: options.open,
      swipeDirection: "left",
      modal: true
    },
    onEmit: {
      RequestedOpen: () => options.onOpen,
      RequestedClose: () => options.onClose,
      Settled: () => undefined,
      Snapped: () => undefined
    },
    view: (parts) =>
      h.div
        .class("hc-drawer-root")
        .children(
          parts
            .trigger(
              h.button
                .attr("type", "button")
                .class("hc-mobile-menu-btn")
                .attr("aria-label", "Open navigation menu")
            )
            .children("☰"),
          parts
            .portal(h.div)
            ?.children(
              parts.backdrop(h.div.class("hc-drawer-backdrop")),
              parts
                .viewport(h.div.class("hc-drawer-viewport"))
                .children(
                  parts
                    .popup(h.div.class("hc-drawer-popup"))
                    .children(
                      h.div
                        .class("hc-drawer-header")
                        .children(
                          parts.title(h.h2.class("hc-drawer-title").children(options.siteName)),
                          parts
                            .close(
                              h.button
                                .attr("type", "button")
                                .class("hc-drawer-close")
                                .attr("aria-label", "Close navigation menu")
                            )
                            .children("×")
                        ),
                      parts.content(h.div.class("hc-drawer-content")).children(options.content)
                    )
                )
            )
        )
  })

const renderTocNodes = <Msg>(
  h: Html.H<Msg>,
  nodes: ReadonlyArray<TocTreeNode>,
  depth: number
): View.Content<Msg> =>
  h.ul.class(depth === 0 ? "hc-toc-list" : "hc-toc-sublist").children(
    nodes.map((node) =>
      h.li
        .key(node.href)
        .class("hc-toc-item")
        .attr("data-depth", String(node.depth))
        .children(
          h.a.attr("href", node.href).class("hc-toc-link").children(node.label),
          node.children.length > 0 ? renderTocNodes(h, node.children, depth + 1) : undefined
        )
    )
  )

/**
 * Right-hand "On this page" table-of-contents panel.
 *
 * @since 0.1.0
 * @category views
 */
export const tocPanelView = <Msg>(h: Html.H<Msg>, headings: ReadonlyArray<NavHeading>) => {
  if (headings.length === 0) {
    return undefined
  }
  return h.aside
    .class("hc-toc")
    .attr("aria-label", "On this page")
    .children(
      h.div.class("hc-toc-title").children("On this page"),
      renderTocNodes(h, buildTocTree(headings), 0)
    )
}

/**
 * Previous / Next page pagination footer.
 *
 * @since 0.1.0
 * @category views
 */
export const paginationView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly prev: Option.Option<NavPage>
    readonly next: Option.Option<NavPage>
    readonly basePath?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  if (Option.isNone(options.prev) && Option.isNone(options.next)) {
    return undefined
  }

  const renderCard = (page: NavPage, direction: "prev" | "next") =>
    docLink(h, {
      href: page.href,
      className: `hc-pagination-link hc-pagination-${direction}`,
      basePath: options.basePath,
      onNavigate: options.onNavigate
    }).children(
      h.span.class("hc-pagination-label").children(direction === "prev" ? "← Previous" : "Next →"),
      h.span.class("hc-pagination-title").children(page.frontmatter.sidebarTitle ?? page.title)
    )

  return h.nav
    .class("hc-pagination")
    .attr("aria-label", "Page navigation")
    .children(
      Option.isSome(options.prev) ? renderCard(options.prev.value, "prev") : h.div,
      Option.isSome(options.next) ? renderCard(options.next.value, "next") : h.div
    )
}

/**
 * Site footer with optional link columns, social links, and attribution.
 *
 * @since 0.1.0
 * @category views
 */
export const footerView = <Msg>(
  h: Html.H<Msg>,
  config: HolocronConfig,
  onNavigate?: (href: string) => Msg
) => {
  const socialEntries = Object.entries(config.footer.socials)
  const hasLinks = config.footer.links.length > 0
  const hasSocials = socialEntries.length > 0
  const poweredBy = config.footer.poweredBy
  const llmsHref = `${config.basePath}/llms.txt`

  return h.footer.class("hc-footer").children(
    hasLinks
      ? h.div.class("hc-footer-columns").children(
          config.footer.links.map((col, idx) =>
            h.div
              .key(`col-${idx}`)
              .class("hc-footer-column")
              .children(
                col.header !== undefined
                  ? h.div.class("hc-footer-column-header").children(col.header)
                  : undefined,
                h.ul.class("hc-footer-column-list").children(
                  col.items.map((item, itemIdx) =>
                    h.li.key(`${item.href}-${itemIdx}`).children(
                      docLink(h, {
                        href: item.href,
                        className: "hc-footer-link",
                        basePath: config.basePath,
                        onNavigate
                      }).children(item.label)
                    )
                  )
                )
              )
          )
        )
      : undefined,
    h.div.class("hc-footer-bottom").children(
      hasSocials
        ? h.div
            .class("hc-footer-socials")
            .children(
              socialEntries.map(([name, url]) =>
                docLink(h, { key: name, href: url, className: "hc-footer-social" }).children(name)
              )
            )
        : h.span.class("hc-footer-copy").children(config.name),
      h.div.class("hc-footer-meta").children(
        docLink(h, {
          href: llmsHref,
          className: "hc-footer-llms",
          forceFullReload: true
        }).children("llms.txt"),
        poweredBy !== undefined
          ? docLink(h, { href: poweredBy.url, className: "hc-footer-powered" }).children(
              `Powered by ${poweredBy.name}`
            )
          : undefined
      )
    )
  )
}

/**
 * 404 Not Found view for missing documentation routes.
 *
 * @since 0.1.0
 * @category views
 */
export const notFoundView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly pathname: string
    readonly homeHref: string
    readonly basePath?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  const showPath = options.pathname.length > 0 && !options.pathname.startsWith("/__")
  return h.div.class("hc-not-found").children(
    h.p.class("hc-not-found-code").children("404"),
    h.h1.class("hc-not-found-title").children("Page not found"),
    h.p
      .class("hc-not-found-desc")
      .children(
        showPath
          ? `No documentation page exists at "${options.pathname}".`
          : "The requested documentation page could not be found."
      ),
    docLink(h, {
      href: options.homeHref,
      className: "hc-not-found-link",
      basePath: options.basePath,
      onNavigate: options.onNavigate
    }).children("Back to documentation")
  )
}
