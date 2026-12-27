import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Result, Schema } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import {
  DocSchema,
  Editor,
  Image,
  StarterKit,
  buildSchema,
  createEditor,
  createState,
  decodeDoc,
  dispatch,
  doc,
  element,
  encodeDoc,
  fromHTML,
  fromJSON,
  generateHTML,
  generateJSON,
  generateText,
  horizontalRule,
  mark,
  paragraph,
  plainText,
  text,
  toHTML
} from "../src/index.ts"
import type { ElementNode, JSONElementNode } from "../src/index.ts"

const schema = buildSchema(StarterKit)

/** Far above what linear work takes, and far below what the quadratic work took. */
const timeLimit = 3000

const within = <T>(run: () => T): T => {
  const start = performance.now()
  const result = run()
  const elapsed = performance.now() - start
  assert.ok(elapsed < timeLimit, `took ${Math.round(elapsed)} ms`)
  return result
}

const timeToDecode = (input: JSONElementNode): number => {
  const start = performance.now()
  Result.getOrThrow(decodeDoc(input))
  return performance.now() - start
}

const parsed = (html: string): ElementNode => Result.getOrThrow(fromHTML(html))

/** A document whose `content` nests `depth` levels deep, its own included. */
const nested = (depth: number, leaf: ReadonlyArray<JSONElementNode> = []): JSONElementNode => {
  let content: ReadonlyArray<JSONElementNode> = [{ type: "horizontalRule" }, ...leaf]
  for (let level = 1; level < depth; level++) {
    content = [{ type: "blockquote", content }]
  }
  return { type: "doc", content }
}

describe("untrusted HTML: tokenizer", () => {
  it("reads a long unterminated tag in linear time", () => {
    const tail = `<${"a".repeat(300_000)}`
    assert.equal(plainText(within(() => parsed(`<p>x</p>${tail}`))), `x\n${tail}`)
  })

  it("reads many unterminated comments in linear time", () => {
    const tail = "<!--".repeat(200_000)
    assert.equal(plainText(within(() => parsed(`<p>x</p>${tail}`))), `x\n${tail}`)
  })

  it("skips many unmatched closing tags in linear time", () => {
    const html = `${"<a>".repeat(150_000)}${"</b>".repeat(150_000)}x`
    assert.deepEqual(
      within(() => parsed(html)),
      doc(paragraph(text("x")))
    )
  })

  it("still reads comments, attributes, self-closing and stray tags", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["<p>a<!-- <b> > -->b</p>", "<p>ab</p>"],
      ["<p>a<!-->b--></p>", "<p>a</p>"],
      ["<p>1 < 2 <b>c</b ></p>", "<p>1 &lt; 2 <strong>c</strong></p>"],
      ["<p>a<br/>b<br />c</p>", "<p>a<br>b<br>c</p>"],
      ['<p><a href=/x/ target="_self">y</a></p>', '<p><a href="/x/" target="_self">y</a></p>'],
      ["<p>a<script>1 < 2; <b></script>c</p>", "<p>ac</p>"],
      ["<p><b>a</i>b</b>c</p>", "<p><strong>a</strong><strong>b</strong>c</p>"]
    ]
    for (const [html, expected] of cases) {
      assert.equal(toHTML(parsed(html)), expected, html)
    }
  })
})

