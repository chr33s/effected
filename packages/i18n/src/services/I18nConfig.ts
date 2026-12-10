import { Context, Effect, Layer, Schema } from "effect"
import { DefaultSourceLocale, LocaleTag } from "../domain/schema.ts"
import type { MissingTranslation } from "../runtime/fbtee.ts"
import type { FallbackLocales } from "../runtime/locale.ts"

export interface I18nSettings {
  /** Language of the inline source strings. Defaults to `en-US`. */
  readonly sourceLocale: LocaleTag
  readonly fallbackLocales?: FallbackLocales | undefined
  /** Called once per runtime for each message a locale's catalogs lack. */
  readonly onMissingTranslation?: ((missing: MissingTranslation) => void) | undefined
}

/** What `I18nConfig.layer` takes: tags as plain strings, decoded when the Layer builds. */
export interface I18nConfigOptions {
  readonly sourceLocale?: string | undefined
  readonly fallbackLocales?:
    | ReadonlyArray<string>
    | Readonly<Record<string, ReadonlyArray<string>>>
    | undefined
  readonly onMissingTranslation?: ((missing: MissingTranslation) => void) | undefined
}

const Options = Schema.Struct({
  sourceLocale: Schema.optional(LocaleTag),
  fallbackLocales: Schema.optional(
    Schema.Union([
      Schema.Array(LocaleTag),
      // `default` is itself a well-formed tag, so it survives as a key.
      Schema.Record(LocaleTag, Schema.Array(LocaleTag))
    ])
  )
})
const decodeOptions = Schema.decodeUnknownEffect(Options)

/**
 * How locales resolve. Defaults to `en-US`, no fallbacks, no hook.
 * `preload`, `I18n.layer` and `LocaleProvider` read it where they run.
 */
export class I18nConfig extends Context.Reference<I18nSettings>(
  "@chr33s/effected-i18n/services/I18nConfig",
  { defaultValue: () => ({ sourceLocale: DefaultSourceLocale }) }
) {
  /** An invalid tag is a defect: it's a bug in the app's config. */
  static layer(options: I18nConfigOptions): Layer.Layer<never> {
    return Layer.effect(
      I18nConfig,
      decodeOptions(options).pipe(
        Effect.map(({ sourceLocale = DefaultSourceLocale, fallbackLocales }): I18nSettings => ({
          sourceLocale,
          fallbackLocales,
          onMissingTranslation: options.onMissingTranslation
        })),
        Effect.orDie
      )
    )
  }
}
