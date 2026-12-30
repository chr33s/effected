import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ConfigProvider, Effect, Layer, Option, Redacted, Ref, Stream } from "effect"
import {
  Headers,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse
} from "effect/http"
import { AwsSigner, SignError, guessServiceRegion, signedClient } from "../src/index.ts"
import type { Credentials } from "../src/index.ts"

const signer = (credentials: Credentials) =>
  Effect.runSync(Effect.service(AwsSigner).pipe(Effect.provide(AwsSigner.layer(credentials))))

/** The credentials in AWS's SigV4 test suite and S3 docs. */
const suite = signer({
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY")
})
const s3docs = signer({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: Redacted.make("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY")
})

const header = (request: HttpClientRequest.HttpClientRequest, name: string) =>
  Option.getOrUndefined(Headers.get(request.headers, name))

const signature = (authorization: string | undefined) => authorization?.split("Signature=")[1]

describe("sign", () => {
  it("matches the get-vanilla vector", async () => {
    const signed = await Effect.runPromise(
      suite.sign(HttpClientRequest.get("https://example.amazonaws.com/"), {
        service: "service",
        region: "us-east-1",
        datetime: "20150830T123600Z"
      })
    )
    assert.equal(
      header(signed, "authorization"),
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
    )
    assert.equal(header(signed, "x-amz-date"), "20150830T123600Z")
  })

  it("sorts query params whether they are in the url or in urlParams", async () => {
    const options = { service: "service", region: "us-east-1", datetime: "20150830T123600Z" }
    const inUrl = await Effect.runPromise(
      suite.sign(
        HttpClientRequest.get("https://example.amazonaws.com/?Param2=value2&Param1=value1"),
        options
      )
    )
    const inParams = await Effect.runPromise(
      suite.sign(
        HttpClientRequest.get("https://example.amazonaws.com/", {
          urlParams: { Param2: "value2", Param1: "value1" }
        }),
        options
      )
    )
    const expected = "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500"
    assert.equal(signature(header(inUrl, "authorization")), expected)
    assert.equal(signature(header(inParams, "authorization")), expected)
    // Header signing leaves the url as the caller wrote it.
    assert.equal(inUrl.url, "https://example.amazonaws.com/?Param2=value2&Param1=value1")
    assert.deepEqual([...inUrl.urlParams], [])
  })

  it("matches the IAM ListUsers example, signing content-type with allHeaders", async () => {
    const signed = await Effect.runPromise(
      suite.sign(
        HttpClientRequest.get("https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08", {
          headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }
        }),
        { datetime: "20150830T123600Z", allHeaders: true }
      )
    )
    assert.equal(
      header(signed, "authorization"),
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"
    )
  })

  it("matches the S3 GET object example", async () => {
    const signed = await Effect.runPromise(
      s3docs.sign(
        HttpClientRequest.get("https://examplebucket.s3.amazonaws.com/test.txt", {
          headers: {
            range: "bytes=0-9",
            "x-amz-content-sha256":
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
          }
        }),
        { datetime: "20130524T000000Z", allHeaders: true }
      )
    )
    assert.equal(
      header(signed, "authorization"),
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
    )
  })

  it("marks S3 payloads unsigned and adds the session token", async () => {
    const withToken = signer({
      accessKeyId: "AKID",
      secretAccessKey: Redacted.make("secret"),
      sessionToken: Redacted.make("token")
    })
    const signed = await Effect.runPromise(
      withToken.sign(HttpClientRequest.put("https://bucket.s3.eu-west-1.amazonaws.com/key"), {
        datetime: "20240101T000000Z"
      })
    )
    assert.equal(header(signed, "x-amz-content-sha256"), "UNSIGNED-PAYLOAD")
    assert.equal(header(signed, "x-amz-security-token"), "token")
    assert.match(
      header(signed, "authorization") ?? "",
      /Credential=AKID\/20240101\/eu-west-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/
    )
  })

  it("hashes a text body", async () => {
    const request = HttpClientRequest.post("https://example.amazonaws.com/").pipe(
      HttpClientRequest.bodyText("Param1=value1")
    )
    const options = { service: "service", region: "us-east-1", datetime: "20150830T123600Z" }
    const a = await Effect.runPromise(suite.sign(request, options))
    const b = await Effect.runPromise(
      suite.sign(HttpClientRequest.post("https://example.amazonaws.com/"), options)
    )
    assert.notEqual(header(a, "authorization"), header(b, "authorization"))
  })

  it("fails on a stream body without x-amz-content-sha256", async () => {
    const request = HttpClientRequest.post("https://example.amazonaws.com/").pipe(
      HttpClientRequest.bodyStream(Stream.empty)
    )
    const error = await Effect.runPromise(Effect.flip(suite.sign(request, { service: "service" })))
    assert.ok(error instanceof SignError)
    assert.match(error.message, /Stream body/)
  })

  it("fails when the service cannot be guessed", async () => {
    const error = await Effect.runPromise(
      Effect.flip(suite.sign(HttpClientRequest.get("https://example.com/")))
    )
    assert.match(error.message, /cannot infer the AWS service/)
  })
})

