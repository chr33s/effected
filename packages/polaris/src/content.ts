/**
 * Typography, media and visuals: `s-heading`, `s-text`, `s-paragraph`,
 * `s-chip`, `s-icon`, `s-avatar`, `s-thumbnail` and `s-image`.
 */
import { Match } from "effect"
import type { Html } from "effect/ui/html"
import { Avatar as KitAvatar } from "effect/ui/kit"
import type { IconType } from "./icons.ts"
import { cx, host, icon, slot } from "./internal.ts"
import type { Content } from "./internal.ts"

export type TextTone = "auto" | "neutral" | "info" | "success" | "caution" | "warning" | "critical"

/** `<s-heading>`: an `<h2>`, as Polaris draws it outside a section. */
export const Heading = <M>(
  h: Html.H<M>,
  options: { readonly fontSize?: "small" | "base" | "large" | undefined },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "heading", { fontSize: options.fontSize }).children(
    h.h2
      .class(cx("heading", options.fontSize !== undefined && `size-${options.fontSize}`))
      .children(slot(h, ...children))
  )

export interface TextOptions {
  readonly type?: "generic" | "strong" | "address" | "redundant" | undefined
  readonly tone?: TextTone | undefined
  readonly color?: "base" | "subdued" | undefined
}

/** `<s-text>`: a `<span>`, `<strong>`, `<address>` or `<s>` by `type`. */
export const Text = <M>(
  h: Html.H<M>,
  options: TextOptions,
  ...children: ReadonlyArray<Content<M>>
) => {
  const className = cx(
    "text",
    `tone-${options.tone ?? "auto"}`,
    `color-${options.color ?? "base"}`,
    "font-variant-numeric-auto"
  )
  const element = Match.value(options.type).pipe(
    Match.when("strong", () => h.strong),
    Match.when("address", () => h.address),
    Match.when("redundant", () => h.s),
    Match.orElse(() => h.span)
  )
  return host(h, "text", { type: options.type, tone: options.tone, color: options.color }).children(
    element.class(className).children(slot(h, ...children))
  )
}

/** `<s-paragraph>`. */
export const Paragraph = <M>(
  h: Html.H<M>,
  options: {
    readonly tone?: TextTone | undefined
    readonly color?: "base" | "subdued" | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "paragraph", { tone: options.tone, color: options.color }).children(
    h.p
      .class(
        cx(
          "paragraph",
          `color-${options.color ?? "base"}`,
          `tone-${options.tone ?? "auto"}`,
          "font-variant-numeric-auto"
        )
      )
      .children(slot(h, ...children))
  )

/** `<s-chip>`. */
export const Chip = <M>(
  h: Html.H<M>,
  options: { readonly color?: "base" | "strong" | undefined; readonly icon?: IconType | undefined },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "chip", { color: options.color }).children(
    h.span
      .class(cx("chip", `color-${options.color ?? "base"}`, "admin-next", "admin-next-light"))
      .children(
        options.icon !== undefined &&
          icon(h, { type: options.icon, size: "small", hostAttributes: { size: "small" } }),
        h.span.class("content").children(slot(h, ...children))
      )
  )

/** `<s-icon>`. */
export const Icon = <M>(
  h: Html.H<M>,
  options: {
    readonly type: IconType
    readonly tone?: TextTone | undefined
    readonly size?: "base" | "small" | undefined
    readonly color?: "base" | "subdued" | undefined
  }
) =>
  icon(h, {
    type: options.type,
    tone: options.tone,
    size: options.size,
    color: options.color,
    hostAttributes: { tone: options.tone, size: options.size, color: options.color }
  })

const avatarColors = ["one", "two", "three", "four", "five", "six", "seven"] as const

/** Polaris picks an avatar's color from its `alt`: the XOR of its char codes. */
export const avatarColor = (alt: string): (typeof avatarColors)[number] => {
  let hash = 0
  for (const char of alt) {
    hash ^= char.charCodeAt(0)
  }
  return avatarColors[hash % avatarColors.length] ?? "one"
}

const person = <M>(h: Html.H<M>, alt: string) =>
  h.svg
    .attrs({ role: "img", viewBox: "0 0 40 40", "aria-label": alt })
    .class("svg")
    .children(
      h.path.attrs({
        fill: "none",
        d: "M25.5 13.5C25.5 16.5376 23.0376 19 20 19C16.9624 19 14.5 16.5376 14.5 13.5C14.5 10.4624 16.9624 8 20 8C23.0376 8 25.5 10.4624 25.5 13.5Z",
        stroke: "currentColor",
        "stroke-width": "2.5"
      }),
      h.path.attrs({
        fill: "none",
        d: "M10.3433 29.682L9.47 31.254C9.03481 32.0373 9.60125 33 10.4974 33H29.5026C30.3988 33 30.9652 32.0373 30.53 31.254L29.6567 29.682C27.7084 26.175 24.0119 24 20 24C15.9882 24 12.2916 26.175 10.3433 29.682Z",
        stroke: "currentColor",
        "stroke-width": "2.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    )

const initials = <M>(h: Html.H<M>, text: string, alt: string) =>
  h.span.class("initials").children(
    h.svg
      .attrs({ role: "img", viewBox: "0 0 40 40", "aria-label": alt })
      .class("svg")
      .children(
        h.svgText.class("text").attrs({ x: "50%", y: "50%", fill: "currentColor" }).children(text)
      )
  )

/**
 * `<s-avatar>`: the kit's `Avatar`, which shows the image once it loads and
 * the initials, or a person, until then.
 */
export const Avatar = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly alt: string
    readonly initials?: string | undefined
    readonly src?: string | undefined
    readonly size?: "small" | "small-200" | "base" | "large" | "large-200" | undefined
  }
) => {
  const fallback =
    options.initials !== undefined && options.initials !== ""
      ? initials(h, options.initials, options.alt)
      : person(h, options.alt)
  const className = cx(
    "avatar",
    `color-${avatarColor(options.alt)}`,
    `size-${options.size ?? "base"}`
  )
  return host(h, "avatar", {
    initials: options.initials,
    size: options.size,
    alt: options.alt,
    src: options.src
  }).children(
    options.src === undefined
      ? h.span.class(className).children(h.img.attr("alt", options.alt).class("hidden"), fallback)
      : KitAvatar(h, {
          key: options.key,
          props: { src: options.src },
          view: (avatar) =>
            avatar
              .root(h.span.class(className))
              .children(
                avatar.image(h.img.attr("alt", options.alt)),
                avatar.fallback(h.span.style({ display: "contents" }))?.children(fallback)
              )
        })
  )
}

/** `<s-thumbnail>`: the image, or Polaris's empty placeholder without `src`. */
export const Thumbnail = <M>(
  h: Html.H<M>,
  options: {
    readonly alt: string
    readonly src?: string | undefined
    readonly size?: "small-200" | "small" | "base" | "large" | "large-100" | undefined
  }
) =>
  host(h, "thumbnail", { size: options.size, alt: options.alt, src: options.src }).children(
    h.div
      .class(cx("thumbnail", `size-${options.size ?? "base"}`))
      .children(
        options.src === undefined
          ? h.div
              .class("thumbnail-empty")
              .children(
                icon(h, { type: "image", color: "subdued", hostAttributes: { color: "subdued" } })
              )
          : host(h, "image").children(h.img.attr("src", options.src).attr("alt", options.alt))
      )
  )
