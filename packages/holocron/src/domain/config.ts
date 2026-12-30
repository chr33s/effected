/**
 * Mintlify- and Holocron-compatible `docs.json` / `docs.jsonc` configuration
 * schemas, JSONC parsing, and normalization.
 *
 * Unknown Mintlify fields are preserved/ignored gracefully so existing
 * `docs.json` files drop in without validation errors.
 *
 * @since 0.1.0
 */
import { Jsonc } from "@chr33s/effected-jsonc"
import { Effect, Option, Schema } from "effect"
import { RedirectRule, normalizeRedirects } from "./redirects.ts"

/**
 * Error raised when a Holocron config file cannot be parsed or decoded.
 *
 * @since 0.1.0
 * @category errors
 */
export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("@chr33s/effected-holocron/ConfigError", {
  message: Schema.String,
  source: Schema.optional(Schema.String)
}) {}

/**
 * Structured or string icon reference.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigIcon = Schema.Union([
  Schema.String,
  Schema.Struct({
    name: Schema.String,
    library: Schema.optional(Schema.Literals(["lucide", "fontawesome"])),
    style: Schema.optional(Schema.String)
  })
])

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigIcon = typeof ConfigIcon.Type

/**
 * Persistent top-bar / sidebar anchor link.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigAnchor = Schema.Struct({
  anchor: Schema.String,
  href: Schema.String,
  icon: Schema.optional(ConfigIcon),
  color: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigAnchor = typeof ConfigAnchor.Type

/**
 * Recursive sidebar group containing page slugs and/or nested groups.
 *
 * @since 0.1.0
 * @category models
 */
export interface ConfigNavGroup {
  readonly group: string
  readonly pages: ReadonlyArray<string | ConfigNavGroup>
  readonly icon?: ConfigIcon | undefined
  readonly tag?: string | undefined
  readonly root?: string | undefined
  readonly expanded?: boolean | undefined
  readonly hidden?: boolean | undefined
}

/**
 * Recursive schema for `ConfigNavGroup`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigNavGroup: Schema.Codec<ConfigNavGroup> = Schema.Struct({
  group: Schema.String,
  pages: Schema.Array(Schema.Union([Schema.String, Schema.suspend(() => ConfigNavGroup)])),
  icon: Schema.optional(ConfigIcon),
  tag: Schema.optional(Schema.String),
  root: Schema.optional(Schema.String),
  expanded: Schema.optional(Schema.Boolean),
  hidden: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigNavPageEntry = string | ConfigNavGroup

/**
 * Normalized navigation tab.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigNavTab = Schema.Struct({
  tab: Schema.String,
  icon: Schema.optional(ConfigIcon),
  hidden: Schema.optional(Schema.Boolean),
  align: Schema.optional(Schema.Literals(["left", "right"])),
  href: Schema.optional(Schema.String),
  groups: Schema.Array(ConfigNavGroup)
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigNavTab = typeof ConfigNavTab.Type

/**
 * Normalized version switcher entry.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigVersionItem = Schema.Struct({
  version: Schema.String,
  lang: Schema.optional(Schema.String),
  default: Schema.optional(Schema.Boolean),
  tag: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean),
  navigation: Schema.Struct({
    tabs: Schema.Array(ConfigNavTab),
    anchors: Schema.Array(ConfigAnchor)
  })
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigVersionItem = typeof ConfigVersionItem.Type

/**
 * Normalized dropdown switcher entry.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigDropdownItem = Schema.Struct({
  dropdown: Schema.String,
  icon: Schema.optional(ConfigIcon),
  iconColor: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.Boolean),
  href: Schema.optional(Schema.String),
  navigation: Schema.optional(
    Schema.Struct({
      tabs: Schema.Array(ConfigNavTab),
      anchors: Schema.Array(ConfigAnchor)
    })
  )
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigDropdownItem = typeof ConfigDropdownItem.Type

/**
 * Normalized navbar link (used for both `navbar.links` and `navbar.primary`).
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigNavbarLink = Schema.Struct({
  label: Schema.String,
  href: Schema.String,
  type: Schema.optional(Schema.String),
  icon: Schema.optional(ConfigIcon)
})

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigNavbarLink = typeof ConfigNavbarLink.Type

/**
 * Normalized navbar primary CTA.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ConfigNavbarPrimary = ConfigNavbarLink

/**
 * @since 0.1.0
 * @category models
 */