describe("presign", () => {
  it("matches the S3 presigned URL example", async () => {
    const url = await Effect.runPromise(
      s3docs.presign(HttpClientRequest.get("https://examplebucket.s3.amazonaws.com/test.txt"), {
        datetime: "20130524T000000Z"
      })
    )
    assert.equal(url.searchParams.get("X-Amz-Expires"), "86400")
    assert.equal(
      url.searchParams.get("X-Amz-Credential"),
      "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request"
    )
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host")
    assert.equal(
      url.searchParams.get("X-Amz-Signature"),
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404"
    )
  })
})

const guess = (url: string, headers: Headers.Input = {}) =>
  guessServiceRegion(new URL(url), Headers.fromInput(headers))

describe("guessServiceRegion", () => {
  it("reads the host", () => {
    assert.deepEqual(guess("https://sqs.us-west-2.amazonaws.com/"), ["sqs", "us-west-2"])
    assert.deepEqual(guess("https://queue.amazonaws.com/"), ["sqs", ""])
    assert.deepEqual(guess("https://s3.dualstack.eu-west-1.amazonaws.com/"), ["s3", "eu-west-1"])
    assert.deepEqual(guess("https://s3-fips-us-gov-west-1.amazonaws.com/"), ["s3", "us-gov-west-1"])
    assert.deepEqual(guess("https://abc.lambda-url.us-east-2.on.aws/"), ["lambda", "us-east-2"])
    assert.deepEqual(guess("https://acct.r2.cloudflarestorage.com/"), ["s3", "auto"])
    assert.deepEqual(guess("https://search-x.us-east-1.es.amazonaws.com/"), ["es", "us-east-1"])
    assert.deepEqual(guess("https://x.iot.us-east-1.amazonaws.com/mqtt"), [
      "iotdevicegateway",
      "us-east-1"
    ])
    assert.deepEqual(
      guess("https://autoscaling.us-east-1.amazonaws.com/", {
        "x-amz-target": "AnyScaleFrontendService.RegisterScalableTarget"
      }),
      ["application-autoscaling", "us-east-1"]
    )
  })
})

const key = { accessKeyId: "AKID", secretAccessKey: Redacted.make("secret") }
const at = { datetime: "20240101T000000Z" }
const credentialOf = (request: HttpClientRequest.HttpClientRequest) =>
  header(request, "authorization")?.match(/Credential=([^,]+)/)?.[1]

const authorizationFor = (body: HttpBody.HttpBody) =>
  Effect.runPromise(
    signer(key).sign(
      HttpClientRequest.post("https://sqs.us-east-1.amazonaws.com/").pipe(
        HttpClientRequest.setBody(body)
      ),
      at
    )
  ).then((signed) => header(signed, "authorization"))

