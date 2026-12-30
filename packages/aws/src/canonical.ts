import { DateTime, Option, Redacted } from "effect"
import type { UrlParams } from "effect/http"
import { Headers } from "effect/http"

/** Hosts whose first label is not the signing name. */
const HOST_SERVICES: ReadonlyMap<string, string> = new Map([
  ["appstream2", "appstream"],
  ["cloudhsmv2", "cloudhsm"],
  ["email", "ses"],
  ["marketplace", "aws-marketplace"],
  ["mobile", "AWSMobileHubService"],
  ["pinpoint", "mobiletargeting"],
  ["queue", "sqs"],
  ["git-codecommit", "codecommit"],
  ["mturk-requester-sandbox", "mturk-requester"],
  ["personalize-runtime", "personalize"]
])

/** Headers left out of the signature unless `allHeaders` is set. Proxies and clients may change them. */
export const UNSIGNABLE_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "content-type",
  "content-length",
  "user-agent",
  "presigned-expires",
  "expect",
  "x-amzn-trace-id",
  "range",
  "connection"
])

export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD"

/** `encodeURIComponent` leaves `!'()*` alone; SigV4 wants them escaped. */
const encodeRfc3986 = (s: string): string =>
  s.replaceAll(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

const encodeComponent = (s: string): string => encodeRfc3986(encodeURIComponent(s))

/** `[service, region]` from the host, the same guesses aws4fetch makes. Either may be `""`. */
export const guessServiceRegion = (
  url: URL,
  headers: Headers.Headers
): readonly [service: string, region: string] => {
  const { hostname, pathname } = url

  if (hostname.endsWith(".on.aws")) {
    const m = hostname.match(/^[^.]{1,63}\.lambda-url\.([^.]{1,63})\.on\.aws$/)
    return m ? ["lambda", m[1] ?? ""] : ["", ""]
  }
  if (hostname.endsWith(".r2.cloudflarestorage.com")) {
    return ["s3", "auto"]
  }
  if (hostname.endsWith(".backblazeb2.com")) {
    const m = hostname.match(/^(?:[^.]{1,63}\.)?s3\.([^.]{1,63})\.backblazeb2\.com$/)
    return m ? ["s3", m[1] ?? ""] : ["", ""]
  }

  const m = hostname
    .replace(/(?:^|\.)dualstack\./, (match) => (match.startsWith(".") ? "." : ""))
    .match(/([^.]{1,63})\.(?:([^.]{1,63})\.)?amazonaws\.com(?:\.cn)?$/)
  let service = m?.[1] ?? ""
  let region = m?.[2]

  if (region === "us-gov") {
    region = "us-gov-west-1"
  } else if (region === "s3" || region === "s3-accelerate" || service === "s3-accelerate") {
    region = "us-east-1"
    service = "s3"
  } else if (service === "iot") {
    service = hostname.startsWith("iot.")
      ? "execute-api"
      : hostname.startsWith("data.jobs.iot.")
        ? "iot-jobs-data"
        : pathname === "/mqtt"
          ? "iotdevicegateway"
          : "iotdata"
  } else if (service === "autoscaling") {
    const target = Option.getOrElse(Headers.get(headers, "x-amz-target"), () => "").split(".")[0]
    if (target === "AnyScaleFrontendService") {
      service = "application-autoscaling"
    } else if (target === "AnyScaleScalingPlannerFrontendService") {
      service = "autoscaling-plans"
    }
  } else if (region === undefined && service.startsWith("s3-")) {
    region = service.slice(3).replace(/^fips-|^external-1/, "")
    service = "s3"
  } else if (service.endsWith("-fips")) {
    service = service.slice(0, -5)
  } else if (region && /-\d$/.test(service) && !/-\d$/.test(region)) {
    ;[service, region] = [region, service]
  }

  return [HOST_SERVICES.get(service) ?? service, region ?? ""]
}

/** Sorted, RFC 3986 encoded query. S3 signs only the first value of a repeated key. */
export const canonicalQuery = (params: UrlParams.UrlParams, service: string): string => {
  const seen = new Set<string>()
  const pairs: Array<readonly [string, string]> = []
  for (const [key, raw] of params) {
    if (key === "") {
      continue
    }
    if (service === "s3") {
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
    }
    const value = Redacted.isRedacted(raw) ? Redacted.value(raw) : raw
    pairs.push([encodeComponent(key), encodeComponent(value)])
  }
  return pairs
    .sort(([a, b], [c, d]) => (a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&")
}

/**
 * S3 signs the decoded path, encoded once. Other services collapse repeated slashes and encode the
 * URL's already encoded path a second time, unless `singleEncode` is set.
 */
export const canonicalPath = (url: URL, service: string, singleEncode: boolean): string => {
  if (service === "s3") {
    return encodeRfc3986(encodeURIComponent(decodeS3Path(url.pathname)).replaceAll("%2F", "/"))
  }
  const path = url.pathname.replaceAll(/\/+/g, "/")
  return encodeRfc3986(singleEncode ? path : encodeURIComponent(path).replaceAll("%2F", "/"))
}

const decodeS3Path = (pathname: string): string => {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/** Sorted, lowercase names to sign. `host` is always included. */
export const signedHeaderNames = (
  headers: Headers.Headers,
  allHeaders: boolean
): ReadonlyArray<string> =>
  ["host", ...Object.keys(headers)]
    .filter((name) => allHeaders || !UNSIGNABLE_HEADERS.has(name))
    .sort()

export const canonicalHeaders = (
  names: ReadonlyArray<string>,
  headers: Headers.Headers,
  host: string
): string =>
  names
    .map((name) => {
      const value = name === "host" ? host : Option.getOrElse(Headers.get(headers, name), () => "")
      return `${name}:${value.trim().replaceAll(/\s+/g, " ")}`
    })
    .join("\n")

/** `20150830T123600Z` */
export const formatDatetime = (now: DateTime.Utc): string =>
  DateTime.formatIso(now).replaceAll(/[:-]|\.\d+/g, "")
