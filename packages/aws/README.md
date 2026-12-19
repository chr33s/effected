# @chr33s/effected-aws

AWS Signature Version 4 for Effect's `HttpClient`, ported from [aws4fetch](https://github.com/mhart/aws4fetch). Signs `HttpClientRequest`s, presigns URLs, and wraps a client to sign every request. Works anywhere `crypto.subtle` is available (Node, Workers, Deno, browsers) and with S3-compatible stores such as R2 and B2.

## Install

```sh
npm install @chr33s/effected-aws effect
```

Requires `effect` (`^4.2.1`) as a peer dependency. Built on `effect/http` and `effect/crypto` (unstable in Effect 4.2).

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

`signedClient({ sign?, retries? })` wraps the `HttpClient` in context without replacing it, signs just before sending (so `HttpClient.mapRequest` changes are signed), and redacts `x-amz-security-token`. It retries 429/5xx up to 10 times (`retries: 0` disables) with jittered backoff (50 ms × 2^attempt), ignoring `Retry-After` and skipping transport errors and stream bodies.

### Sign and presign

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

`sign` adds `authorization`, `x-amz-date`, and `x-amz-security-token` headers (or query params with `signQuery: true`). `presign` signs in the query string and returns a `URL`.

## Layers

- `AwsSigner.layerConfig(options?)` — reads `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (redacted), and optional `AWS_SESSION_TOKEN` (redacted) and `AWS_REGION` from `Config`. Host region overrides `AWS_REGION`; options can rename keys and set default `service`, `region`, and `fallbackRegion`.
- `AwsSigner.layer(credentials, defaults?)` — takes credentials directly (`secretAccessKey` and `sessionToken` are `Redacted`).
- `AwsSigner.make(credentials, defaults?)` — uses `Digest` and `Mac` from `effect/crypto` in context for custom crypto backends.

## Sign options

| Option               | Default                                              | Meaning                                                                       |
| -------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| `service`            | signer default, then host                            | Signing name (e.g. `s3`, `execute-api`). Fails with `SignError` if unknown.   |
| `region`             | signer `region`, host, `fallbackRegion`, `us-east-1` | Signing region.                                                               |
| `datetime`           | `Clock`                                              | `YYYYMMDDTHHMMSSZ` (`TestClock`-aware).                                       |
| `signQuery`          | `false`                                              | Put signature in query string instead of headers.                             |
| `allHeaders`         | `false`                                              | Also sign `UNSIGNABLE_HEADERS` (`content-type`, `range`, `user-agent`, etc.). |
| `singleEncode`       | `false`                                              | Sign path as encoded in URL (ignored for S3).                                 |
| `expires`            | `86400` (S3 query) / unset                           | `X-Amz-Expires` in seconds.                                                   |
| `appendSessionToken` | `true` for `iotdevicegateway`                        | Append session token unsigned after signing.                                  |

`guessServiceRegion` is exported. Payloads use `x-amz-content-sha256` if present; otherwise S3 uses `UNSIGNED-PAYLOAD` and other services hash empty/`Uint8Array`/text bodies (streams/form data fail with `SignError` without that header).

## Key differences from aws4fetch

- Uses Effect `HttpClientRequest`, `Clock`, and typed `SignError` (no thrown errors; unknown service fails).
- Signs query params from both URL string and `urlParams`; query signing moves all into `urlParams`.
- Accepts string, `ArrayBuffer`, typed array, or `DataView` raw bodies; ignores empty session tokens.
- `appendSessionToken` works for header signing; `expires` applies to all services; `singleEncode` keeps S3 encoding.
- Derived signing keys are cached per day, region, and service (max 32).
