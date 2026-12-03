import { Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { Gender, LocaleState } from "../domain/schema.ts"
import { canonicalLocale, localeHierarchy } from "../runtime/locale.ts"
import { hasCatalog, sourceLocale } from "../runtime/registry.ts"
import { preloadConfigured } from "../services/Catalogs.ts"

export const LocaleProviderProps = Schema.Struct({
  /** Seed: read once in `init`. Negotiate it from a cookie, the URL or `Accept-Language`. */
  initialLocale: Schema.optional(Schema.String),
  initialGender: Schema.optional(Gender)
})
export type LocaleProviderProps = typeof LocaleProviderProps.Type

export const LocaleProviderModel = LocaleState
export type LocaleProviderModel = typeof LocaleProviderModel.Type

export const LocaleProviderMessage = UiSchema.TaggedEnum({
  RequestedLocale: { locale: Schema.String },
  RequestedGender: { gender: Gender },
  LoadedCatalog: { locale: Schema.String },
  FailedLoadingCatalog: { locale: Schema.String }
})
export type LocaleProviderMessage = typeof LocaleProviderMessage.Type

export const LocaleProviderEvents = UiSchema.TaggedEnum({
  /** The locale now showing. Persist it (cookie, URL, profile) here. */
  Switched: { locale: Schema.String },
  /** A requested locale's catalog failed to load; the old locale stays. */
  Failed: { locale: Schema.String }
})
export type LocaleProviderEvents = typeof LocaleProviderEvents.Type

/**
 * The owner identity readers name in `reads`, without importing the
 * provider. Library components (e.g. a kit's dialog close label) read it
 * with `optional: true` and fall back to the source locale.
 *
 * ```ts
 * reads: { locale: LocaleKey }
 * // view
 * const { fbs, fbt }: FbteeRuntime<MyMessage> = runtime(h.reads.locale)
 * // update
 * $.send(LocaleKey, LocaleProviderMessage.RequestedLocale({ locale: "de-DE" }))
 * ```
 */
export const LocaleKey = Component.sharedKey({
  name: "LocaleProvider",
  schema: LocaleState,
  message: LocaleProviderMessage,
  receives: ["RequestedLocale", "RequestedGender"]
})

const loadCatalog = (locale: string) =>
  preloadConfigured(locale).pipe(
    Effect.match({
      onSuccess: () => LocaleProviderMessage.LoadedCatalog({ locale }),
      onFailure: () => LocaleProviderMessage.FailedLoadingCatalog({ locale })
    })
  )

const isSource = (locale: string) => localeHierarchy(sourceLocale()).includes(locale)

/**
 * What `LocaleProvider` saves for history. The entry may be restored into a
 * fresh document whose registry is empty, so a restored Model shows the
 * source locale and loads its locale again (an instant no-op when the
 * catalogs are still registered). A load in flight resumes the same way.
 */
export const restoreLocaleState = (model: LocaleState): LocaleState => {
  const target = model.pending ?? (isSource(model.locale) ? null : model.locale)
  return {
    locale: target === null ? model.locale : sourceLocale(),
    gender: model.gender,
    pending: target
  }
}

/**
 * Owns the viewer's locale and gender and shares them with everything in its
 * `view` closure. `locale` is what readers render; `pending` is a locale
 * whose catalogs are loading. Loading is a Subscription keyed on `pending`,
 * so it follows the Model: a newer request replaces an older load, and a
 * Model restored from history resumes its load. Readers keep the old locale
 * until the new catalogs are registered, so none renders a half-loaded
 * language. Locales are stored canonically (`de_de` → `de-DE`), and an
 * invalid tag is refused with `Failed`. Catalogs come from
 * `configure({ catalogs })`, so the provider needs no Layer.
 *
 * ```ts
 * LocaleProvider(h, {
 *   props: { initialLocale: "de-DE" },
 *   onEmit: { Switched: ({ locale }) => AppMessage.SwitchedLocale({ locale }) },
 *   view: () => Shell(h, {})
 * })
 * ```
 */
export const LocaleProvider = Html.component({
  name: "LocaleProvider",
  props: LocaleProviderProps,
  model: LocaleProviderModel,
  message: LocaleProviderMessage,
  events: LocaleProviderEvents,
  shares: {
    key: LocaleKey,
    value: ({ model }) => model,
    schema: LocaleState,
    receives: ["RequestedLocale", "RequestedGender"]
  },
  restore: restoreLocaleState
}).make({
  init: ($) => {
    const gender = $.props.initialGender ?? "unknown"
    const locale = canonicalLocale($.props.initialLocale ?? "") ?? sourceLocale()
    return hasCatalog(locale)
      ? { locale, gender, pending: null }
      : { locale: sourceLocale(), gender, pending: locale }
  },
  update: ($, message) =>
    LocaleProviderMessage.match(message, {
      RequestedLocale: ({ locale: requested }) => {
        const locale = canonicalLocale(requested)
        if (locale === null) {
          return $.emit(LocaleProviderEvents.Failed({ locale: requested }))
        }
        if (locale === $.model.locale) {
          return $.evolve({ pending: null })
        }
        return hasCatalog(locale)
          ? $.evolve({ locale, pending: null }).emit(LocaleProviderEvents.Switched({ locale }))
          : $.evolve({ pending: locale })
      },
      RequestedGender: ({ gender }) => $.evolve({ gender }),
      LoadedCatalog: ({ locale }) =>
        $.model.pending !== locale
          ? $.model
          : locale === $.model.locale
            ? $.evolve({ pending: null })
            : $.evolve({ locale, pending: null }).emit(LocaleProviderEvents.Switched({ locale })),
      FailedLoadingCatalog: ({ locale }) =>
        $.model.pending === locale
          ? $.evolve({ pending: null }).emit(LocaleProviderEvents.Failed({ locale }))
          : $.model
    }),
  subscriptions: ({ model }) => [
    model.pending !== null &&
      Subscription.make("i18n/LoadCatalog", model.pending, (locale) =>
        Stream.fromEffect(loadCatalog(locale))
      )
  ]
})