export type ConfigNavbarPrimary = ConfigNavbarLink

/**
 * Footer link item.
 *
 * @since 0.1.0
 * @category schemas
 */
export const FooterLinkItem = Schema.Struct({
  label: Schema.String,
  href: Schema.String
})

/**
 * @since 0.1.0
 * @category models
 */
export type FooterLinkItem = typeof FooterLinkItem.Type

/**
 * Footer link column.
 *
 * @since 0.1.0
 * @category schemas
 */
export const FooterLinkColumn = Schema.Struct({
  header: Schema.optional(Schema.String),
  items: Schema.Array(FooterLinkItem)
})

/**
 * @since 0.1.0
 * @category models
 */
export type FooterLinkColumn = typeof FooterLinkColumn.Type

/**
 * Appearance settings.
 *
 * @since 0.1.0
 * @category schemas
 */
export const AppearanceConfig = Schema.Struct({
  default: Schema.Literals(["system", "light", "dark"]),
  strict: Schema.Boolean
})

/**
 * @since 0.1.0
 * @category models
 */
export type AppearanceConfig = typeof AppearanceConfig.Type

/**
 * Color palette settings.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ColorsConfig = Schema.Struct({
  primary: Schema.String,
  light: Schema.optional(Schema.String),
  dark: Schema.optional(Schema.String),
  background: Schema.optional(
    Schema.Struct({
      light: Schema.optional(Schema.String),
      dark: Schema.optional(Schema.String)
    })
  )
})

/**
 * @since 0.1.0
 * @category models
 */
export type ColorsConfig = typeof ColorsConfig.Type

/**
 * Top announcement banner settings.
 *
 * @since 0.1.0
 * @category schemas
 */
export const BannerConfig = Schema.Struct({
  content: Schema.String,
  dismissible: Schema.Boolean
})

/**
 * @since 0.1.0
 * @category models
 */
export type BannerConfig = typeof BannerConfig.Type

/**
 * SEO and OpenGraph configuration.
 *
 * @since 0.1.0
 * @category schemas
 */
export const SeoConfig = Schema.Struct({
  siteUrl: Schema.optional(Schema.String),
  indexing: Schema.Literals(["navigable", "all"]),
  ogImage: Schema.optional(Schema.String),
  twitterHandle: Schema.optional(Schema.String),
  metatags: Schema.Record(Schema.String, Schema.String)
})

/**
 * @since 0.1.0
 * @category models
 */
export type SeoConfig = typeof SeoConfig.Type

/**
 * Normalized Holocron site configuration.
 *
 * @since 0.1.0
 * @category schemas
 */
export const HolocronConfig = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  basePath: Schema.String,
  logo: Schema.Struct({
    light: Schema.optional(Schema.String),
    dark: Schema.optional(Schema.String),
    href: Schema.String,
    text: Schema.optional(Schema.String)
  }),
  favicon: Schema.optional(
    Schema.Struct({
      light: Schema.String,
      dark: Schema.String
    })
  ),
  colors: ColorsConfig,
  appearance: AppearanceConfig,
  banner: Schema.optional(BannerConfig),
  navbar: Schema.Struct({
    links: Schema.Array(ConfigNavbarLink),
    primary: Schema.optional(ConfigNavbarPrimary)
  }),
  navigation: Schema.Struct({
    tabs: Schema.Array(ConfigNavTab),
    anchors: Schema.Array(ConfigAnchor),
    versions: Schema.Array(ConfigVersionItem),
    dropdowns: Schema.Array(ConfigDropdownItem)
  }),
  footer: Schema.Struct({
    socials: Schema.Record(Schema.String, Schema.String),
    links: Schema.Array(FooterLinkColumn),
    poweredBy: Schema.optional(
      Schema.Struct({
        name: Schema.String,
        url: Schema.String
      })
    )
  }),
  redirects: Schema.Array(RedirectRule),
  search: Schema.Struct({
    enabled: Schema.Boolean,
    prompt: Schema.String
  }),
  seo: SeoConfig
})

