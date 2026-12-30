/**
 * Left sidebar navigation tree with nested collapsible groups (using
 * `effect/ui/kit` `Collapsible`) and anchor links.
 *
 * @since 0.1.0
 */
import type { View } from "effect/ui"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Collapsible } from "effect/ui/kit"
import { Schema } from "effect"
import type { ConfigAnchor } from "../domain/config.ts"
import {
  hasVisibleSidebarEntries,
  isNavGroup,
  isNavPage,
  isVisibleNavPage,
  normalizePathname
} from "../domain/navigation.ts"
import type { NavGroup, NavPage } from "../domain/navigation.ts"
import { docLink } from "../internal/helpers.ts"

const CollapsibleGroupProps = Schema.Struct({
  label: Schema.String,
  defaultOpen: Schema.Boolean,
  tag: Schema.optional(Schema.String)
})

const CollapsibleGroupMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean }
})

const SidebarCollapsibleGroup = Html.component({
  name: "HolocronSidebarGroup",
  props: CollapsibleGroupProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: CollapsibleGroupMessage,
  slots: ["content"]
}).make({
  init: ({ props }) => ({ open: props.defaultOpen }),
  onPropsChange: (props, previous) =>
    props.defaultOpen && !previous.defaultOpen
      ? CollapsibleGroupMessage.Toggled({ open: true })
      : undefined,
  update: {
    Toggled: (_, { open }) => ({ open })
  },
  view: (h, model) => {
    const props = h.props
    return Collapsible(h, {
      props: { open: model.open },
      onEmit: {
        Toggled: ({ open }) => CollapsibleGroupMessage.Toggled({ open }),
        Settled: () => undefined
      },
      view: (c) =>
        c
          .root(h.div.class("hc-nav-subgroup"))
          .children(
            c
              .trigger(h.button.class("hc-nav-subgroup-trigger"))
              .children(
                h.span.class("hc-nav-subgroup-label").children(props.label),
                props.tag !== undefined
                  ? h.span.class("hc-nav-tag").children(props.tag)
                  : undefined,
                h.span.class("hc-nav-chevron").attr("aria-hidden", "true").children("▸")
              ),
            c.panel(h.div.class("hc-nav-subgroup-panel"))?.children(h.slots.content)
          )
    })
  }
})

const groupContainsHref = (group: NavGroup, pathname: string): boolean => {
  if (group.rootPage?.href === pathname) {
    return true
  }
  for (const entry of group.pages) {
    if (isNavPage(entry) && entry.href === pathname) {
      return true
    }
    if (isNavGroup(entry) && groupContainsHref(entry, pathname)) {
      return true
    }
  }
  return false
}

const renderPageLink = <Msg>(
  h: Html.H<Msg>,
  page: NavPage,
  currentPath: string,
  basePath?: string,
  onNavigate?: (href: string) => Msg
): View.Content<Msg> =>
  docLink(h, {
    key: page.href,
    href: page.href,
    className: "hc-nav-link",
    active: page.href === currentPath,
    ariaCurrent: "page",
    basePath,
    onNavigate
  }).children(
    h.span.class("hc-nav-link-text").children(page.frontmatter.sidebarTitle ?? page.title),
    page.frontmatter.tag !== undefined
      ? h.span.class("hc-nav-tag").children(page.frontmatter.tag)
      : undefined,
    page.frontmatter.deprecated === true
      ? h.span.class("hc-nav-tag hc-nav-tag-deprecated").children("deprecated")
      : undefined
  )

const renderGroupEntries = <Msg>(
  h: Html.H<Msg>,
  group: NavGroup,
  currentPath: string,
  pathPrefix: string,
  basePath?: string,
  onNavigate?: (href: string) => Msg
): View.Content<Msg> =>
  h.ul.class("hc-nav-list").children(
    group.pages.map((entry, idx) => {
      if (isNavPage(entry)) {
        if (!isVisibleNavPage(entry)) {
          return undefined
        }
        return h.li
          .key(`${entry.href}-${idx}`)
          .class("hc-nav-item")
          .children(renderPageLink(h, entry, currentPath, basePath, onNavigate))
      }
      if (!hasVisibleSidebarEntries(entry)) {
        return undefined
      }
      const containsActive = groupContainsHref(entry, currentPath)
      const defaultOpen = entry.expanded === true || containsActive
      const nextPrefix = `${pathPrefix}.${idx}`
      return h.li
        .key(`${entry.group}-${idx}`)
        .class("hc-nav-item")
        .children(
          SidebarCollapsibleGroup(h, {
            key: `subgroup-${nextPrefix}-${entry.group}`,
            props: {
              label: entry.group,
              defaultOpen,
              ...(entry.tag !== undefined ? { tag: entry.tag } : null)
            },
            slots: {
              content: renderGroupEntries(h, entry, currentPath, nextPrefix, basePath, onNavigate)
            }
          })
        )
    })
  )

/**
 * Render the editorial left sidebar navigation tree.
 *
 * @since 0.1.0
 * @category views
 */
export const sideNavView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly groups: ReadonlyArray<NavGroup>
    readonly anchors?: ReadonlyArray<ConfigAnchor> | undefined
    readonly pathname: string
    readonly basePath?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  const currentPath = normalizePathname(options.pathname)
  const visibleGroups = options.groups.filter(hasVisibleSidebarEntries)
  const visibleAnchors = (options.anchors ?? []).filter((a) => a.hidden !== true)

  return h.nav
    .class("hc-sidenav")
    .attr("aria-label", "Documentation navigation")
    .children(
      visibleAnchors.length > 0
        ? h.div.class("hc-nav-anchors").children(
            visibleAnchors.map((anchor, idx) =>
              docLink(h, {
                key: `${anchor.href}-${idx}`,
                href: anchor.href,
                className: "hc-nav-anchor",
                basePath: options.basePath,
                onNavigate: options.onNavigate
              }).children(anchor.anchor)
            )
          )
        : undefined,
      visibleGroups.map((group, idx) =>
        h.div
          .key(`${group.group}-${idx}`)
          .class("hc-nav-group")
          .children(
            h.div
              .class("hc-nav-group-header")
              .children(
                group.rootPage !== undefined && isVisibleNavPage(group.rootPage)
                  ? renderPageLink(
                      h,
                      group.rootPage,
                      currentPath,
                      options.basePath,
                      options.onNavigate
                    )
                  : h.span.class("hc-nav-group-title").children(group.group),
                group.tag !== undefined ? h.span.class("hc-nav-tag").children(group.tag) : undefined
              ),
            renderGroupEntries(
              h,
              group,
              currentPath,
              String(idx),
              options.basePath,
              options.onNavigate
            )
          )
      )
    )
}
