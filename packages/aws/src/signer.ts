import {
  Cache,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Random,
  Redacted,
  Result
} from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"
import type { CryptoError } from "effect/crypto"
import { Hex } from "effect/encoding"
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  Url,
  UrlParams
} from "effect/http"
import type { HttpBody, HttpClientError } from "effect/http"
import {
  UNSIGNED_PAYLOAD,
  canonicalHeaders,
  canonicalPath,
  canonicalQuery,
  formatDatetime,
  guessServiceRegion,
  signedHeaderNames
} from "./canonical.ts"
import { SignError } from "./errors.ts"

export interface Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: Redacted.Redacted<string>
  /** Temporary credentials from STS. */
  readonly sessionToken?: Redacted.Redacted<string> | undefined
}

/** Used when a request's `SignOptions` leave them out. Empty strings count as unset. */
export interface SignerDefaults {
  /** Wins over the service guessed from the host. */
  readonly service?: string | undefined
  /** Wins over the region guessed from the host. */
  readonly region?: string | undefined
  /** Used only when the host names no region, before `us-east-1`. */
  readonly fallbackRegion?: string | undefined
}

export interface SignOptions {
  /** Signing name, such as `s3` or `execute-api`. Defaults to the signer's, then the host's. */
  readonly service?: string | undefined
  /** Defaults to the signer's `region`, then the host's, then `fallbackRegion`, then `us-east-1`. */
  readonly region?: string | undefined
  /** `YYYYMMDDTHHMMSSZ`. Defaults to `Clock`, so `TestClock` controls it. */
  readonly datetime?: string | undefined
  /** Put the signature in the query string instead of the `authorization` header. */
  readonly signQuery?: boolean | undefined
  /** Also sign the headers in `UNSIGNABLE_HEADERS`, such as `content-type` and `range`. */
  readonly allHeaders?: boolean | undefined
  /**
   * Sign the path as the URL encodes it, instead of encoding it a second time. Ignored for S3,
   * which always signs the decoded path encoded once.
   */
  readonly singleEncode?: boolean | undefined
  /** `X-Amz-Expires` in seconds for query signing. S3 defaults to 86400. */
  readonly expires?: number | undefined
  /**
   * Add the session token after signing, unsigned, instead of signing it. Defaults to true for
   * `iotdevicegateway` only.
   */
  readonly appendSessionToken?: boolean | undefined
}

export interface Signer {
  /** Returns the request with `authorization` and `x-amz-*` headers, or signed query params. */
  readonly sign: (
    request: HttpClientRequest.HttpClientRequest,
    options?: SignOptions
  ) => Effect.Effect<HttpClientRequest.HttpClientRequest, SignError>
  /** A query-signed URL that grants the request to whoever holds it until it expires. */
  readonly presign: (
    request: HttpClientRequest.HttpClientRequest,
    options?: Omit<SignOptions, "signQuery">
  ) => Effect.Effect<URL, SignError>
}

export interface SignerConfigOptions extends SignerDefaults {
  /** Defaults to `AWS_ACCESS_KEY_ID`. */
  readonly accessKeyIdKey?: string
  /** Defaults to `AWS_SECRET_ACCESS_KEY`. */
  readonly secretAccessKeyKey?: string
  /** Defaults to `AWS_SESSION_TOKEN`. Optional. */
  readonly sessionTokenKey?: string
  /** Defaults to `AWS_REGION`. Optional. Used as `fallbackRegion`, so the host's region wins. */
  readonly regionKey?: string
}

const encoder = new TextEncoder()

const cryptoFailed = (cause: CryptoError.CryptoError) =>
  new SignError({ message: "HMAC-SHA256 failed", cause })

const isArrayBuffer = (u: unknown): u is ArrayBuffer =>
  Object.prototype.toString.call(u) === "[object ArrayBuffer]"

const rawBytes = (body: unknown): Uint8Array | undefined => {
  if (Predicate.isString(body)) {
    return encoder.encode(body)
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  }
  return isArrayBuffer(body) ? new Uint8Array(body) : undefined
}

/** Bytes to hash for the payload, or `undefined` for streams and form data. */
const bodyBytes: (body: HttpBody.HttpBody) => Uint8Array | undefined =
  Match.type<HttpBody.HttpBody>().pipe(
    Match.tag("Empty", () => new Uint8Array()),
    Match.tag("Uint8Array", (body) => body.body),
    Match.tag("Raw", (body) => rawBytes(body.body)),
    Match.orElse(() => undefined)
  )