/**
 * @since 0.1.0
 * @category models
 */
export type HolocronConfig = typeof HolocronConfig.Type

/* ── Normalization helpers ────────────────────────────────────────────── */

type RawJsonObject = Readonly<Record<string, Jsonc.Value>>

const isRecord = (value: unknown): value is RawJsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const asBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined

const normalizeIcon = (value: unknown): ConfigIcon | undefined => {
  if (typeof value === "string" && value.length > 0) {
    return value
  }
  if (isRecord(value)) {
    const name = asString(value["name"])
    if (name === undefined) {
      return undefined
    }
    const lib = value["library"]
    const style = asString(value["style"])
    return {
      name,
      ...(lib === "lucide" || lib === "fontawesome" ? { library: lib } : null),
      ...(style !== undefined ? { style } : null)
    }
  }
  return undefined
}

const normalizeGroup = (value: unknown): ConfigNavGroup | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const group = asString(value["group"])
  if (group === undefined) {
    return undefined
  }
  const rawPages = Array.isArray(value["pages"]) ? value["pages"] : []
  const pages: Array<ConfigNavPageEntry> = []
  for (const entry of rawPages) {
    if (typeof entry === "string" && entry.length > 0) {
      pages.push(entry)
    } else {
      const nested = normalizeGroup(entry)
      if (nested !== undefined) {
        pages.push(nested)
      }
    }
  }
  const icon = normalizeIcon(value["icon"])
  const tag = asString(value["tag"])
  const root = asString(value["root"])
  const expanded = asBool(value["expanded"])
  const hidden = asBool(value["hidden"])

  return {
    group,
    pages,
    ...(icon !== undefined ? { icon } : null),
    ...(tag !== undefined ? { tag } : null),
    ...(root !== undefined ? { root } : null),
    ...(expanded !== undefined ? { expanded } : null),
    ...(hidden !== undefined ? { hidden } : null)
  }
}

const normalizeAnchor = (value: unknown): ConfigAnchor | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const anchor = asString(value["anchor"]) ?? asString(value["name"]) ?? asString(value["tab"])
  const href = asString(value["href"]) ?? asString(value["url"])
  if (anchor === undefined || href === undefined) {
    return undefined
  }
  const icon = normalizeIcon(value["icon"])
  const color = asString(value["color"])
  const hidden = asBool(value["hidden"])
  return {
    anchor,
    href,
    ...(icon !== undefined ? { icon } : null),
    ...(color !== undefined ? { color } : null),
    ...(hidden !== undefined ? { hidden } : null)
  }
}

