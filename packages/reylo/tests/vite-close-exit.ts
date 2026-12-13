import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createDev, fixture, loadPlugin, seed } from "./vite-helpers.ts"

const plugin = await loadPlugin()
const { dir, db } = fixture()

seed(db, "create table accounts (id integer primary key, name text not null);\n")

writeFileSync(join(dir, "find_user.sql"), "select id, name from accounts where id = :id\n")

writeFileSync(
  join(dir, "app.ts"),
  `import findUser from "./find_user.sql"\nexport default findUser\n`
)

const server = await createDev(dir, plugin())

await server.ssrLoadModule("/app.ts")

await server.close()