const parseUrl = (url: string, params: UrlParams.UrlParams, hash?: string) => {
  const parsed = Url.make(url, params, hash)
  return Result.isSuccess(parsed)
    ? Effect.succeed(parsed.success)
    : Effect.fail(
        new SignError({ message: `cannot sign a request to ${url}`, cause: parsed.failure })
      )
}

const KEY_CACHE_CAPACITY = 32

/**
 * A signer for one set of credentials, on the `Digest` and `Mac` in context. The derived signing
 * keys are cached per day, region, and service.
 */
export const make = Effect.fnUntraced(function* (
  credentials: Credentials,
  defaults: SignerDefaults = {}
) {
  const digest = yield* Digest.Digest
  const mac = yield* Mac.Mac
  const hmac = (key: Uint8Array, data: string) =>
    Mac.key(Mac.hmacSha256, key).pipe(
      Effect.flatMap((k) => mac.sign(k, encoder.encode(data))),
      Effect.mapError(cryptoFailed)
    )

  /** Keyed by `date\0region\0service`. Concurrent misses for one key share a single derivation. */
  const keys = yield* Cache.make({
    capacity: KEY_CACHE_CAPACITY,
    lookup: Effect.fnUntraced(function* (scope: string) {
      const [date = "", region = "", service = ""] = scope.split("\0")
      const secret = encoder.encode("AWS4" + Redacted.value(credentials.secretAccessKey))
      const kDate = yield* hmac(secret, date)
      const kRegion = yield* hmac(kDate, region)
      const kService = yield* hmac(kRegion, service)
      const kSigning = yield* hmac(kService, "aws4_request")
      return yield* Mac.key(Mac.hmacSha256, kSigning).pipe(Effect.mapError(cryptoFailed))
    })
  })

  const sign = Effect.fn("AwsSigner.sign")(function* (
    request: HttpClientRequest.HttpClientRequest,
    options: SignOptions = {}
  ) {
    // The query may sit in the url string, in `urlParams`, or both. Sign and send the union.
    const url = yield* parseUrl(request.url, UrlParams.empty)
    let params = UrlParams.appendAll(Url.urlParams(url), request.urlParams)

    const [guessedService, guessedRegion] = guessServiceRegion(url, request.headers)
    const service = options.service || defaults.service || guessedService
    if (service === "") {
      return yield* new SignError({
        message: `cannot infer the AWS service from ${url.host}; pass \`service\``
      })
    }
    const region =
      options.region || defaults.region || guessedRegion || defaults.fallbackRegion || "us-east-1"
    const signQuery = options.signQuery ?? false
    const appendSessionToken = options.appendSessionToken ?? service === "iotdevicegateway"
    const datetime = options.datetime ?? formatDatetime(yield* DateTime.now)
    const date = datetime.slice(0, 8)
    const scope = `${date}/${region}/${service}/aws4_request`
    const credential = `${credentials.accessKeyId}/${scope}`

    let headers = Headers.remove(request.headers, "host")
    if (!signQuery) {
      headers = Headers.remove(headers, "authorization")
    }
    if (service === "s3" && !signQuery && !Headers.has(headers, "x-amz-content-sha256")) {
      headers = Headers.set(headers, "x-amz-content-sha256", UNSIGNED_PAYLOAD)
    }

    const declaredHash = Headers.get(headers, "x-amz-content-sha256")
    let payloadHash: string
    if (Option.isSome(declaredHash)) {
      payloadHash = declaredHash.value
    } else if (service === "s3" && signQuery) {
      payloadHash = UNSIGNED_PAYLOAD
    } else {
      const bytes = bodyBytes(request.body)
      if (bytes === undefined) {
        return yield* new SignError({
          message: `cannot hash a ${request.body._tag} body; set x-amz-content-sha256`
        })
      }
      payloadHash = yield* digest.digestHex(Digest.sha256, bytes)
    }

    if (signQuery) {
      params = UrlParams.remove(params, "X-Amz-Signature")
      params = UrlParams.set(params, "X-Amz-Algorithm", "AWS4-HMAC-SHA256")
      params = UrlParams.set(params, "X-Amz-Date", datetime)
      if (options.expires !== undefined) {
        params = UrlParams.set(params, "X-Amz-Expires", String(options.expires))
      } else if (service === "s3" && Option.isNone(UrlParams.getFirst(params, "X-Amz-Expires"))) {
        params = UrlParams.set(params, "X-Amz-Expires", "86400")
      }
    } else {
      headers = Headers.set(headers, "x-amz-date", datetime)
    }

    const token =
      credentials.sessionToken !== undefined && Redacted.value(credentials.sessionToken) !== ""
        ? credentials.sessionToken
        : undefined
    if (token !== undefined) {
      if (!appendSessionToken) {
        if (signQuery) {
          params = UrlParams.set(params, "X-Amz-Security-Token", token)
        } else {
          headers = Headers.set(headers, "x-amz-security-token", Redacted.value(token))
        }
      } else if (signQuery) {
        params = UrlParams.remove(params, "X-Amz-Security-Token")
      } else {
        headers = Headers.remove(headers, "x-amz-security-token")
      }
    }

    const names = signedHeaderNames(headers, options.allHeaders ?? false)
    const signedHeaders = names.join(";")
    if (signQuery) {
      params = UrlParams.set(params, "X-Amz-Credential", credential)
      params = UrlParams.set(params, "X-Amz-SignedHeaders", signedHeaders)
    }

    const canonicalRequest = yield* Effect.try({
      try: () =>
        [
          request.method.toUpperCase(),
          canonicalPath(url, service, options.singleEncode ?? false),
          canonicalQuery(params, service),
          canonicalHeaders(names, headers, url.host) + "\n",
          signedHeaders,
          payloadHash
        ].join("\n"),
      catch: (cause) => new SignError({ message: "cannot encode the url to sign it", cause })
    })
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      datetime,
      scope,
      yield* digest.digestHex(Digest.sha256, encoder.encode(canonicalRequest))
    ].join("\n")
    const key = yield* Cache.get(keys, `${date}\0${region}\0${service}`)
    const signature = Hex.encode(
      yield* mac.sign(key, encoder.encode(stringToSign)).pipe(Effect.mapError(cryptoFailed))
    )

    if (!signQuery) {
      headers = Headers.set(
        headers,
        "authorization",
        `AWS4-HMAC-SHA256 Credential=${credential}, SignedHeaders=${signedHeaders}, Signature=${signature}`
      )
      if (token !== undefined && appendSessionToken) {
        headers = Headers.set(headers, "x-amz-security-token", Redacted.value(token))
      }
      // Send the url as the caller wrote it; only the headers change.
      return HttpClientRequest.makeWith(
        request.method,
        request.url,
        request.urlParams,
        request.hash,
        headers,
        request.body
      )
    }

    params = UrlParams.set(params, "X-Amz-Signature", signature)
    if (token !== undefined && appendSessionToken) {
      params = UrlParams.set(params, "X-Amz-Security-Token", token)
    }
    const hash = Option.orElse(request.hash, () =>
      url.hash === "" ? Option.none() : Option.some(url.hash.slice(1))
    )
    return HttpClientRequest.makeWith(
      request.method,
      url.origin + url.pathname,
      params,
      hash,
      headers,
      request.body
    )
  })

  const presign = Effect.fn("AwsSigner.presign")(function* (
    request: HttpClientRequest.HttpClientRequest,
    options: Omit<SignOptions, "signQuery"> = {}
  ) {
    const signed = yield* sign(request, { ...options, signQuery: true })
    return yield* parseUrl(signed.url, signed.urlParams, Option.getOrUndefined(signed.hash))
  })

  return { sign, presign } satisfies Signer
})

