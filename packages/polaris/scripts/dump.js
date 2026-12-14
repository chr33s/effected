/**
 * Captures the stylesheets of Polaris web components from a page that
 * renders them, as the JSON `build-css.ts` reads.
 *
 * Open `preview.html` (or any page that loads polaris.js and draws every
 * component), wait for the components to upgrade, then run this function in
 * the console and save what it returns:
 *
 *   copy(JSON.stringify(await (<paste this function>)()))
 *
 * `tokens` are the document-level sheets polaris.js adopts: the condition
 * flags and the design tokens. `components` maps each tag to the shared
 * sheets its shadow root adopts. Per-instance `<style>` elements (the layout
 * props of s-box, s-stack and s-grid) are left out: the view functions write
 * those inline.
 *
 * The whole file is one expression that evaluates to the async function, so
 * `evaluate_script` can take it as `sourcePath`. `Object.freeze` returns the
 * function it is given; it makes the file a call rather than a bare
 * expression statement, and `text` is a parameter default so the helper
 * stays inside that one expression.
 */
Object.freeze(
  async (text = (sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join("\n")) => {
    await customElements.whenDefined("s-button")
    await new Promise((resolve) => {
      setTimeout(resolve, 1000)
    })
    const tokens = document.adoptedStyleSheets
      .map(text)
      .filter((css) => /--s-condition-true-|--p-color-bg-/.test(css))
    // Instances of one tag can adopt different sheets, such as a choice list
    // with `multiple`, so each tag gets every sheet any instance adopts, in
    // the order they are first seen.
    const sheets = new Map()
    const walk = (root) => {
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot === null) {
          continue
        }
        const seen = sheets.get(element.localName) ?? []
        for (const sheet of element.shadowRoot.adoptedStyleSheets) {
          if (!seen.includes(sheet)) {
            seen.push(sheet)
          }
        }
        sheets.set(element.localName, seen)
        walk(element.shadowRoot)
      }
    }
    walk(document)
    const components = Object.fromEntries(
      [...sheets].map(([tag, list]) => [tag, list.map(text).join("\n")])
    )
    return { version: globalThis.polaris?.version ?? null, tokens, components }
  }
)