describe("review fixes", () => {
  it("prefers the host's region over AWS_REGION, and an explicit region over the host's", async () => {
    const request = HttpClientRequest.get("https://bucket.s3.eu-west-1.amazonaws.com/k")
    const fallback = signer(key)
    const viaConfig = Effect.runSync(
      Effect.service(AwsSigner).pipe(
        Effect.provide(
          AwsSigner.layerConfig().pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  AWS_ACCESS_KEY_ID: "AKID",
                  AWS_SECRET_ACCESS_KEY: "secret",
                  AWS_REGION: "us-east-1"
                })
              )
            )
          )
        )
      )
    )
    const fromConfig = await Effect.runPromise(viaConfig.sign(request, at))
    assert.equal(credentialOf(fromConfig), "AKID/20240101/eu-west-1/s3/aws4_request")
    const noHostRegion = await Effect.runPromise(
      viaConfig.sign(HttpClientRequest.get("https://s3.amazonaws.com/b/k"), at)
    )
    assert.equal(credentialOf(noHostRegion), "AKID/20240101/us-east-1/s3/aws4_request")
    const explicit = await Effect.runPromise(
      fallback.sign(request, { ...at, region: "ap-south-1" })
    )
    assert.equal(credentialOf(explicit), "AKID/20240101/ap-south-1/s3/aws4_request")
  })

  it("treats empty region and service as unset", async () => {
    const signed = await Effect.runPromise(
      signer(key).sign(HttpClientRequest.get("https://sqs.us-west-2.amazonaws.com/"), {
        ...at,
        region: "",
        service: ""
      })
    )
    assert.equal(credentialOf(signed), "AKID/20240101/us-west-2/sqs/aws4_request")
  })

  it("adds an appended session token as an unsigned header", async () => {
    const signed = await Effect.runPromise(
      signer({ ...key, sessionToken: Redacted.make("tok") }).sign(
        HttpClientRequest.get("https://sqs.us-east-1.amazonaws.com/"),
        { ...at, appendSessionToken: true }
      )
    )
    assert.equal(header(signed, "x-amz-security-token"), "tok")
    assert.doesNotMatch(header(signed, "authorization") ?? "", /x-amz-security-token/)
  })

  it("skips an empty session token", async () => {
    const signed = await Effect.runPromise(
      signer({ ...key, sessionToken: Redacted.make("") }).sign(
        HttpClientRequest.get("https://sqs.us-east-1.amazonaws.com/"),
        at
      )
    )
    assert.equal(header(signed, "x-amz-security-token"), undefined)
  })

  it("hashes ArrayBuffer and typed array bodies like the same bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const expected = await authorizationFor(HttpBody.uint8Array(bytes))
    assert.equal(await authorizationFor(HttpBody.raw(bytes.buffer)), expected)
    assert.equal(await authorizationFor(HttpBody.raw(new DataView(bytes.buffer))), expected)
  })

  it("encodes S3 paths once, with or without singleEncode", async () => {
    const request = HttpClientRequest.get("https://b.s3.us-east-1.amazonaws.com/a%20b/%C3%BC")
    const a = await Effect.runPromise(signer(key).sign(request, at))
    const b = await Effect.runPromise(signer(key).sign(request, { ...at, singleEncode: true }))
    assert.equal(header(a, "authorization"), header(b, "authorization"))
  })

  it("fails with SignError on a lone surrogate instead of dying", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        signer(key).sign(
          HttpClientRequest.get("https://sqs.us-east-1.amazonaws.com/", {
            urlParams: { q: "\uD800" }
          })
        )
      )
    )
    assert.ok(error instanceof SignError)
  })
})

/** A fake transport answering attempt `n` (from 0) with `reply(n)`. */
const fakeTransport = (reply: (n: number) => number | "error") =>
  Effect.gen(function* () {
    const requests = yield* Ref.make<Array<HttpClientRequest.HttpClientRequest>>([])
    const client = HttpClient.make((request) =>
      Ref.updateAndGet(requests, (all) => [...all, request]).pipe(
        Effect.flatMap((all) => {
          const r = reply(all.length - 1)
          return r === "error"
            ? Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request })
                })
              )
            : Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: r })))
        })
      )
    )
    return { requests, client }
  })