/** `Digest` and `Mac` on `crypto.subtle`, which the `AwsSigner` layers use. */
const webCrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))
)

/** Signs requests with AWS Signature Version 4. */
export class AwsSigner extends Context.Service<AwsSigner, Signer>()(
  "@chr33s/effected-aws/AwsSigner"
) {
  /** Builds a signer on the `Digest` and `Mac` in context, for other crypto implementations. */
  static make = make

  /** Signs with `credentials` on `crypto.subtle`. */
  static layer(credentials: Credentials, defaults?: SignerDefaults) {
    return Layer.effect(AwsSigner, Effect.map(make(credentials, defaults), AwsSigner.of)).pipe(
      Layer.provide(webCrypto)
    )
  }

  /**
   * Reads `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (redacted), and the optional
   * `AWS_SESSION_TOKEN` (redacted) and `AWS_REGION` from config.
   */
  static layerConfig(options: SignerConfigOptions = {}) {
    return Layer.effect(
      AwsSigner,
      Effect.gen(function* () {
        const accessKeyId = yield* Config.NonEmptyString(
          options.accessKeyIdKey ?? "AWS_ACCESS_KEY_ID"
        )
        const secretAccessKey = yield* Config.Redacted(
          options.secretAccessKeyKey ?? "AWS_SECRET_ACCESS_KEY"
        )
        const sessionToken = yield* Config.option(
          Config.Redacted(options.sessionTokenKey ?? "AWS_SESSION_TOKEN")
        )
        const region = yield* Config.option(
          Config.NonEmptyString(options.regionKey ?? "AWS_REGION")
        )
        const signer = yield* make(
          { accessKeyId, secretAccessKey, sessionToken: Option.getOrUndefined(sessionToken) },
          {
            service: options.service,
            region: options.region,
            fallbackRegion: options.fallbackRegion ?? Option.getOrUndefined(region)
          }
        )
        return AwsSigner.of(signer)
      })
    ).pipe(Layer.provide(webCrypto))
  }
}

