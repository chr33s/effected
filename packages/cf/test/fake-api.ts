import { NodeServices } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { Account } from "../src/account.ts"
import { CloudflareClient } from "../src/client.ts"
import type { CloudflareApi, VectorizeMetric } from "../src/client.ts"
import type { D1StateOptions } from "../src/d1-state.ts"
import { D1StateStore, FileStateStore } from "../src/index.ts"
import { StateStore } from "../src/state-model.ts"

export const httpError = (status: number, codes: ReadonlyArray<number> = []) =>
  Object.assign(new Error(`status ${status}`), {
    status,
    errors: codes.map((code) => ({ code, message: `code ${code}` }))
  })

export const fakeApi = () => {
  const buckets = new Map<string, { readonly name: string }>()
  /** CORS rules by bucket name, as the last update put them. */
  const cors = new Map<string, ReadonlyArray<unknown>>()
  /** Lifecycle rules by bucket name, as the last update put them. */
  const lifecycle = new Map<string, ReadonlyArray<unknown>>()
  const indexes = new Map<
    string,
    {
      readonly name: string
      readonly config: { readonly dimensions: number; readonly metric: VectorizeMetric }
    }
  >()
  const namespaces = new Map<string, { readonly id: string; readonly title: string }>()
  const databases = new Map<string, { readonly uuid: string; readonly name: string }>()
  const queues = new Map<
    string,
    { readonly queue_id: string; readonly queue_name: string; retention: number | undefined }
  >()
  let queueCounter = 0
  const configs = new Map<
    string,
    {
      readonly id: string
      readonly name: string
      origin: {
        readonly database: string
        readonly host: string
        readonly password: string
        readonly port: number
        readonly scheme: "postgres" | "postgresql" | "mysql"
        readonly user: string
      }
      caching?: {
        readonly disabled?: boolean
        readonly max_age?: number
        readonly stale_while_revalidate?: number
      }
    }
  >()
  const scripts = new Map<string, { deployments: Array<{ id: string; created_on: string }> }>()
  let deploymentCounter = 0
  /** What `cf deploy` does to the account: a new deployment, newest first. */
  const deploy = (name: string) => {
    deploymentCounter += 1
    const deployment = {
      id: `deployment-${deploymentCounter}`,
      created_on: new Date(deploymentCounter * 1000).toISOString()
    }
    const script = scripts.get(name) ?? { deployments: [] }
    script.deployments.unshift(deployment)
    scripts.set(name, script)
    return deployment.id
  }
  /** Durable Object classes each script exports, as `cf deploy` would create them. */
  const classes: Array<{ readonly class: string; readonly script: string }> = []
  const deleted: Array<string> = []
  /** Scripts deleted with `force`. */
  const forced: Array<string> = []
  const client: CloudflareApi = {
    r2: {
      buckets: {
        create: async (params) => {
          if (buckets.has(params.name)) {
            throw httpError(409)
          }
          const bucket = { name: params.name }
          buckets.set(params.name, bucket)
          return bucket
        },
        list: async () => ({ buckets: [...buckets.values()] }),
        delete: async (name) => {
          if (!buckets.has(name)) {
            throw httpError(404)
          }
          buckets.delete(name)
          cors.delete(name)
          lifecycle.delete(name)
          deleted.push(`r2:${name}`)
        },
        cors: {
          update: async (name, params) => {
            if (!buckets.has(name)) {
              throw httpError(404, [10_006])
            }
            cors.set(name, params.rules ?? [])
          },
          delete: async (name) => {
            if (!buckets.has(name)) {
              throw httpError(404, [10_006])
            }
            if (!cors.has(name)) {
              throw httpError(404, [10_059])
            }
            cors.delete(name)
          }
        },
        lifecycle: {
          update: async (name, params) => {
            if (!buckets.has(name)) {
              throw httpError(404, [10_006])
            }
            const rules = params.rules ?? []
            if (rules.length === 0) {
              lifecycle.delete(name)
            } else {
              lifecycle.set(name, rules)
            }
          }
        }
      }
    },
    vectorize: {
      indexes: {
        create: async (params) => {
          if (indexes.has(params.name)) {
            throw httpError(409, [3002])
          }
          const index = { name: params.name, config: { ...params.config } }
          indexes.set(params.name, index)
          return index
        },
        async *list() {
          yield* indexes.values()
        },
        delete: async (name) => {
          if (!indexes.has(name)) {
            throw httpError(404, [3000])
          }
          indexes.delete(name)
          deleted.push(`vectorize:${name}`)
        }
      }
    },
    kv: {
      namespaces: {
        create: async (params) => {
          for (const namespace of namespaces.values()) {
            if (namespace.title === params.title) {
              throw httpError(400, [10_014])
            }
          }
          const namespace = { id: `kv-${params.title}`, title: params.title }
          namespaces.set(namespace.id, namespace)
          return namespace
        },
        async *list() {
          yield* namespaces.values()
        },
        delete: async (id) => {
          if (!namespaces.has(id)) {
            throw httpError(404)
          }
          namespaces.delete(id)
          deleted.push(`kv:${id}`)
        }
      }
    },
    d1: {
      database: {
        create: async (params) => {
          for (const database of databases.values()) {
            if (database.name === params.name) {
              throw httpError(409)
            }
          }
          const database = { uuid: `d1-${params.name}`, name: params.name }
          databases.set(database.uuid, database)
          return database
        },
        async *list() {
          yield* databases.values()
        },
        delete: async (id) => {
          if (!databases.has(id)) {
            throw httpError(404)
          }
          databases.delete(id)
          deleted.push(`d1:${id}`)
        },
        // oxlint-disable-next-line require-yield -- account resources never query D1
        async *query() {
          throw new Error("the account fake does not run D1 queries")
        }
      }
    },
    queues: {
      create: async (params) => {
        for (const queue of queues.values()) {
          if (queue.queue_name === params.queue_name) {
            throw httpError(409)
          }
        }
        queueCounter += 1
        const queue = {
          queue_id: `queue-${queueCounter}`,
          queue_name: params.queue_name,
          retention: params.settings?.message_retention_period
        }
        queues.set(queue.queue_id, queue)
        return queue
      },
      async *list() {
        yield* queues.values()
      },
      delete: async (id) => {
        if (!queues.has(id)) {
          throw httpError(404)
        }
        queues.delete(id)
        deleted.push(`queue:${id}`)
      },
      edit: async (id, params) => {
        const queue = queues.get(id)
        if (queue === undefined) {
          throw httpError(404)
        }
        queue.retention = params.settings?.message_retention_period
      }
    },
    hyperdrive: {
      configs: {
        create: async (params) => {
          for (const config of configs.values()) {
            if (config.name === params.name) {
              throw httpError(409)
            }
          }
          const config = {
            id: `hyperdrive-${params.name}`,
            name: params.name,
            origin: params.origin,
            ...(params.caching === undefined ? null : { caching: params.caching })
          }
          configs.set(config.id, config)
          return { id: config.id }
        },
        async *list() {
          yield* configs.values()
        },
        update: async (id, params) => {
          const config = configs.get(id)
          if (config === undefined) {
            throw httpError(404)
          }
          config.origin = params.origin
          if (params.caching === undefined) {
            delete config.caching
          } else {
            config.caching = params.caching
          }
        },
        delete: async (id) => {
          if (!configs.has(id)) {
            throw httpError(404)
          }
          configs.delete(id)
          deleted.push(`hyperdrive:${id}`)
        }
      }
    },
    durableObjects: {
      namespaces: {
        async *list() {
          yield* classes
        }
      }
    },
    workers: {
      scripts: {
        delete: async (name, params) => {
          if (!scripts.has(name)) {
            throw httpError(404, [10_007])
          }
          // Cloudflare refuses to delete a script that implements Durable Objects without force.
          const implemented = classes.filter((namespace) => namespace.script === name)
          if (implemented.length > 0 && params.force !== true) {
            throw httpError(400, [10_064])
          }
          for (const namespace of implemented) {
            classes.splice(classes.indexOf(namespace), 1)
          }
          scripts.delete(name)
          deleted.push(`worker:${name}`)
          if (params.force === true) {
            forced.push(name)
          }
        },
        deployments: {
          list: async (name) => {
            const script = scripts.get(name)
            if (script === undefined) {
              throw httpError(404, [10_007])
            }
            return { result: { deployments: [...script.deployments] } }
          }
        }
      }
    }
  }
  return {
    client,
    buckets,
    cors,
    lifecycle,
    indexes,
    namespaces,
    databases,
    queues,
    configs,
    scripts,
    classes,
    deploy,
    deleted,
    forced
  }
}

export const files = (cwd: string) =>
  FileStateStore.layer(cwd).pipe(Layer.provideMerge(NodeServices.layer))

export const fileStore = (cwd: string) =>
  Effect.runPromise(Effect.service(StateStore).pipe(Effect.provide(files(cwd))))

/** `Account` on a fake client, the way an app provides `CloudflareClient.layerConfig`. */
export const account = (client: CloudflareApi) =>
  Account.layer.pipe(Layer.provide(CloudflareClient.layer(client, "account")))

export const d1Layer = (client: CloudflareApi, options?: D1StateOptions) =>
  D1StateStore.layer(options).pipe(Layer.provide(CloudflareClient.layer(client, "account")))

export const d1Store = (client: CloudflareApi, options?: D1StateOptions) =>
  Effect.runPromise(Effect.service(StateStore).pipe(Effect.provide(d1Layer(client, options))))
