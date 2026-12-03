import { Context, Effect, Layer } from "effect"
import type { Gender } from "../domain/schema.ts"
import type { FbteeRuntime } from "../runtime/fbtee.ts"
import { runtime } from "../runtime/registry.ts"
import { preload } from "./Catalogs.ts"

/**
 * The translator for Effect code outside a view: a Command body that builds
 * a toast, an email, a server response or a `head` title.
 *
 * ```ts
 * const { fbs }: FbteeRuntime = yield* I18n
 * ```
 *
 * In components, read `LocaleKey` instead: the locale can change while the
 * component lives, and this service is fixed when its Layer builds.
 */
export class I18n extends Context.Service<I18n, FbteeRuntime>()("i18n/I18n") {
  /** Preloads the catalogs, then provides the translator. Needs `Catalogs` (e.g. `Catalogs.layerConfigured`). */
  static layer(options: { readonly locale: string; readonly gender?: Gender }) {
    return Layer.effect(
      I18n,
      preload(options.locale).pipe(
        // Resolved when the Layer builds, so it sees the `configure` in force then.
        Effect.flatMap(() =>
          Effect.sync(() =>
            runtime({ locale: options.locale, gender: options.gender ?? "unknown" })
          )
        )
      )
    )
  }

  /** The source-locale translator, with no catalogs. For tests. */
  static readonly layerSource: Layer.Layer<I18n> = Layer.sync(I18n, () => runtime())
}
