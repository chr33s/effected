/**
 * Turns a Polaris stylesheet dump (from `scripts/dump.js`) into
 * `src/polaris.css`, light-DOM CSS for the markup the view functions draw.
 *
 *   node scripts/build-css.ts polaris-dump.json
 *
 * Each web component's shadow CSS is wrapped in
 * `@scope ([data-p="<name>"], [data-p-tree="<name>"]) to (...)`. The view
 * functions draw the same elements and classes as the shadow root, under a
 * host element with `data-p`, so the same rules apply. The scope's lower
 * bound stands in for the shadow boundary: a rule stops at nested hosts and
 * at the caller's content in a `<slot>`. Where a component puts its own
 * elements in the slot of a component it draws, such as the `<label>` a
 * switch puts in a grid, that element has `data-p-tree` and starts the
 * outer component's scope again.
 *
 * - `:host` becomes `[data-p="<name>"]`, `:host(X)` `[data-p="<name>"]:is(X)`
 *   and `:host-context(X)` matches the host or an ancestor.
 * - `X::slotted(Y)` becomes `X > :is(Y)`, `slot > :is(Y)` without `X`, in a
 *   second scope that reaches the slotted elements but not inside them.
 * - Type selectors for Polaris tags, such as `s-text-field`, become
 *   `[data-p="text-field"]`.
 * - The build's hash suffix on custom properties is dropped, so the tokens
 *   are `--p-space-400`, `--p-color-bg-surface` and so on.
 * - Keyframes get the component's prefix, since names repeat across
 *   components.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { Schema } from "effect"

const Dump = Schema.Struct({
  version: Schema.NullOr(Schema.String),
  tokens: Schema.Array(Schema.String),
  components: Schema.Record(Schema.String, Schema.String)
})

const decodeDump = Schema.decodeUnknownSync(Schema.fromJsonString(Dump))

type Node =
  | { readonly kind: "rule"; readonly selector: string; readonly body: string }
  | { readonly kind: "at"; readonly prelude: string; readonly children: ReadonlyArray<Node> }
  | { readonly kind: "raw"; readonly text: string }

// At-rules whose block holds declarations or keyframe selectors, not rules.
const opaqueAtRules = /^@(keyframes|font-face|property|counter-style|page|font-feature-values)\b/

const skipString = (css: string, index: number): number => {
  const quote = css[index]
  let i = index + 1
  while (i < css.length && css[i] !== quote) {
    i += css[i] === "\\" ? 2 : 1
  }
  return i
}

const matchingBrace = (css: string, open: number): number => {
  let depth = 0
  for (let i = open; i < css.length; i++) {
    const char = css[i]
    if (char === '"' || char === "'") {
      i = skipString(css, i)
    } else if (char === "{") {
      depth++
    } else if (char === "}" && --depth === 0) {
      return i
    }
  }
  throw new Error(`Unbalanced block at ${open}`)
}

const parse = (css: string): Array<Node> => {
  const nodes: Array<Node> = []
  let i = 0
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i] ?? "")) {
      i++
    }
    if (i >= css.length) {
      break
    }
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2)
      i = end === -1 ? css.length : end + 2
      continue
    }
    let j = i
    while (j < css.length && css[j] !== "{" && css[j] !== ";") {
      if (css[j] === '"' || css[j] === "'") {
        j = skipString(css, j)
      }
      j++
    }
    const prelude = css.slice(i, j).trim()
    if (css[j] === ";" || j >= css.length) {
      if (prelude !== "") {
        nodes.push({ kind: "raw", text: `${prelude};` })
      }
      i = j + 1
      continue
    }
    const close = matchingBrace(css, j)
    const body = css.slice(j + 1, close)
    if (prelude.startsWith("@") && !opaqueAtRules.test(prelude)) {
      nodes.push({ kind: "at", prelude, children: parse(body) })
    } else if (prelude.startsWith("@")) {
      nodes.push({ kind: "raw", text: `${prelude} {${body}}` })
    } else {
      nodes.push({ kind: "rule", selector: prelude, body: body.trim() })
    }
    i = close + 1
  }
  return nodes
}

/** Splits at top-level commas, outside parentheses, brackets and strings. */
const splitList = (list: string): Array<string> => {
  const parts: Array<string> = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    const char = list[i]
    if (char === '"' || char === "'") {
      i = skipString(list, i)
    } else if (char === "(" || char === "[") {
      depth++
    } else if (char === ")" || char === "]") {
      depth--
    } else if (char === "," && depth === 0) {
      parts.push(list.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(list.slice(start).trim())
  return parts.filter((part) => part !== "")
}

/** Replaces `name(arg)` calls with `replace(arg, before)`, balancing parentheses. */
const replaceCalls = (
  selector: string,
  name: string,
  replace: (arg: string, before: string) => { readonly text: string; readonly consumed: number }
): string => {
  let out = ""
  let i = 0
  for (;;) {
    const at = selector.indexOf(`${name}(`, i)
    if (at === -1) {
      return out + selector.slice(i)
    }
    let depth = 0
    let end = at + name.length
    for (; end < selector.length; end++) {
      if (selector[end] === "(") {
        depth++
      } else if (selector[end] === ")" && --depth === 0) {
        break
      }
    }
    const before = out + selector.slice(i, at)
    const { consumed, text } = replace(selector.slice(at + name.length + 1, end), before)
    out = before.slice(0, before.length - consumed) + text
    i = end + 1
  }
}

const tagSelector = /(^|[\s>+~(,])s-([a-z][a-z0-9-]*)(?![\w-])/g

const rewriteTags = (selector: string): string =>
  outsideBrackets(selector, (chunk) =>
    chunk.replaceAll(tagSelector, (_m, lead: string, name: string) => `${lead}[data-p="${name}"]`)
  )

/**
 * Where Polaris draws a native control, the kit draws an ARIA one: a
 * `<button role="checkbox">` for an `<input type="checkbox">`, a
 * `<button role="combobox">` for a `<select>`. These type selectors also
 * match the kit's element, and the state pseudo-classes its ARIA state.
 */
/** Selectors to match in place of type selectors, by type. */
interface Aliases {
  readonly [type: string]: string
}

/** The type aliases of each component that has any. */
interface TypeAliases {
  readonly [component: string]: Aliases
}

const typeAliases: TypeAliases = {
  checkbox: { input: `:is(input, [role="checkbox"])` },
  "choice-list": { input: `:is(input, [role="checkbox"])` },
  switch: { input: `:is(input, [role="switch"])` },
  select: { select: `:is(select, [role="combobox"])`, label: `:is(label, div.label)` }
}

const stateAliases: ReadonlyArray<readonly [RegExp, string]> = [
  [/:checked(?![\w-])/g, `:is(:checked, [aria-checked="true"])`],
  [/:indeterminate(?![\w-])/g, `:is(:indeterminate, [aria-checked="mixed"])`],
  [/:disabled(?![\w-])/g, `:is(:disabled, [aria-disabled="true"])`]
]

/** Applies `replace` to the parts of a selector outside attribute brackets. */
const outsideBrackets = (selector: string, replace: (chunk: string) => string): string => {
  let out = ""
  let depth = 0
  let chunk = ""
  for (const char of selector) {
    if (char === "[") {
      if (depth === 0) {
        out += replace(chunk)
        chunk = ""
      }
      depth++
    }
    if (depth > 0) {
      out += char
    } else {
      chunk += char
    }
    if (char === "]") {
      depth--
    }
  }
  return out + replace(chunk)
}

const aliasTypes = (
  selector: string,
  aliases: Readonly<Record<string, string>> | undefined
): string => {
  if (aliases === undefined) {
    return selector
  }
  return outsideBrackets(selector, (chunk) => {
    let out = chunk
    for (const [type, alias] of Object.entries(aliases)) {
      out = out.replaceAll(new RegExp(`(^|[\\s>+~(,])${type}(?![\\w-])`, "g"), `$1${alias}`)
    }
    return out
  })
}

interface Selector {
  readonly text: string
  readonly slotted: boolean
  /** `:host` or `:host(X)` alone: the rule styles the host element itself. */
  readonly host: boolean
}

const hostSubject = (selector: string): boolean => {
  if (!selector.startsWith(":host")) {
    return false
  }
  let i = ":host".length
  if (selector[i] === "(") {
    let depth = 0
    for (; i < selector.length; i++) {
      if (selector[i] === "(") {
        depth++
      } else if (selector[i] === ")" && --depth === 0) {
        break
      }
    }
    i++
  }
  return (
    i >= selector.length || /^(:not\([^)]*\)|:hover|:focus[\w-]*|:active)*$/.test(selector.slice(i))
  )
}

const rewriteSelector = (
  selector: string,
  host: string,
  aliases?: Readonly<Record<string, string>>
): Selector | null => {
  if (selector.includes("::part(")) {
    return null
  }
  let slotted = false
  let text = replaceCalls(selector, "::slotted", (arg, before) => {
    slotted = true
    // The compound right before `::slotted`, such as `slot[name="x"]`, or none.
    const compound = /[^\s>+~]*$/.exec(before)?.[0] ?? ""
    return {
      text: `${compound === "" ? "slot" : compound} > :is(${arg})`,
      consumed: compound.length
    }
  })
  text = replaceCalls(text, ":host-context", (arg) => ({
    text: `:is(:is(${arg}) ${host}, ${host}:is(${arg}))`,
    consumed: 0
  }))
  text = replaceCalls(text, ":host", (arg) => ({ text: `${host}:is(${arg})`, consumed: 0 }))
  text = text.replaceAll(/:host(?![\w-])/g, host)
  text = aliasTypes(rewriteTags(text), aliases)
  // Polaris's overlay is the top-layer popover itself. The kit's popup sits in
  // a positioner or a portal, which carries `data-open` while it is shown.
  text = outsideBrackets(text, (chunk) =>
    chunk.replaceAll(/:popover-open(?![\w-])/g, `:is(:popover-open, [data-open])`)
  )
  if (aliases !== undefined) {
    text = outsideBrackets(text, (chunk) =>
      stateAliases.reduce((acc, [from, to]) => acc.replace(from, to), chunk)
    )
  }
  const self = !slotted && hostSubject(selector.trim())
  return { text: self ? `:scope${text}` : anchor(text), slotted, host: self }
}

/**
 * Inside `@scope`, a selector without `:scope` only matches the root's
 * descendants. Polaris's rules also match the root, where a `data-p-tree`
 * element is the root, so the subject takes `:where(:scope, :scope *)`,
 * before any pseudo-element.
 */
const anchor = (selector: string): string => {
  let depth = 0
  let at = -1
  for (let i = 0; i < selector.length; i++) {
    const char = selector[i]
    if (char === "(" || char === "[") {
      depth++
    } else if (char === ")" || char === "]") {
      depth--
    } else if (depth === 0 && char === ":" && selector[i + 1] === ":" && at === -1) {
      at = i
    } else if (depth === 0 && /[\s>+~]/.test(char ?? "") && at !== -1) {
      at = -1
    }
  }
  const where = ":where(:scope, :scope *)"
  return at === -1 ? selector + where : selector.slice(0, at) + where + selector.slice(at)
}

const indent = (text: string, depth: number) =>
  text
    .split("\n")
    .map((line) => "  ".repeat(depth) + line)
    .join("\n")

interface Partition {
  readonly tree: Array<Node>
  readonly slotted: Array<Node>
  readonly hosts: Array<Node>
}

/** Splits rules into the ones for the shadow tree and the ones for slotted elements. */
const partition = (
  nodes: ReadonlyArray<Node>,
  host: string,
  aliases?: Readonly<Record<string, string>>
): Partition => {
  const tree: Array<Node> = []
  const slotted: Array<Node> = []
  const hosts: Array<Node> = []
  for (const node of nodes) {
    if (node.kind === "rule") {
      const selectors = splitList(node.selector)
        .map((s) => rewriteSelector(s, host, aliases))
        .filter((s) => s !== null)
      const own = selectors.filter((s) => !s.slotted && !s.host).map((s) => s.text)
      const assigned = selectors.filter((s) => s.slotted).map((s) => s.text)
      const self = selectors.filter((s) => s.host).map((s) => s.text)
      if (own.length > 0) {
        tree.push({ kind: "rule", selector: own.join(", "), body: node.body })
      }
      if (assigned.length > 0) {
        slotted.push({ kind: "rule", selector: assigned.join(", "), body: node.body })
      }
      if (self.length > 0) {
        hosts.push({ kind: "rule", selector: self.join(", "), body: node.body })
      }
    } else if (node.kind === "at") {
      const inner = partition(node.children, host, aliases)
      if (inner.tree.length > 0) {
        tree.push({ ...node, children: inner.tree })
      }
      if (inner.slotted.length > 0) {
        slotted.push({ ...node, children: inner.slotted })
      }
      if (inner.hosts.length > 0) {
        hosts.push({ ...node, children: inner.hosts })
      }
    } else {
      tree.push(node)
    }
  }
  return { tree, slotted, hosts }
}

const print = (nodes: ReadonlyArray<Node>, depth: number): string =>
  nodes
    .map((node) => {
      switch (node.kind) {
        case "rule":
          return indent(`${node.selector} { ${node.body} }`, depth)
        case "raw":
          return indent(node.text, depth)
        case "at":
          return `${indent(`${node.prelude} {`, depth)}\n${print(node.children, depth + 1)}\n${indent("}", depth)}`
        default:
          return ""
      }
    })
    .join("\n")

const hoistKeyframes = (
  nodes: ReadonlyArray<Node>,
  prefix: string,
  out: Array<string>
): Array<Node> =>
  nodes.flatMap((node): Array<Node> => {
    if (node.kind === "raw" && node.text.startsWith("@keyframes")) {
      out.push(node.text.replace(/^@keyframes\s+([\w-]+)/, `@keyframes ${prefix}-$1`))
      return []
    }
    if (node.kind === "at") {
      return [{ ...node, children: hoistKeyframes(node.children, prefix, out) }]
    }
    return [node]
  })

const renameAnimations = (css: string, names: ReadonlyArray<string>, prefix: string): string =>
  names.length === 0
    ? css
    : css.replaceAll(
        /(animation(?:-name)?\s*:)([^;}]*)/g,
        (_m, property: string, value: string) =>
          property +
          value.replaceAll(
            new RegExp(`(?<![\\w-])(${names.join("|")})(?![\\w-])`, "g"),
            `${prefix}-$1`
          )
      )

// The three rules every shadow root starts with. They are written once for
// every host.
const baseRules = [
  ":host { display: contents; }",
  ":host, :host *, :host ::after, :host ::before { box-sizing: border-box; }"
]

// A nested host is in its parent's tree, so the parent's rules reach it,
// but its own shadow tree, everything inside it, is not.
const treeEnd = ":scope slot > *, :scope [data-p] > *"
const slottedEnd = ":scope slot > * *, :scope [data-p]:not(slot > *) > *"

const tokenNodes = (nodes: ReadonlyArray<Node>): Array<Node> =>
  nodes.flatMap((node): Array<Node> => {
    if (node.kind === "rule") {
      const selectors = splitList(node.selector).filter((s) => !s.includes("::part("))
      // polaris.js puts `p-partial-theme-admin-next` on `<html>`, so that
      // theme is the default here. The dark theme stays opt-in by class.
      const theme = selectors.some((s) => s.includes("p-partial-theme-admin-next-dark"))
        ? [".p-partial-theme-admin-next-dark"]
        : selectors.some((s) => s.includes("p-partial-theme-admin-next"))
          ? [":root", ".p-partial-theme-admin-next", ".p-partial-theme-admin-next-light"]
          : selectors
      return theme.length > 0 ? [{ ...node, selector: theme.join(", ") }] : []
    }
    if (node.kind === "at") {
      const children = tokenNodes(node.children)
      return children.length > 0 ? [{ ...node, children }] : []
    }
    return [node]
  })

const main = () => {
  const [
    input = "polaris-dump.json",
    output = new URL("../src/polaris.css", import.meta.url).pathname
  ] = process.argv.slice(2)
  const dump = decodeDump(readFileSync(input, "utf8"))
  const all = [...dump.tokens, ...Object.values(dump.components)].join("\n")
  const hash = /--s-condition-true-([a-z0-9]+)\s*:/.exec(all)?.[1]
  const unhash = (css: string) => (hash === undefined ? css : css.replaceAll(`-${hash}`, ""))

  const keyframes: Array<string> = []
  const tokens = print(tokenNodes(parse(unhash(dump.tokens.join("\n")))), 0)

  let base = ""
  let baseHost = ""
  const scopes: Array<string> = []
  const hostScopes: Array<string> = []
  for (const [tag, raw] of Object.entries(dump.components).sort(([a], [b]) => a.localeCompare(b))) {
    const name = tag.replace(/^s-/, "")
    let css = unhash(raw)
    const nodes = parse(css)
    // The first three rules are the same in every component.
    const head = nodes.slice(0, 3)
    if (
      head.length === 3 &&
      head.every((n) => n.kind === "rule") &&
      print(head.slice(0, 2), 0) === baseRules.join("\n")
    ) {
      if (base === "") {
        const parts = partition(head, ":scope")
        base = print(parts.tree, 1)
        baseHost = print(parts.hosts, 2)
      }
      css = print(nodes.slice(3), 0)
    }
    const names = [...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1] ?? "")
    const prefix = `p-${name}`
    const local = hoistKeyframes(parse(renameAnimations(css, names, prefix)), prefix, keyframes)
    const { hosts, slotted, tree } = partition(local, `[data-p="${name}"]`, typeAliases[name])
    const roots = `[data-p="${name}"], [data-p-tree="${name}"]`
    if (tree.length > 0) {
      scopes.push(`@scope (${roots}) to (${treeEnd}) {\n${print(tree, 1)}\n}`)
    }
    if (slotted.length > 0) {
      scopes.push(`@scope (${roots}) to (${slottedEnd}) {\n${print(slotted, 1)}\n}`)
    }
    if (hosts.length > 0) {
      hostScopes.push(`  @scope (${roots}) to (${treeEnd}) {\n${print(hosts, 2)}\n  }`)
    }
  }

  writeFileSync(
    output,
    [
      `/*\n * Generated by scripts/build-css.ts from Polaris web components ${dump.version ?? ""}.\n * Do not edit by hand.\n */`,
      "/* Tokens */",
      tokens,
      "/* Keyframes */",
      ...keyframes,
      "/*",
      " * The kit's ARIA controls are buttons where Polaris has native inputs.",
      " * Clear the browser's button styles, below Polaris's own rules.",
      " */",
      "@layer polaris-reset {",
      `  :where([data-p]) button:is([role="checkbox"], [role="radio"], [role="switch"], [role="combobox"]) { margin: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; appearance: none; }`,
      "}",
      "/*",
      " * A component's rules for its own host element. In a shadow root these",
      " * lose to the styles of the tree around the host, so they are in a layer.",
      " */",
      `@layer polaris-host {\n  @scope ([data-p]) to (${treeEnd}) {\n${baseHost}\n  }\n${hostScopes.join("\n")}\n}`,
      "/* Every host */",
      `@scope ([data-p]) to (${treeEnd}) {\n${base}\n}`,
      `@scope ([data-p-tree]) to (${treeEnd}) {\n  :scope, :scope *, :scope ::after, :scope ::before { box-sizing: border-box; }\n}`,
      "/* Components */",
      ...scopes,
      ""
    ].join("\n")
  )
  // The repo formats CSS with oxfmt; match it so a rebuild leaves no diff.
  execFileSync("npx", ["oxfmt", output], { stdio: "inherit" })
}

main()
