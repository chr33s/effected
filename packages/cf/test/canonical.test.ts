import assert from "node:assert/strict"
import { mkdtemp, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Option, Schema } from "effect"
import { apiPropsHash, canonicalProps, layerHashing, matchesLegacyHash } from "../src/canonical.ts"
import {
  DnsName,
  MessageRetention,
  Origin,
  R2Name,
  WorkerDirectory,
  decodeResource
} from "../src/props.ts"
import type { Resource } from "../src/resource.ts"
import type { StateResource } from "../src/state-model.ts"
import { fileStore } from "./fake-api.ts"

/** Seeded Mulberry32 so property tests are reproducible. */
const createRng = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d_2b_79_f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const int = (min: number, max: number): number => Math.floor(next() * (max - min + 1)) + min
  const pick = <A>(items: ReadonlyArray<A>): A => {
    const item = items[int(0, items.length - 1)]
    if (item === undefined) {
      throw new Error("empty array")
    }
    return item
  }
  const stringFrom = (alphabet: string, minLen: number, maxLen: number): string => {
    const length = int(minLen, maxLen)
    let out = ""
    for (let index = 0; index < length; index += 1) {
      out += alphabet[int(0, alphabet.length - 1)] ?? ""
    }
    return out
  }
  const shuffle = <A>(items: ReadonlyArray<A>): Array<A> => {
    const copy = [...items]
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const swap = int(0, index)
      const current = copy[index]
      const target = copy[swap]
      if (current !== undefined && target !== undefined) {
        copy[index] = target
        copy[swap] = current
      }
    }
    return copy
  }
  return { next, int, pick, stringFrom, shuffle }
}

const credentialAlphabet =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789@:/#%?+ -_!"
const databaseAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789-_ %#"
const hostAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
const lowerNum = "abcdefghijklmnopqrstuvwxyz0123456789"
const lowerNumHyphen = "abcdefghijklmnopqrstuvwxyz0123456789-"

const parseOrigin = (value: string) => Option.getOrUndefined(Schema.decodeOption(Origin)(value))
const isR2Name = Schema.is(R2Name)
const isDnsName = Schema.is(DnsName)
const outOfRange = (value: number) => !Schema.is(MessageRetention)(value)

const declarePg = (password: string): Resource => ({
  kind: "hyperdrive",
  logicalName: "Pg",
  physicalName: "shop-pg-staging",
  props: { origin: `postgres://user:${password}@db.internal/app` }
})

const hashPg = (declaration: Resource, previous?: string) =>
  Effect.runPromise(
    decodeResource(declaration).pipe(
      Effect.flatMap((resource) =>
        resource.kind === "hyperdrive"
          ? Effect.all({
              hash: apiPropsHash(resource, declaration, previous),
              legacy: matchesLegacyHash(resource, declaration, previous ?? "")
            })
          : Effect.die("not hyperdrive")
      ),
      Effect.provide(layerHashing)
    )
  )

