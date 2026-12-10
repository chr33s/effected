import { Context, Effect, Layer } from "effect"
import type { CatalogError, Gender } from "../domain/schema.ts"
import type { FbteeRuntime } from "../runtime/fbtee.ts"
import { createTranslations } from "../runtime/registry.ts"
import { decodeLocale, loadTranslations } from "./Catalogs.ts"
import type { Catalogs } from "./Catalogs.ts"
import { I18nConfig } from "./I18nConfig.ts"

/**
 * The translator for Effect code outside a view. In components, read
 * `LocaleKey` instead: the locale can change while the component lives, and
 * this is fixed when its Layer builds.
 */
export class I18n extends Context.Service<I18n, FbteeRuntime>()(
  "@chr33s/effected-i18n/services/I18n"
) {
  /** The translator for `I18nConfig.sourceLocale`, with no catalogs loaded. */
  static readonly layerSource: Layer.Layer<I18n> = Layer.effect(
    I18n,
    Effect.gen(function* () {
      const config = yield* I18nConfig
      return createTranslations(config.sourceLocale, [], new Map(), config).runtime("unknown")
    })
  )

  /** Loads `locale`'s catalogs and provides the translator. Views aren't affected: run `preload` for those. */
  static layer(options: {
    readonly locale: string
    readonly gender?: Gender | undefined
  }): Layer.Layer<I18n, CatalogError, Catalogs> {
    return Layer.effect(
      I18n,
      decodeLocale(options.locale).pipe(
        Effect.flatMap(loadTranslations),
        Effect.map((translations) => translations.runtime(options.gender ?? "unknown"))
      )
    )
  }
}