describe("untrusted documents: nesting", () => {
  it("parses HTML nested past the limit, keeping its text", () => {
    for (const tag of ["div", "blockquote", "b", "x-y"]) {
      const result = fromHTML(
        `${`<${tag}>`.repeat(50_000)}deep${`</${tag}>`.repeat(50_000)}<p>after</p>`
      )
      assert.ok(Result.isSuccess(result), tag)
      assert.match(plainText(result.success), /deep/)
      assert.match(plainText(result.success), /after$/)
    }
    assert.ok(Result.isSuccess(generateJSON("<blockquote>".repeat(50_000), StarterKit)))
    const state = createState(doc(paragraph()))
    assert.ok(dispatch(schema, state, "setContent", { html: "<blockquote>".repeat(50_000) }))
  })

  it("closes ignored tags without closing the ones around them", () => {
    const limited = fromHTML("<blockquote><div><div><p>a</p></div></div><p>b</p></blockquote>", {
      maxDepth: 4
    })
    assert.equal(toHTML(Result.getOrThrow(limited)), "<blockquote><p>a</p><p>b</p></blockquote>")
  })

  it("parses more blocks than a call takes arguments", () => {
    const html = `<div>${"<hr>".repeat(200_000)}</div>`
    assert.equal(within(() => parsed(html)).content.length, 200_000)
  })

  it("fails to decode deeply nested JSON instead of throwing", () => {
    const deep = nested(20_000)
    for (const result of [decodeDoc(deep), fromJSON(deep), Schema.decodeResult(DocSchema)(deep)]) {
      assert.ok(Result.isFailure(result))
      assert.match(result.failure.message, /nested at most 200 levels deep/)
    }
    assert.equal(generateHTML(deep, StarterKit), "<p></p>")
    assert.equal(generateText(deep, StarterKit), "")
    const state = createState(doc(paragraph(text("x"))))
    // JSON.parse can't be avoided here, so stay well within its own limits.
    const json = JSON.stringify(nested(2000))
    assert.equal(dispatch(schema, state, "setContent", { json }), null)
    assert.equal(
      dispatch(schema, state, "insertContent", { content: JSON.parse(json).content }),
      null
    )
  })

  it("decodes up to the limit, which maxDepth changes", () => {
    assert.ok(Result.isSuccess(decodeDoc(nested(200))))
    assert.ok(Result.isFailure(decodeDoc(nested(201))))
    assert.ok(Result.isSuccess(decodeDoc(nested(201), { maxDepth: 201 })))
    assert.ok(Result.isSuccess(fromJSON(nested(201), { maxDepth: 201 })))
    assert.ok(Result.isFailure(fromJSON(nested(11), { maxDepth: 10 })))
    const json = JSON.stringify(nested(11))
    const state = createState(doc(paragraph()))
    assert.ok(dispatch(schema, state, "setContent", { json }))
    assert.equal(
      dispatch(buildSchema(StarterKit, { maxDepth: 10 }), state, "setContent", { json }),
      null
    )
  })

  it("validates each node once, not once per level above it", () => {
    const rules = Array.from({ length: 100_000 }, () => ({ type: "horizontalRule" }))
    const flat = nested(1, rules)
    const deep = nested(190, rules)
    timeToDecode(flat)
    const flatTime = timeToDecode(flat)
    const deepTime = timeToDecode(deep)
    assert.ok(deepTime < flatTime * 20 + 200, `${deepTime} ms against ${flatTime} ms`)
  })

  it("validates inline extension nodes once, and round-trips them", () => {
    let node: ElementNode = element("chip", [paragraph(...manyChips(50_000))])
    for (let level = 0; level < 90; level++) {
      node = element("chip", [paragraph(node)])
    }
    const document = doc(paragraph(node))
    const json = within(() => Result.getOrThrow(encodeDoc(document)))
    assert.ok(Result.isSuccess(within(() => decodeDoc(json))))

    const small = doc(paragraph(text("a\n"), element("chip", [paragraph(text("b\nc"))]), text("d")))
    assert.deepEqual(Result.getOrThrow(decodeDoc(Result.getOrThrow(encodeDoc(small)))), small)
    assert.ok(
      Result.isFailure(
        decodeDoc({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "chip", content: [{ type: 1 }] }] }]
        })
      )
    )
  })
})

const manyChips = (count: number): ReadonlyArray<ElementNode> =>
  Array.from({ length: count }, () => element("chip"))