describe("canonical properties", () => {
  it("Origin round-trips percent-encoded credentials, databases, schemes, and ports", () => {
    const rng = createRng(0x1a_2b_3c_4d)
    const schemes = ["postgres", "postgresql", "mysql"] as const
    for (let trial = 0; trial < 200; trial += 1) {
      const scheme = rng.pick(schemes)
      const user = rng.stringFrom(credentialAlphabet, 1, 20)
      const password = rng.stringFrom(credentialAlphabet, 1, 24)
      const host = `${rng.stringFrom(hostAlphabet, 1, 10)}.internal`
      const database = rng.stringFrom(databaseAlphabet, 1, 16)
      const explicitPort = rng.int(0, 1) === 1
      const port = explicitPort ? rng.int(1, 65_535) : scheme === "mysql" ? 3306 : 5432
      const portPart = explicitPort ? `:${port}` : ""
      const url = `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}${portPart}/${encodeURIComponent(database)}`
      const parsed = parseOrigin(url)
      assert.deepEqual(parsed, {
        scheme,
        user,
        password,
        host,
        port,
        database
      })
    }
  })

  it("Origin rejects malformed percent-encoding, invalid ports, and unsupported schemes", () => {
    assert.equal(parseOrigin("postgres://user:bad%ZZ@db.internal:5432/app"), undefined)
    assert.equal(parseOrigin("postgres://user:pass@db.internal:0/app"), undefined)
    assert.equal(parseOrigin("postgres://user:pass@db.internal:65536/app"), undefined)
    assert.equal(parseOrigin("http://user:pass@db.internal:5432/app"), undefined)
    assert.equal(parseOrigin("postgres://user:pass@db.internal:5432/a/b"), undefined)
    assert.deepEqual(parseOrigin("mysql://u:p@db.internal/mydb")?.port, 3306)
  })

  it("canonicalProps is invariant under key permutation at arbitrary nesting", () => {
    const rng = createRng(0x55_aa_12_34)
    const keys = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]
    for (let trial = 0; trial < 100; trial += 1) {
      const entries = keys.map((key) => [key, rng.int(0, 1000)] as const)
      const nestedEntries = keys.map((key) => [key, rng.stringFrom(lowerNum, 1, 6)] as const)
      const makeProps = () => {
        const inner: Record<string, string> = {}
        const outer: Record<string, number | Record<string, string>> = {}
        for (const [k, v] of rng.shuffle(nestedEntries)) {
          inner[k] = v
        }
        for (const [k, v] of rng.shuffle(entries)) {
          outer[k] = v
        }
        outer["nested"] = inner
        return outer
      }
      const left: Resource = {
        kind: "worker",
        logicalName: "Api",
        physicalName: "api-dev",
        props: makeProps()
      }
      const right: Resource = {
        kind: "worker",
        logicalName: "Api",
        physicalName: "api-dev",
        props: makeProps()
      }
      assert.equal(canonicalProps(left), canonicalProps(right))
    }
  })

  it("R2Name and DnsName accept all valid names and reject invalid ones", () => {
    const rng = createRng(0x99_88_77_66)
    for (let trial = 0; trial < 200; trial += 1) {
      const middleLen = rng.int(1, 61)
      const validR2 =
        rng.stringFrom(lowerNum, 1, 1) +
        rng.stringFrom(lowerNumHyphen, middleLen, middleLen) +
        rng.stringFrom(lowerNum, 1, 1)
      assert.equal(isR2Name(validR2), true, validR2)
      assert.equal(isDnsName(validR2), true, validR2)
    }

    for (let trial = 0; trial < 50; trial += 1) {
      const short = rng.stringFrom(lowerNum, 1, 2)
      assert.equal(isR2Name(short), false)
      assert.equal(isDnsName(short), true)

      const leadingHyphen = `-${rng.stringFrom(lowerNum, 2, 10)}`
      assert.equal(isR2Name(leadingHyphen), false)
      assert.equal(isDnsName(leadingHyphen), false)

      const trailingHyphen = `${rng.stringFrom(lowerNum, 2, 10)}-`
      assert.equal(isR2Name(trailingHyphen), false)
      assert.equal(isDnsName(trailingHyphen), false)

      const tooLong = rng.stringFrom(lowerNum, 64, 70)
      assert.equal(isR2Name(tooLong), false)
      assert.equal(isDnsName(tooLong), false)
    }
  })

  it("MessageRetention accepts integers in [60, 1_209_600] and rejects everything else", () => {
    const rng = createRng(0x42_42_42_42)
    assert.equal(outOfRange(60), false)
    assert.equal(outOfRange(1_209_600), false)
    assert.equal(outOfRange(59), true)
    assert.equal(outOfRange(1_209_601), true)
    assert.equal(outOfRange(Number.NaN), true)
    assert.equal(outOfRange(Number.POSITIVE_INFINITY), true)
    assert.equal(outOfRange(Number.NEGATIVE_INFINITY), true)

    for (let trial = 0; trial < 200; trial += 1) {
      const valid = rng.int(60, 1_209_600)
      assert.equal(outOfRange(valid), false)
      assert.equal(outOfRange(valid + 0.5), true)
      const tooLow = rng.int(-10_000, 59)
      assert.equal(outOfRange(tooLow), true)
      const tooHigh = rng.int(1_209_601, 5_000_000)
      assert.equal(outOfRange(tooHigh), true)
    }
  })

  it("the file store round-trips arbitrary resource sets in deterministic order", async () => {
    const rng = createRng(0xde_ad_be_ef)
    const kinds = ["d1", "hyperdrive", "kv", "queue", "r2"] as const
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-prop-"))
    const store = await fileStore(cwd)
    const key = { app: "shop", stage: "staging" }
    let version: string | undefined

    for (let trial = 0; trial < 25; trial += 1) {
      const count = rng.int(0, 12)
      const seen = new Set<string>()
      const resources: Array<StateResource> = []
      for (let index = 0; index < count; index += 1) {
        const kind = rng.pick(kinds)
        const logicalName = `Res${rng.int(0, 99)}`
        const key = `${kind}:${logicalName}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        resources.push({
          kind,
          logicalName,
          physicalName: `${logicalName.toLowerCase()}-staging`,
          cloudflareId: `id-${index}`,
          propsHash: "{}"
        })
      }

      const shuffled = rng.shuffle(resources)
      version = await Effect.runPromise(store.write(key, shuffled, version))
      const loaded = await Effect.runPromise(store.read(key))

      const expected = [...resources].sort((left, right) =>
        `${left.kind}:${left.logicalName}`.localeCompare(`${right.kind}:${right.logicalName}`)
      )
      assert.deepEqual(loaded, { resources: expected, version })
    }

    const files = await readdir(path.join(cwd, ".effected-cf", "shop"))
    assert.deepEqual(files, ["staging.json"])
  })

  it("salts and stretches a Hyperdrive origin's hash, and still recognizes the 0.1.0 one", async () => {
    const old = '{"origin":"32fda8e17b47849d88503202436bf4857b35f0416ac6f3170f108b2769a82211"}'

    const first = await hashPg(declarePg("secret"))
    assert.match(first.hash, /^\{"origin":"\$pbkdf2-sha256\$i=600000,l=32\$/)
    assert.notEqual((await hashPg(declarePg("secret"))).hash, first.hash)
    assert.equal((await hashPg(declarePg("secret"), first.hash)).hash, first.hash)
    assert.notEqual((await hashPg(declarePg("rotated"), first.hash)).hash, first.hash)

    const upgraded = await hashPg(declarePg("secret"), old)
    assert.equal(upgraded.legacy, true)
    assert.match(upgraded.hash, /pbkdf2/)
    assert.equal((await hashPg(declarePg("rotated"), old)).legacy, false)

    // A cost state names is not run: this one would take hours.
    const costly = first.hash.replace("i=600000", "i=2147483647")
    assert.match((await hashPg(declarePg("secret"), costly)).hash, /i=600000/)

    // A malformed hash with valid params rehashes instead of dying on verify.
    const malformedHash = JSON.stringify({
      origin: "$pbkdf2-sha256$i=600000,l=32$not-valid-base64$!!!"
    })
    assert.match((await hashPg(declarePg("secret"), malformedHash)).hash, /i=600000/)
  })

  it("WorkerDirectory rejects NUL and CR characters", () => {
    const isValidDir = Schema.is(WorkerDirectory)
    assert.equal(isValidDir("workers/api"), true)
    assert.equal(isValidDir("workers/api\0bad"), false)
    assert.equal(isValidDir("workers/api\rbad"), false)
  })
})
