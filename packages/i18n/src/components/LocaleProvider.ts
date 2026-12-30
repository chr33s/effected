import { Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import {
  CatalogError,
  DefaultSourceLocale,
  Gender,
  LocaleState,
  LocaleTag
} from "../domain/schema.ts"
import { localeHierarchy } from "../runtime/locale.ts"
import { isPreloaded } from "../runtime/registry.ts"
import { preload } from "../services/Catalogs.ts"
import { I18nConfig } from "../services/I18nConfig.ts"

export const LocaleProviderProps = Schema.Struct({
  /** Seed: read once in `init`. Negotiate it from a cookie, the URL or `Accept-Language`. */
  initialLocale: Schema.optional(LocaleTag),
  initialGender: Schema.optional(Gender)
})
export type LocaleProviderProps = typeof LocaleProviderProps.Type

export const LocaleProviderModel = Schema.Struct({
  ...LocaleState.fields,
  /** `I18nConfig.sourceLocale`, null until a Subscription reads it. */
  sourceLocale: Schema.NullOr(LocaleTag)
})
export type LocaleProviderModel = typeof LocaleProviderModel.Type

export const LocaleProviderMessage = UiSchema.TaggedEnum({
  RequestedLocale: { locale: LocaleTag },
  RequestedGender: { gender: Gender },
  ReadSourceLocale: { sourceLocale: LocaleTag },
  LoadedCatalog: { locale: LocaleTag },
  FailedLoadingCatalog: { locale: LocaleTag, error: CatalogError }
})
export type LocaleProviderMessage = typeof LocaleProviderMessage.Type

export const LocaleProviderEvents = UiSchema.TaggedEnum({
  /** The locale now showing. Persist it (cookie, URL, profile) here. */
  Switched: { locale: LocaleTag },
  /** A requested locale's catalogs failed to load, for `error.reason`; the old locale stays. */
  Failed: { locale: LocaleTag, error: CatalogError }
})
export type LocaleProviderEvents = typeof LocaleProviderEvents.Type

/**
 * The owner identity readers name in `reads`, without importing the
 * provider. Library components read it with `optional: true` and fall back
 * to the source locale.
 */
export const LocaleKey = Component.sharedKey({
  name: "LocaleProvider",
  schema: LocaleState,
  message: LocaleProviderMessage,
  receives: ["RequestedLocale", "RequestedGender"]
})

const loadCatalog = (locale: LocaleTag) =>
  preload(locale).pipe(
    Effect.match({
      onSuccess: () => LocaleProviderMessage.LoadedCatalog({ locale }),
      onFailure: (error) => LocaleProviderMessage.FailedLoadingCatalog({ locale, error })
    })
  )

const readSourceLocale = Stream.fromEffect(
  Effect.gen(function* () {
    const { sourceLocale } = yield* I18nConfig
    return LocaleProviderMessage.ReadSourceLocale({ sourceLocale })
  })
)

const isSource = (locale: LocaleTag, sourceLocale: LocaleTag | null) =>
  sourceLocale !== null && localeHierarchy(sourceLocale).includes(locale)

/** A locale readers can show now: the source locale, or one already preloaded. */
const isReady = (locale: LocaleTag, sourceLocale: LocaleTag | null) =>
  isSource(locale, sourceLocale) || isPreloaded(locale)

/**
 * History may restore into a fresh document with nothing preloaded, so a
 * restored Model shows the source locale and loads its locale again (a no-op
 * when still preloaded). A load in flight resumes the same way.
 */
export const restoreLocaleState = (model: LocaleProviderModel): LocaleProviderModel => {
  const target = model.pending ?? (isSource(model.locale, model.sourceLocale) ? null : model.locale)
  return {
    locale: target === null ? model.locale : (model.sourceLocale ?? DefaultSourceLocale),
    gender: model.gender,
    pending: target,
    sourceLocale: model.sourceLocale
  }
}

/**
 * Owns the viewer's locale and gender and shares them with its `view`
 * closure. Loading is a Subscription keyed on `pending`, so a newer request
 * replaces an older load; readers keep the old locale until the new catalogs
 * are preloaded. Requires `Catalogs` on the component that renders it.
 */
export const LocaleProvider = Html.component({
  name: "LocaleProvider",
  props: LocaleProviderProps,
  model: LocaleProviderModel,
  message: LocaleProviderMessage,
  events: LocaleProviderEvents,
  shares: {
    key: LocaleKey,
    value: ({ model }) => ({ locale: model.locale, gender: model.gender, pending: model.pending }),
    schema: LocaleState,
    receives: ["RequestedLocale", "RequestedGender"]
  },
  restore: restoreLocaleState
}).make({
  // `init` can't read `I18nConfig`, so until a Subscription does, anything
  // not preloaded shows `DefaultSourceLocale` as a placeholder.
  init: ($) => {
    const gender = $.props.initialGender ?? "unknown"
    const seed = $.props.initialLocale
    return seed !== undefined && isPreloaded(seed)
      ? { locale: seed, gender, pending: null, sourceLocale: null }
      : { locale: DefaultSourceLocale, gender, pending: seed ?? null, sourceLocale: null }
  },
  update: ($, message) =>
    LocaleProviderMessage.match(message, {
      RequestedLocale: ({ locale }) => {
        const isPlaceholder =
          $.model.sourceLocale === null &&
          $.model.locale === DefaultSourceLocale &&
          $.props.initialLocale !== DefaultSourceLocale
        if (locale === $.model.locale && !isPlaceholder) {
          return $.evolve({ pending: null })
        }
        if (isPlaceholder && locale === DefaultSourceLocale) {
          return $.evolve({ pending: locale })
        }
        return isReady(locale, $.model.sourceLocale)
          ? $.evolve({ locale, pending: null }).emit(LocaleProviderEvents.Switched({ locale }))
          : $.evolve({ pending: locale })
      },
      RequestedGender: ({ gender }) => $.evolve({ gender }),
      ReadSourceLocale: ({ sourceLocale }) => {
        const { locale, pending } = $.model
        if (pending !== null && isSource(pending, sourceLocale)) {
          return $.evolve({ locale: pending, pending: null, sourceLocale })
        }
        const seededOrSwitched =
          locale !== DefaultSourceLocale || $.props.initialLocale === DefaultSourceLocale
        // Until now `locale` was the placeholder unless it was seeded or already switched.
        return $.evolve({
          locale: seededOrSwitched && isPreloaded(locale) ? locale : sourceLocale,
          sourceLocale
        })
      },
      LoadedCatalog: ({ locale }) =>
        $.model.pending !== locale
          ? $.model
          : locale === $.model.locale
            ? $.evolve({ pending: null })
            : $.evolve({ locale, pending: null }).emit(LocaleProviderEvents.Switched({ locale })),
      FailedLoadingCatalog: ({ locale, error }) =>
        $.model.pending === locale
          ? $.evolve({ pending: null }).emit(LocaleProviderEvents.Failed({ locale, error }))
          : $.model
    }),
  // Loading waits for the source locale, which needs no catalogs.
  subscriptions: ({ model }) => [
    model.sourceLocale === null && Subscription.make("i18n/ReadSourceLocale", readSourceLocale),
    model.sourceLocale !== null &&
      model.pending !== null &&
      Subscription.make("i18n/LoadCatalog", model.pending, (locale) =>
        Stream.fromEffect(loadCatalog(locale))
      )
  ]
})