const normalizeNavBlock = (
  raw: unknown
): {
  readonly tabs: ReadonlyArray<ConfigNavTab>
  readonly anchors: ReadonlyArray<ConfigAnchor>
} => {
  const tabs: Array<ConfigNavTab> = []
  const anchors: Array<ConfigAnchor> = []

  if (Array.isArray(raw)) {
    const groups: Array<ConfigNavGroup> = []
    for (const item of raw) {
      const g = normalizeGroup(item)
      if (g !== undefined) {
        groups.push(g)
      }
    }
    if (groups.length > 0) {
      tabs.push({ tab: "Documentation", groups })
    }
    return { tabs, anchors }
  }

  if (!isRecord(raw)) {
    return { tabs, anchors }
  }

  if (Array.isArray(raw["anchors"])) {
    for (const a of raw["anchors"]) {
      const anchor = normalizeAnchor(a)
      if (anchor !== undefined) {
        anchors.push(anchor)
      }
    }
  }

  if (Array.isArray(raw["tabs"])) {
    for (const t of raw["tabs"]) {
      if (!isRecord(t)) {
        continue
      }
      const tabName = asString(t["tab"])
      if (tabName === undefined) {
        continue
      }
      const href = asString(t["href"]) ?? asString(t["url"])
      const rawGroups = Array.isArray(t["groups"]) ? t["groups"] : []
      const rawPages = Array.isArray(t["pages"]) ? t["pages"] : []

      if (href !== undefined && rawGroups.length === 0 && rawPages.length === 0) {
        const anchor = normalizeAnchor({ ...t, anchor: tabName, href })
        if (anchor !== undefined) {
          anchors.push(anchor)
        }
        continue
      }

      const groups: Array<ConfigNavGroup> = []
      for (const g of rawGroups) {
        const ng = normalizeGroup(g)
        if (ng !== undefined) {
          groups.push(ng)
        }
      }
      if (rawPages.length > 0) {
        const synthetic = normalizeGroup({ group: tabName, pages: rawPages })
        if (synthetic !== undefined) {
          groups.push(synthetic)
        }
      }

      const icon = normalizeIcon(t["icon"])
      const hidden = asBool(t["hidden"])
      const align = t["align"] === "left" || t["align"] === "right" ? t["align"] : undefined

      tabs.push({
        tab: tabName,
        groups,
        ...(icon !== undefined ? { icon } : null),
        ...(hidden !== undefined ? { hidden } : null),
        ...(align !== undefined ? { align } : null),
        ...(href !== undefined ? { href } : null)
      })
    }
  } else if (Array.isArray(raw["groups"])) {
    const groups: Array<ConfigNavGroup> = []
    for (const g of raw["groups"]) {
      const ng = normalizeGroup(g)
      if (ng !== undefined) {
        groups.push(ng)
      }
    }
    if (groups.length > 0) {
      tabs.push({ tab: "Documentation", groups })
    }
  } else if (Array.isArray(raw["pages"])) {
    const g = normalizeGroup({ group: "Documentation", pages: raw["pages"] })
    if (g !== undefined) {
      tabs.push({ tab: "Documentation", groups: [g] })
    }
  }

  return { tabs, anchors }
}

const normalizeBasePath = (raw: unknown): Effect.Effect<string, ConfigError> => {
  const s = asString(raw)
  if (s === undefined) {
    return Effect.succeed("")
  }
  const collapsed = s.replaceAll("\\", "/").replaceAll(/\/+/g, "/")
  const trimmed = collapsed.replaceAll(/^\/+|\/+$/g, "")
  if (trimmed.length === 0) {
    return Effect.succeed("")
  }
  const segments = trimmed.split("/")
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return Effect.fail(
      new ConfigError({
        message: `Invalid basePath "${s}": path traversal segments ("." or "..") are not allowed`
      })
    )
  }
  return Effect.succeed(`/${trimmed}`)
}

