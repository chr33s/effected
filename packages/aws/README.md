# @chr33s/effected-aws

AWS Signature Version 4 for Effect's `HttpClient`, ported from [aws4fetch](https://github.com/mhart/aws4fetch). It signs `HttpClientRequest`s, presigns URLs, and wraps a client that signs every request. It runs wherever `crypto.subtle` does: Node, Workers, Deno, and browsers. Works with S3-compatible stores such as R2 and Backblaze B2.

```sh
npm install @chr33s/effected-aws effect
```

`effect` is a peer dependency (`^4.2.1`). The `effect/http` and `effect/crypto` APIs it builds on are marked unstable in Effect 4.2.

## Usage

```ts
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { AwsSigner, signedClient } from "@chr33s/effected-aws"

const program = Effect.gen(function* () {
  const s3 = yield* signedClient()
  const res = yield* s3.get("https://bucket.s3.us-east-1.amazonaws.com/key")
  return yield* res.text
})

program.pipe(
  Effect.provide(Layer.mergeAll(AwsSigner.layerConfig(), FetchHttpClient.layer)),
  Effect.runPromise
)
```

`signedClient` wraps the `HttpClient` in context. It does not replace `HttpClient`, so other code using `HttpClient` is not signed. It signs each request just before sending it, so changes added to the returned client with `HttpClient.mapRequest` (a base URL, extra headers) are signed too. Pass `{ sign }` to apply `SignOptions` to every request.

Like aws4fetch, it retries 429 and 5xx responses up to 10 times (`{ retries }`, `0` for none), waiting a random time up to 50 ms × 2^attempt and re-signing each attempt. It ignores `Retry-After`. It does not retry transport errors, since AWS may already have processed the request, and it does not retry stream bodies, which can be read only once. While a request runs, `x-amz-security-token` is added to `Headers.CurrentRedactedNames`, so logs and spans do not show the session token.

### Signing and presigning

```ts
const signer = yield * AwsSigner

const signed =
  yield *
  signer.sign(
    HttpClientRequest.post("https://sqs.us-east-1.amazonaws.com/").pipe(
      HttpClientRequest.bodyText("Action=ListQueues")
    )
  )

const url =
  yield *
  signer.presign(HttpClientRequest.get("https://bucket.s3.us-east-1.amazonaws.com/key"), {
    expires: 3600
  })
```

`sign` returns the request with `authorization`, `x-amz-date`, and (with a session token) `x-amz-security-token` headers. With `signQuery: true`, it puts the signature in the query string instead. `presign` does that and returns the `URL`.

## Layers

- `AwsSigner.layerConfig(options?)` reads `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (redacted), and the optional `AWS_SESSION_TOKEN` (redacted) and `AWS_REGION` from `Config`. `AWS_REGION` is only a fallback: a region in the host wins over it, so one signer can call several regions. The keys can be renamed in `options`, which also takes a default `service` and `region` (which win over the host) and `fallbackRegion`.
- `AwsSigner.layer(credentials, defaults?)` takes the credentials directly. `secretAccessKey` and `sessionToken` are `Redacted`.
- `AwsSigner.make(credentials, defaults?)` builds a signer on the `Digest` and `Mac` services from `effect/crypto` in context, for a crypto implementation other than `crypto.subtle`. Both layers above provide the WebCrypto ones.

## Service and region

Both are guessed from the host when neither the request's `SignOptions` nor the signer's defaults set them, the same way aws4fetch guesses: `sqs.us-west-2.amazonaws.com` is `sqs` in `us-west-2`, `*.lambda-url.<region>.on.aws` is `lambda`, `*.r2.cloudflarestorage.com` is `s3` in `auto`, and so on. `guessServiceRegion` is exported. Without a region in the host, the signer's `fallbackRegion` is used, then `us-east-1`. Empty strings count as unset. If no service is set and none can be guessed, `sign` fails with `SignError` instead of signing with an empty service.

## Sign options

| Option               | Default                                                             | Meaning                                                                                                                   |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `service`            | signer default, then host                                           | Signing name, such as `s3` or `execute-api`.                                                                              |
| `region`             | signer `region`, then host, then `fallbackRegion`, then `us-east-1` |                                                                                                                           |
| `datetime`           | `Clock`                                                             | `YYYYMMDDTHHMMSSZ`. `TestClock` controls the default.                                                                     |
| `signQuery`          | `false`                                                             | Sign in the query string instead of the `authorization` header.                                                           |
| `allHeaders`         | `false`                                                             | Also sign `UNSIGNABLE_HEADERS`, such as `content-type`, `range`, `user-agent`.                                            |
| `singleEncode`       | `false`                                                             | Sign the path as the URL encodes it, not encoded twice. Ignored for S3, which always signs the decoded path encoded once. |
| `expires`            | `86400` for S3 query signing, else unset                            | `X-Amz-Expires` in seconds.                                                                                               |
| `appendSessionToken` | `true` for `iotdevicegateway` only                                  | Add the session token after signing, unsigned (to the query, or as a header when signing headers).                        |

## Payloads

The payload hash comes from an `x-amz-content-sha256` header when the request has one. Otherwise S3 requests sign `UNSIGNED-PAYLOAD` (and get that header), and other requests hash an empty, `Uint8Array`, or text body. A stream or form data body cannot be hashed without reading it, so `sign` fails with `SignError` unless `x-amz-content-sha256` is set.

## Differences from aws4fetch

- Requests are Effect `HttpClientRequest`s and errors are typed (`SignError`) instead of thrown.
- Query params may be in the URL string, in `urlParams`, or both, and all are signed. Header signing leaves the URL as written; query signing moves them all into `urlParams`.
- A `Raw` body may be a string, `ArrayBuffer`, or any typed array or `DataView`. An empty session token is ignored.
- An unknown service fails instead of signing with `""`.
- `appendSessionToken` also works when signing headers, and `singleEncode` no longer leaves S3 paths unencoded.
- Retries skip transport errors and stream bodies, as above.
- `expires` sets `X-Amz-Expires` for any service, not only S3.
- The time comes from `Clock`, and the derived signing keys are cached per day, region, and service (at most 32).