const withSigned = <A, E>(
  reply: (n: number) => number | "error",
  use: (
    client: Effect.Success<ReturnType<typeof signedClient>>,
    requests: Ref.Ref<Array<HttpClientRequest.HttpClientRequest>>
  ) => Effect.Effect<A, E>,
  retries = 3
) =>
  Effect.gen(function* () {
    const { requests, client: fake } = yield* fakeTransport(reply)
    const client = yield* signedClient({ retries }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, fake),
          AwsSigner.layer(key, { region: "us-east-1" })
        )
      )
    )
    return yield* use(client, requests)
  })

describe("signedClient", () => {
  it("signs each attempt and retries transient responses", async () => {
    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const requests = yield* Ref.make<Array<HttpClientRequest.HttpClientRequest>>([])
        const fake = HttpClient.make((request) =>
          Ref.updateAndGet(requests, (all) => [...all, request]).pipe(
            Effect.map((all) =>
              HttpClientResponse.fromWeb(
                request,
                new Response("ok", { status: all.length < 3 ? 503 : 200 })
              )
            )
          )
        )
        const client = yield* signedClient({ retries: 5 }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HttpClient.HttpClient, fake),
              AwsSigner.layer(
                { accessKeyId: "AKID", secretAccessKey: Redacted.make("secret") },
                { region: "us-east-1" }
              )
            )
          )
        )
        const response = yield* client.get("https://sqs.amazonaws.com/")
        assert.equal(response.status, 200)
        return yield* Ref.get(requests)
      })
    )
    assert.equal(seen.length, 3)
    for (const request of seen) {
      assert.match(
        Option.getOrElse(Headers.get(request.headers, "authorization"), () => ""),
        /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/sqs\/aws4_request/
      )
    }
  })

  it("stops after `retries` retries and returns the last response", async () => {
    const [status, attempts] = await Effect.runPromise(
      withSigned(
        () => 503,
        (client, requests) =>
          Effect.zip(
            Effect.map(client.get("https://sqs.amazonaws.com/"), (r) => r.status),
            Effect.map(Ref.get(requests), (all) => all.length)
          )
      )
    )
    assert.equal(status, 503)
    assert.equal(attempts, 4)
  })

  it("does not retry a transport error, even between transient responses", async () => {
    const [failed, attempts] = await Effect.runPromise(
      withSigned(
        (n) => (n === 0 ? 503 : "error"),
        (client, requests) =>
          Effect.zip(
            Effect.flip(client.post("https://sqs.amazonaws.com/")),
            Effect.map(Ref.get(requests), (all) => all.length)
          )
      )
    )
    assert.ok(HttpClientError.isHttpClientError(failed))
    assert.equal(attempts, 2)
  })

  it("does not retry a stream body", async () => {
    const attempts = await Effect.runPromise(
      withSigned(
        () => 503,
        (client, requests) =>
          client
            .post("https://b.s3.us-east-1.amazonaws.com/k", {
              body: HttpBody.stream(Stream.make(new Uint8Array([1])))
            })
            .pipe(Effect.andThen(Effect.map(Ref.get(requests), (all) => all.length)))
      )
    )
    assert.equal(attempts, 1)
  })

  it("signs changes made with mapRequest on the signed client", async () => {
    const [sent] = await Effect.runPromise(
      withSigned(
        () => 200,
        (client, requests) =>
          client
            .pipe(
              HttpClient.mapRequest(
                HttpClientRequest.prependUrl("https://sqs.us-west-2.amazonaws.com")
              ),
              HttpClient.mapRequest(HttpClientRequest.setHeader("x-amz-meta-a", "1"))
            )
            .get("/")
            .pipe(Effect.andThen(Ref.get(requests)))
      )
    )
    assert.ok(sent)
    assert.match(header(sent, "authorization") ?? "", /SignedHeaders=host;x-amz-date;x-amz-meta-a,/)
  })

  it("cancels discarded response bodies when retrying", async () => {
    let cancelled = 0
    const fake = HttpClient.make((request) =>
      Effect.sync(() => {
        if (cancelled === 0) {
          const stream = new ReadableStream({
            cancel() {
              cancelled += 1
            }
          })
          return HttpClientResponse.fromWeb(request, new Response(stream, { status: 503 }))
        }
        return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }))
      })
    )
    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* signedClient({ retries: 2 })
        const response = yield* client.get("https://sqs.us-east-1.amazonaws.com/")
        return response.status
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HttpClient.HttpClient, fake),
            AwsSigner.layer(key, { region: "us-east-1" })
          )
        )
      )
    )
    assert.equal(status, 200)
    assert.equal(cancelled, 1)
  })
})