/**
 * Normalize a raw Mintlify/Holocron JSON object into a `HolocronConfig`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const normalizeConfig = (raw: unknown): Effect.Effect<HolocronConfig, ConfigError> =>
  Effect.gen(function* () {
    if (!isRecord(raw)) {
      return yield* new ConfigError({ message: "Holocron config must be a JSON object" })
    }

    const name = asString(raw["name"]) ?? "Documentation"
    const description = asString(raw["description"])
    const basePath = yield* normalizeBasePath(raw["basePath"])

    // Logo
    const rawLogo = raw["logo"]
    let logo: HolocronConfig["logo"] = { href: basePath || "/", text: name }
    if (typeof rawLogo === "string" && rawLogo.length > 0) {
      logo = { light: rawLogo, dark: rawLogo, href: basePath || "/" }
    } else if (isRecord(rawLogo)) {
      const light = asString(rawLogo["light"])
      const dark = asString(rawLogo["dark"])
      const href = asString(rawLogo["href"]) ?? (basePath || "/")
      const text = asString(rawLogo["text"])
      logo = {
        href,
        ...(light !== undefined ? { light } : null),
        ...(dark !== undefined ? { dark } : null),
        ...(text !== undefined ? { text } : null)
      }
    }

    // Favicon
    const rawFavicon = raw["favicon"]
    let favicon: HolocronConfig["favicon"]
    if (typeof rawFavicon === "string" && rawFavicon.length > 0) {
      favicon = { light: rawFavicon, dark: rawFavicon }
    } else if (isRecord(rawFavicon)) {
      const light = asString(rawFavicon["light"])
      const dark = asString(rawFavicon["dark"])
      const resolvedLight = light ?? dark
      const resolvedDark = dark ?? light
      if (resolvedLight !== undefined && resolvedDark !== undefined) {
        favicon = { light: resolvedLight, dark: resolvedDark }
      }
    }

    // Colors
    const rawColors = isRecord(raw["colors"]) ? raw["colors"] : {}
    const rawPrimary = rawColors["primary"]
    let primary = "#0284c7"
    let lightColor = asString(rawColors["light"])
    let darkColor = asString(rawColors["dark"])
    if (typeof rawPrimary === "string" && rawPrimary.length > 0) {
      primary = rawPrimary
    } else if (isRecord(rawPrimary)) {
      const pLight = asString(rawPrimary["light"])
      const pDark = asString(rawPrimary["dark"])
      primary = pLight ?? pDark ?? "#0284c7"
      // Theme-keyed `{ light, dark }` maps `dark` -> Mintlify's `light` (dark-mode accent)
      // and `light` -> Mintlify's `dark` (light-mode accent).
      if (lightColor === undefined && pDark !== undefined) {
        lightColor = pDark
      }
      if (darkColor === undefined && pLight !== undefined) {
        darkColor = pLight
      }
    }
    const rawBg = isRecord(rawColors["background"]) ? rawColors["background"] : undefined
    const bgLight = rawBg !== undefined ? asString(rawBg["light"]) : undefined
    const bgDark = rawBg !== undefined ? asString(rawBg["dark"]) : undefined
    const colors: ColorsConfig = {
      primary,
      ...(lightColor !== undefined ? { light: lightColor } : null),
      ...(darkColor !== undefined ? { dark: darkColor } : null),
      ...(bgLight !== undefined || bgDark !== undefined
        ? {
            background: {
              ...(bgLight !== undefined ? { light: bgLight } : null),
              ...(bgDark !== undefined ? { dark: bgDark } : null)
            }
          }
        : null)
    }

    // Appearance
    const rawApp = isRecord(raw["appearance"]) ? raw["appearance"] : {}
    const defaultTheme =
      rawApp["default"] === "light" ||
      rawApp["default"] === "dark" ||
      rawApp["default"] === "system"
        ? rawApp["default"]
        : "system"
    const appearance: AppearanceConfig = {
      default: defaultTheme,
      strict: rawApp["strict"] === true
    }

    // Banner
    let banner: BannerConfig | undefined
    if (isRecord(raw["banner"])) {
      const content = asString(raw["banner"]["content"])
      if (content !== undefined) {
        banner = {
          content,
          dismissible: raw["banner"]["dismissible"] !== false
        }
      }
    }

    // Navbar
    const rawNavbar = isRecord(raw["navbar"]) ? raw["navbar"] : {}
    const navbarLinks: Array<ConfigNavbarLink> = []
    if (Array.isArray(rawNavbar["links"])) {
      for (const link of rawNavbar["links"]) {
        if (!isRecord(link)) {
          continue
        }
        const href = asString(link["href"]) ?? asString(link["url"])
        const type = asString(link["type"])
        const label = asString(link["label"]) ?? type
        if (label === undefined || href === undefined) {
          continue
        }
        const icon = normalizeIcon(link["icon"])
        navbarLinks.push({
          label,
          href,
          ...(type !== undefined ? { type } : null),
          ...(icon !== undefined ? { icon } : null)
        })
      }
    }

    let navbarPrimary: ConfigNavbarPrimary | undefined
    if (isRecord(rawNavbar["primary"])) {
      const p = rawNavbar["primary"]
      const href = asString(p["href"]) ?? asString(p["url"])
      const type = asString(p["type"])
      const label = asString(p["label"]) ?? (type === "github" ? "GitHub" : type)
      if (label !== undefined && href !== undefined) {
        const icon = normalizeIcon(p["icon"])
        navbarPrimary = {
          label,
          href,
          ...(type !== undefined ? { type } : null),
          ...(icon !== undefined ? { icon } : null)
        }
      }
    }

    // Navigation (tabs, anchors, versions, dropdowns)
    const rawNav = raw["navigation"]
    const baseNav = normalizeNavBlock(rawNav)
    const versions: Array<ConfigVersionItem> = []
    const dropdowns: Array<ConfigDropdownItem> = []

    if (isRecord(rawNav) && Array.isArray(rawNav["versions"])) {
      for (const v of rawNav["versions"]) {
        if (!isRecord(v)) {
          continue
        }
        const version = asString(v["version"])
        if (version === undefined) {
          continue
        }
        const vNav = normalizeNavBlock(v)
        const lang = asString(v["lang"])
        const isDefault = asBool(v["default"])
        const tag = asString(v["tag"])
        const hidden = asBool(v["hidden"])
        versions.push({
          version,
          navigation: vNav,
          ...(lang !== undefined ? { lang } : null),
          ...(isDefault !== undefined ? { default: isDefault } : null),
          ...(tag !== undefined ? { tag } : null),
          ...(hidden !== undefined ? { hidden } : null)
        })
      }
    }

    if (isRecord(rawNav) && Array.isArray(rawNav["dropdowns"])) {
      for (const d of rawNav["dropdowns"]) {
        if (!isRecord(d)) {
          continue
        }
        const dropdown = asString(d["dropdown"])
        if (dropdown === undefined) {
          continue
        }
        const href = asString(d["href"])
        const icon = normalizeIcon(d["icon"])
        const iconColor = asString(d["iconColor"])
        const hidden = asBool(d["hidden"])
        const dNav = normalizeNavBlock(d)
        dropdowns.push({
          dropdown,
          ...(icon !== undefined ? { icon } : null),
          ...(iconColor !== undefined ? { iconColor } : null),
          ...(hidden !== undefined ? { hidden } : null),
          ...(href !== undefined ? { href } : null),
          ...(dNav.tabs.length > 0 || dNav.anchors.length > 0 ? { navigation: dNav } : null)
        })
      }
    }

    // If top-level tabs are empty and versions or dropdowns exist, lift the
    // default visible version's (or first visible dropdown's) tabs.
    // A hidden version/dropdown is never lifted: its pages would become public navigation.
    const visibleVersions = versions.filter((v) => v.hidden !== true)
    const liftedVersion = visibleVersions.find((v) => v.default === true) ?? visibleVersions[0]
    const visibleDropdowns = dropdowns.filter((d) => d.hidden !== true)
    const liftedDropdown = visibleDropdowns.find((d) => d.navigation !== undefined)
    const effectiveTabs =
      baseNav.tabs.length > 0
        ? baseNav.tabs
        : (liftedVersion?.navigation.tabs ?? liftedDropdown?.navigation?.tabs ?? [])
    const effectiveAnchors =
      baseNav.anchors.length > 0
        ? baseNav.anchors
        : (liftedVersion?.navigation.anchors ?? liftedDropdown?.navigation?.anchors ?? [])

    // Footer
    const rawFooter = isRecord(raw["footer"]) ? raw["footer"] : {}
    const socials: Record<string, string> = {}
    if (isRecord(rawFooter["socials"])) {
      for (const [k, v] of Object.entries(rawFooter["socials"])) {
        if (
          k !== "__proto__" &&
          k !== "constructor" &&
          k !== "prototype" &&
          typeof v === "string" &&
          v.length > 0
        ) {
          socials[k] = v
        }
      }
    }
    const footerLinks: Array<FooterLinkColumn> = []
    if (Array.isArray(rawFooter["links"])) {
      for (const col of rawFooter["links"]) {
        if (!isRecord(col) || !Array.isArray(col["items"])) {
          continue
        }
        const items: Array<FooterLinkItem> = []
        for (const item of col["items"]) {
          if (!isRecord(item)) {
            continue
          }
          const label = asString(item["label"])
          const href = asString(item["href"]) ?? asString(item["url"])
          if (label !== undefined && href !== undefined) {
            items.push({ label, href })
          }
        }
        const header = asString(col["header"])
        footerLinks.push({
          ...(header !== undefined ? { header } : null),
          items
        })
      }
    }

    let poweredBy: { readonly name: string; readonly url: string } | undefined
    if (isRecord(rawFooter["poweredBy"])) {
      const pbName = asString(rawFooter["poweredBy"]["name"])
      const pbUrl = asString(rawFooter["poweredBy"]["url"])
      if (pbName !== undefined && pbUrl !== undefined) {
        poweredBy = { name: pbName, url: pbUrl }
      }
    }

    // Redirects
    const redirects: Array<RedirectRule> = []
    if (Array.isArray(raw["redirects"])) {
      for (const r of raw["redirects"]) {
        if (!isRecord(r)) {
          continue
        }
        const source = asString(r["source"])
        const destination = asString(r["destination"])
        if (source !== undefined && destination !== undefined) {
          const permanent = asBool(r["permanent"])
          redirects.push({
            source,
            destination,
            ...(permanent !== undefined ? { permanent } : null)
          })
        }
      }
    }

    // Search
    const rawSearch = isRecord(raw["search"]) ? raw["search"] : {}
    const search = {
      enabled: rawSearch["enabled"] !== false,
      prompt: asString(rawSearch["prompt"]) ?? "Search documentation..."
    }

    // SEO
    const rawSeo = isRecord(raw["seo"]) ? raw["seo"] : {}
    const metatags: Record<string, string> = {}
    if (isRecord(rawSeo["metatags"])) {
      for (const [k, v] of Object.entries(rawSeo["metatags"])) {
        if (
          k !== "__proto__" &&
          k !== "constructor" &&
          k !== "prototype" &&
          typeof v === "string" &&
          v.length > 0
        ) {
          metatags[k] = v
        }
      }
    }
    const siteUrl = asString(rawSeo["siteUrl"]) ?? asString(raw["siteUrl"])
    const ogImage = asString(rawSeo["ogImage"]) ?? metatags["og:image"]
    const twitterHandle = asString(rawSeo["twitterHandle"]) ?? metatags["twitter:site"]
    const seo: SeoConfig = {
      indexing: rawSeo["indexing"] === "all" ? "all" : "navigable",
      metatags,
      ...(siteUrl !== undefined ? { siteUrl: siteUrl.replace(/\/+$/, "") } : null),
      ...(ogImage !== undefined ? { ogImage } : null),
      ...(twitterHandle !== undefined ? { twitterHandle } : null)
    }

    return {
      name,
      ...(description !== undefined ? { description } : null),
      basePath,
      logo,
      ...(favicon !== undefined ? { favicon } : null),
      colors,
      appearance,
      ...(banner !== undefined ? { banner } : null),
      navbar: {
        links: navbarLinks,
        ...(navbarPrimary !== undefined ? { primary: navbarPrimary } : null)
      },
      navigation: {
        tabs: effectiveTabs,
        anchors: effectiveAnchors,
        versions,
        dropdowns
      },
      footer: {
        socials,
        links: footerLinks,
        ...(poweredBy !== undefined ? { poweredBy } : null)
      },
      redirects: normalizeRedirects(redirects),
      search,
      seo
    }
  })

/**
 * Parse a `docs.json` / `docs.jsonc` / `holocron.jsonc` string with JSONC
 * support (comments + trailing commas) and normalize into `HolocronConfig`.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseConfigSource = (
  source: string,
  filename?: string
): Effect.Effect<HolocronConfig, ConfigError> =>
  Jsonc.parse(source, { allowTrailingComma: true }).pipe(
    Effect.mapError(
      (err) =>
        new ConfigError({
          message: `Failed to parse config${filename !== undefined ? ` (${filename})` : ""}: ${err.message}`,
          ...(filename !== undefined ? { source: filename } : null)
        })
    ),
    Effect.flatMap(normalizeConfig)
  )

/**
 * Config filenames searched in priority order (matching Holocron).
 *
 * @since 0.1.0
 * @category constants
 */
export const CONFIG_FILENAMES = ["docs.json", "docs.jsonc", "holocron.jsonc"] as const

/**
 * Extract the first config filename present in a list of filenames.
 *
 * @since 0.1.0
 * @category utilities
 */
export const findConfigFilename = (
  entries: ReadonlyArray<string>
): Option.Option<(typeof CONFIG_FILENAMES)[number]> => {
  const set = new Set(entries)
  for (const name of CONFIG_FILENAMES) {
    if (set.has(name)) {
      return Option.some(name)
    }
  }
  return Option.none()
}