describe("untrusted documents: type names from Object.prototype", () => {
  const names = ["valueOf", "constructor", "toString", "hasOwnProperty", "__proto__"]

  it("renders marks and nodes of any type with toHTML and generateHTML", () => {
    for (const name of names) {
      const marked = doc(paragraph(text("x", [mark(name)])))
      assert.equal(toHTML(marked, schema.htmlOptions), "<p>x</p>", name)
      const node = doc(element(name, [paragraph(text("y"))]))
      assert.equal(generateHTML(node, StarterKit), "<p>y</p>", name)
    }
  })

  it("renders them in the editor with nodeViews and markViews", () => {
    const ViewsEditor = createEditor({ name: "ViewsEditor", nodeViews: {}, markViews: {} })
    for (const name of names) {
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(ViewsEditor, {
          initialContent: doc(
            paragraph(text("x", [mark(name)]), element(name)),
            element(name, [paragraph(text("y"))])
          )
        })
        s.expect(HtmlLocator.role("textbox", { name: "Editor" })).toHaveText("xy")
      }).pipe(Effect.scoped, Effect.runSync)
    }
  })
})

const rendered = (attrs: Readonly<Record<string, string>>): string =>
  toHTML(paragraph(text("x", [mark("link", { href: "https://evil.example", ...attrs })])))

const link = (rest: string) => `<p><a href="https://evil.example"${rest}>x</a></p>`

describe("untrusted documents: links", () => {
  it("never lets the linked page keep window.opener in toHTML", () => {
    assert.equal(
      rendered({ target: "_blank", rel: "opener" }),
      link(' target="_blank" rel="noopener"')
    )
    assert.equal(rendered({ target: "w" }), link(' target="w" rel="noopener"'))
    assert.equal(
      rendered({ target: "w", rel: "nofollow OPENER" }),
      link(' target="w" rel="nofollow noopener"')
    )
    assert.equal(rendered({ rel: "opener" }), link(""))
  })

  it("keeps a rel that is already safe", () => {
    assert.equal(rendered({}), link(""))
    assert.equal(rendered({ target: "_self" }), link(' target="_self"'))
    assert.equal(rendered({ rel: "nofollow" }), link(' rel="nofollow"'))
    assert.equal(
      rendered({ target: "_blank", rel: "noreferrer" }),
      link(' target="_blank" rel="noreferrer"')
    )
  })

  it("renders the same rel in the editor", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(
          paragraph(
            text("x", [
              mark("link", { href: "https://evil.example", target: "_blank", rel: "opener" })
            ])
          )
        )
      })
      s.expect(HtmlLocator.role("link")).toHaveAttribute("rel", "noopener")
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

describe("untrusted documents: nodes of extensions the editor doesn't have", () => {
  const image = element("image", [], { src: "https://attacker.example/p.png" })
  const youtube = element("youtube", [], { src: "https://youtu.be/dQw4w9WgXcQ" })

  it("draws no image or video without their extensions", () => {
    const initialContent = doc(paragraph(text("x")), image, youtube, horizontalRule())
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, { initialContent })
      s.expect(Locator.tag("img")).toBeAbsent()
      s.expect(Locator.tag("iframe")).toBeAbsent()
      s.expect(Locator.tag("hr")).toHaveCount(1)
    }).pipe(Effect.scoped, Effect.runSync)

    const ImageEditor = createEditor({ name: "ImageEditor", extensions: [...StarterKit, Image] })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImageEditor, { initialContent })
      s.expect(Locator.tag("img")).toHaveCount(1)
      s.expect(Locator.tag("iframe")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("refuses them in insertContent and insertContentAt", () => {
    const state = createState(doc(paragraph(text("x"))))
    const position = { path: [0], offset: 1 }
    const withImage = buildSchema([...StarterKit, Image])
    for (const content of [image, [paragraph(), image]]) {
      assert.equal(dispatch(schema, state, "insertContent", { content }), null)
      assert.equal(dispatch(schema, state, "insertContentAt", { position, content }), null)
      assert.ok(dispatch(withImage, state, "insertContent", { content }))
      assert.ok(dispatch(withImage, state, "insertContentAt", { position, content }))
    }
    // A document stands for its blocks, and is not nested in this one.
    const inserted = dispatch(withImage, state, "insertContent", { content: doc(image) })
    assert.deepEqual(inserted?.doc.content[1], image)
  })
})
