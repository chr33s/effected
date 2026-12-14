/**
 * Feedback and status indicators: `s-badge`, `s-banner`, `s-spinner` and
 * `s-progress`.
 */
import type { Html } from "effect/ui/html"
import { Button as KitButton, Progress as KitProgress } from "effect/ui/kit"
import type { IconType } from "./icons.ts"
import { cx, host, icon, slot } from "./internal.ts"
import type { Content } from "./internal.ts"

export type Tone = "auto" | "neutral" | "info" | "success" | "caution" | "warning" | "critical"

/** `<s-badge>`. */
export const Badge = <M>(
  h: Html.H<M>,
  options: {
    readonly tone?: Tone | undefined
    readonly color?: "base" | "strong" | undefined
    readonly size?: "base" | "large" | "large-100" | undefined
    readonly icon?: IconType | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "badge", {
    tone: options.tone,
    color: options.color,
    size: options.size,
    icon: options.icon
  }).children(
    h.div
      .class(
        cx(
          "badge",
          `size-${options.size ?? "base"}`,
          `tone-${options.tone ?? "auto"}`,
          `color-${options.color ?? "base"}`,
          options.icon !== undefined && "with-icon",
          "admin-next",
          "admin-next-light"
        )
      )
      .children(
        options.icon !== undefined &&
          icon(h, { type: options.icon, size: "small", hostAttributes: { size: "small" } }),
        h.span.class("content").children(slot(h, ...children))
      )
  )

const bannerIcons: Readonly<Record<Tone, IconType>> = {
  auto: "info-filled",
  neutral: "info-filled",
  info: "info-filled",
  success: "check-circle-filled",
  caution: "alert-circle-filled",
  warning: "alert-circle-filled",
  critical: "alert-circle-filled"
}

/**
 * `<s-banner>`. With `onDismiss`, the banner draws its dismiss button and
 * sends the message on a press; the caller removes the banner.
 */
export const Banner = <M>(
  h: Html.H<M>,
  options: {
    readonly tone?: Exclude<Tone, "neutral" | "caution"> | undefined
    readonly heading?: Content<M> | undefined
    readonly onDismiss?: M | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const tone = options.tone ?? "auto"
  const hasHeading =
    options.heading !== undefined && options.heading !== null && options.heading !== ""
  return host(h, "banner", {
    tone: options.tone,
    dismissible: options.onDismiss !== undefined
  }).children(
    h.div
      .attr("role", tone === "critical" ? "alert" : "status")
      .class(
        cx(
          "banner",
          `tone-${tone}`,
          "in-section-or-modal",
          "admin-next",
          "admin-next-light",
          "admin-next-paint",
          hasHeading && "has-heading",
          children.length > 0 && "has-content"
        )
      )
      .children(
        h.div.class("body").children(
          h.div
            .class("content")
            .children(
              h.div
                .class("lead")
                .children(
                  h.div
                    .class("icon")
                    .children(icon(h, { type: bannerIcons[tone], host: "internal-icon" })),
                  hasHeading &&
                    h.div
                      .class("title")
                      .children(
                        host(h, "heading").children(
                          h.h2.class("heading").children(slot(h, options.heading))
                        )
                      )
                ),
              host(h, "paragraph").children(
                h.p
                  .class("paragraph color-base tone-auto font-variant-numeric-auto")
                  .children(slot(h, slot(h, ...children)))
              )
            ),
          options.onDismiss !== undefined &&
            h.div.class("dismiss").children(
              host(h, "button-context", { size: "small" }).children(
                slot(
                  h,
                  host(h, "button", { icon: "x", tone: "auto", variant: "tertiary" }).children(
                    KitButton(h, {
                      element: h.button
                        .attr("aria-label", "Dismiss")
                        .class("button admin-next size-small tone-auto variant-tertiary icon-only"),
                      onPress: options.onDismiss
                    }).children(
                      h.span.class("content").children(
                        icon(h, {
                          type: "x",
                          size: "small",
                          host: "internal-icon",
                          hostAttributes: { size: "small", tone: "auto" }
                        }),
                        h.span.class("text-wrapper").children(slot(h))
                      )
                    )
                  )
                )
              )
            )
        )
      )
  )
}

/** `<s-spinner>`. */
export const Spinner = <M>(
  h: Html.H<M>,
  options: {
    readonly size?: "base" | "large" | "large-100" | undefined
    readonly accessibilityLabel?: string | undefined
  } = {}
) => {
  const large = options.size === "large" || options.size === "large-100"
  const r = large ? "19" : "14"
  const strokeWidth = large ? "2" : "3"
  return host(h, "spinner", { size: options.size }).children(
    h.span
      .attr("role", "status")
      .attr("aria-label", options.accessibilityLabel)
      .class(cx("spinner", `size-${options.size ?? "base"}`))
      .children(
        h.svg
          .attrs({
            xmlns: "http://www.w3.org/2000/svg",
            viewBox: "0 0 44 44",
            fill: "none",
            "aria-hidden": "true"
          })
          .children(
            h.circle.class("bg-path").attrs({ r, "stroke-width": strokeWidth, cx: "22", cy: "22" }),
            h.circle
              .class("fg-path")
              .attrs({ pathLength: "10", r, "stroke-width": strokeWidth, cx: "22", cy: "22" })
          )
      )
  )
}

/** `<s-progress>`: the kit's `Progress`, with `value` from 0 to `max`. */
export const Progress = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly value: number | null
    readonly max?: number | undefined
    readonly tone?: "auto" | "critical" | undefined
    readonly accessibilityLabel?: string | undefined
  }
) =>
  host(h, "progress", { tone: options.tone }).children(
    KitProgress(h, {
      key: options.key,
      props: { value: options.value, max: options.max ?? 1 },
      view: (progress) =>
        progress
          .root(h.div.class(cx("progress", `tone-${options.tone ?? "auto"}`, "admin-next-light")))
          .attr("aria-label", options.accessibilityLabel)
          .children(
            h.div.class("indicator").style({
              "--s-progress-indicator-inline-size": `${
                options.value === null
                  ? 0
                  : Math.min(100, (options.value / (options.max ?? 1)) * 100)
              }%`
            })
          )
    })
  )