describe("code review regressions", () => {
  it("preserves literal plus signs in S3 paths instead of turning them into spaces", async () => {
    const literalPlus = await Effect.runPromise(
      signer(key).sign(HttpClientRequest.get("https://b.s3.us-east-1.amazonaws.com/a+b"), at)
    )
    const encodedPlus = await Effect.runPromise(
      signer(key).sign(HttpClientRequest.get("https://b.s3.us-east-1.amazonaws.com/a%2Bb"), at)
    )
    const space = await Effect.runPromise(
      signer(key).sign(HttpClientRequest.get("https://b.s3.us-east-1.amazonaws.com/a%20b"), at)
    )
    assert.equal(header(literalPlus, "authorization"), header(encodedPlus, "authorization"))
    assert.notEqual(header(literalPlus, "authorization"), header(space, "authorization"))
  })

  it("does not corrupt bucket names ending in dualstack and recognizes bare s3-accelerate", () => {
    assert.deepEqual(guess("https://mydualstack.s3.us-east-1.amazonaws.com/"), ["s3", "us-east-1"])
    assert.deepEqual(guess("https://s3-accelerate.amazonaws.com/"), ["s3", "us-east-1"])
    assert.deepEqual(guess("https://s3-accelerate.dualstack.amazonaws.com/"), ["s3", "us-east-1"])
  })

  it("strips prior authorization and query signatures when re-signing", async () => {
    const s = signer({ ...key, sessionToken: Redacted.make("tok") })
    const base = HttpClientRequest.get("https://sqs.us-east-1.amazonaws.com/")
    const once = await Effect.runPromise(s.sign(base, { ...at, allHeaders: true }))
    const twice = await Effect.runPromise(s.sign(once, { ...at, allHeaders: true }))
    assert.equal(header(twice, "authorization"), header(once, "authorization"))
    assert.doesNotMatch(header(twice, "authorization") ?? "", /SignedHeaders=[^,]*authorization/)

    const onceQuery = await Effect.runPromise(s.sign(base, { ...at, signQuery: true }))
    const twiceQuery = await Effect.runPromise(s.sign(onceQuery, { ...at, signQuery: true }))
    assert.deepEqual([...twiceQuery.urlParams], [...onceQuery.urlParams])

    const onceAppended = await Effect.runPromise(
      s.sign(base, { ...at, appendSessionToken: true, allHeaders: true })
    )
    const twiceAppended = await Effect.runPromise(
      s.sign(onceAppended, { ...at, appendSessionToken: true, allHeaders: true })
    )
    assert.equal(header(twiceAppended, "authorization"), header(onceAppended, "authorization"))
  })

  it("preserves URL fragments in presign", async () => {
    const url = await Effect.runPromise(
      signer(key).presign(
        HttpClientRequest.get("https://b.s3.us-east-1.amazonaws.com/doc.pdf#page=2"),
        at
      )
    )
    assert.equal(url.hash, "#page=2")
  })
})