export interface SignedClientOptions {
  /** Applied to every request. */
  readonly sign?: SignOptions
  /**
   * Retries for 429 and 5xx responses, each re-signed after a full-jitter delay of up to
   * 50 ms × 2^attempt, as aws4fetch does. Defaults to 10; 0 turns retries off. Transport errors
   * are not retried, since the request may have been processed, and neither are stream bodies,
   * which can be read only once. `Retry-After` is ignored.
   */
  readonly retries?: number
}

const isRetryableStatus = (status: number) => status === 429 || status >= 500

/** Whether the body can be sent again. Streams can be read only once. */
const isReplayable = (body: HttpBody.HttpBody) =>
  Predicate.isTagged(body, "FormData") || bodyBytes(body) !== undefined

const cancelBody = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<void> => {
  const web = HttpClientResponse.toWeb(response)
  if (Option.isNone(web)) {
    return Effect.void
  }
  const { body } = web.value
  if (body === null) {
    return Effect.void
  }
  return Effect.promise(() => body.cancel().catch(() => undefined))
}

const retryResponses = <E, R>(
  send: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
  retries: number
) => {
  const attempt = (n: number): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> =>
    send.pipe(
      Effect.filterOrElse(
        (response) => n >= retries || !isRetryableStatus(response.status),
        (response) =>
          cancelBody(response).pipe(
            Effect.andThen(Random.next),
            Effect.flatMap((r) => Effect.sleep(Duration.millis(r * 50 * 2 ** n))),
            Effect.andThen(attempt(n + 1))
          )
      )
    )
  return attempt(0)
}

/**
 * The `HttpClient` in context, signing each request just before it is sent. Request changes
 * added to the returned client with `HttpClient.mapRequest` run before signing, so they are
 * signed too. It is a new client, not a replacement for `HttpClient`, so other users of
 * `HttpClient` are not signed. `x-amz-security-token` is added to `Headers.CurrentRedactedNames`
 * while a request runs.
 */
export const signedClient = (
  options: SignedClientOptions = {}
): Effect.Effect<
  HttpClient.HttpClient.With<HttpClientError.HttpClientError | SignError>,
  never,
  AwsSigner | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const signer = yield* AwsSigner
    const base = yield* HttpClient.HttpClient
    const retries = options.retries ?? 10
    return HttpClient.makeWith(
      (request) =>
        Effect.flatMap(request, (request) => {
          const send = Effect.flatMap(signer.sign(request, options.sign), (signed) =>
            base.postprocess(Effect.succeed(signed))
          )
          const sent =
            retries > 0 && isReplayable(request.body) ? retryResponses(send, retries) : send
          return Effect.flatMap(Effect.service(Headers.CurrentRedactedNames), (names) =>
            Effect.provideService(
              sent,
              Headers.CurrentRedactedNames,
              names.includes("x-amz-security-token") ? names : [...names, "x-amz-security-token"]
            )
          )
        }),
      base.preprocess
    )
  })
