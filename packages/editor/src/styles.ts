/** Default stylesheet for `@chr33s/effected-editor`, for runtimes that inline CSS rather than importing `.css` files. */
export const styles: string = `/* Default stylesheet for @chr33s/effected-editor. Customize via CSS custom properties. */

.effected-editor {
  --editor-bg: #fffdf8;
  --editor-toolbar-bg: #f7f4ee;
  --editor-code-bg: #f3eee6;
  --editor-border: #e3dacd;
  --editor-border-focus: #9dceb4;
  --editor-fg: #1c1915;
  --editor-muted: #9a9084;
  --editor-disabled: #b3aa9e;
  --editor-accent: #1f6b4a;
  --editor-accent-fg: #f4fbf6;
  --editor-hover-bg: #e7f3ec;
  --editor-selection-bg: #d5eadc;
  --editor-radius: 12px;
  --editor-font-body: inherit;
  --editor-font-ui: ui-sans-serif, system-ui, -apple-system, sans-serif;
  --editor-font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;

  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  color: var(--editor-fg);
  font-family: var(--editor-font-body);
  line-height: 1.5;
  box-sizing: border-box;
}

.effected-editor *,
.effected-editor *::before,
.effected-editor *::after {
  box-sizing: border-box;
}

.effected-editor-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 0.75rem;
  align-items: center;
  padding: 0.4rem;
  background: var(--editor-toolbar-bg);
  border: 1px solid var(--editor-border);
  border-radius: var(--editor-radius);
}

.effected-editor-tool-group,
.effected-editor-link-form {
  display: flex;
  align-items: center;
  gap: 0.2rem;
}

.effected-editor-tool-group + .effected-editor-tool-group,
.effected-editor-link-form {
  padding-left: 0.75rem;
  border-left: 1px solid var(--editor-border);
}

.effected-editor-tool {
  min-width: 2rem;
  height: 2rem;
  padding: 0 0.45rem;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--editor-fg);
  font: inherit;
  cursor: pointer;
}

.effected-editor-tool-text {
  min-width: 0;
  font-family: var(--editor-font-ui);
  font-size: 0.85rem;
}

.effected-editor-tool.serif {
  font-family: Georgia, serif;
}

.effected-editor-tool.italic {
  font-style: italic;
}

.effected-editor-tool:hover:not(:disabled) {
  background: var(--editor-hover-bg);
}

.effected-editor-tool[aria-pressed="true"] {
  background: var(--editor-accent);
  color: var(--editor-accent-fg);
}

.effected-editor-tool:disabled {
  color: var(--editor-disabled);
  cursor: default;
  background: transparent;
}

.effected-editor-tool:focus-visible,
.effected-editor-link-form input:focus-visible,
.effected-editor-surface:focus-visible {
  outline: 2px solid var(--editor-accent);
  outline-offset: 2px;
}

.effected-editor-link-form input {
  width: 9.5rem;
  height: 2rem;
  padding: 0 0.55rem;
  border: 1px solid var(--editor-border);
  border-radius: 7px;
  background: var(--editor-bg);
  color: var(--editor-fg);
  font-family: var(--editor-font-ui);
  font-size: 0.85rem;
}

.effected-editor-surface {
  display: flex;
  flex-direction: column;
  min-height: 16rem;
  padding: 1rem 1.25rem 2rem;
  background: var(--editor-bg);
  border: 1px solid var(--editor-border);
  border-radius: var(--editor-radius);
  outline: none;
  cursor: text;
  user-select: none;
  touch-action: none;
}

.effected-editor-surface:focus {
  border-color: var(--editor-border-focus);
}

.effected-editor-document {
  flex: 1;
  display: flex;
  flex-direction: column;
}

.effected-editor-document-rest {
  flex: 1;
  min-height: 1.5rem;
}

.effected-editor-textblock {
  margin: 0 0 0.75rem;
}

h1.effected-editor-textblock {
  font-size: 2rem;
  letter-spacing: -0.03em;
  line-height: 1.15;
}

h2.effected-editor-textblock {
  font-size: 1.5rem;
  letter-spacing: -0.02em;
}

h3.effected-editor-textblock {
  font-size: 1.2rem;
}

.effected-editor-quote {
  margin: 0 0 0.75rem;
  padding-left: 0.9rem;
  border-left: 3px solid var(--editor-accent);
  color: inherit;
  opacity: 0.85;
}

.effected-editor-list {
  margin: 0 0 0.75rem;
  padding-left: 1.3rem;
}

.effected-editor-list .effected-editor-textblock {
  margin-bottom: 0.25rem;
}

.effected-editor-code,
code.effected-editor-mark {
  font-family: var(--editor-font-mono);
  font-size: 0.92em;
}

.effected-editor-code {
  padding: 0.75rem 0.9rem;
  background: var(--editor-code-bg);
  border-radius: 8px;
  white-space: pre-wrap;
}

.effected-editor-char {
  white-space: pre-wrap;
}

.effected-editor-char.is-selected,
.effected-editor .is-selected {
  background: var(--editor-selection-bg);
  border-radius: 2px;
}

.effected-editor-caret {
  display: inline-block;
  width: 0;
  height: 1.05em;
  border-left: 2px solid var(--editor-accent);
  margin-right: -2px;
  vertical-align: text-bottom;
  animation: effected-editor-blink 1.05s steps(1) infinite;
}

.effected-editor-placeholder {
  color: var(--editor-muted);
  pointer-events: none;
}

.effected-editor-tail {
  display: inline-block;
  min-width: 0.75em;
}

.effected-editor-rule {
  height: 0;
  margin: 0.9rem 0;
  border: 0;
  border-top: 1px solid var(--editor-border);
}

.effected-editor .is-node-selected {
  outline: 2px solid var(--editor-accent);
  outline-offset: 2px;
  border-radius: 4px;
}

@keyframes effected-editor-blink {
  50% {
    border-color: transparent;
  }
}

@media (prefers-reduced-motion: reduce) {
  .effected-editor-caret {
    animation: none;
  }
}

.effected-editor-highlight {
  background: #fef08a;
  border-radius: 2px;
  padding: 0 2px;
}

.effected-editor-mention {
  display: inline-block;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--editor-selection-bg);
  color: var(--editor-accent);
  font-weight: 500;
}

.effected-editor-task-list {
  list-style: none;
  padding-left: 0.25rem;
}

.effected-editor-task-item {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
}

.effected-editor-task-item[data-checked="true"] > .effected-editor-task-content {
  text-decoration: line-through;
  opacity: 0.7;
}

.effected-editor-table {
  width: 100%;
  border-collapse: collapse;
  margin: 0.75rem 0;
}

.effected-editor-table th,
.effected-editor-table td {
  border: 1px solid var(--editor-border);
  padding: 0.4rem 0.6rem;
  text-align: left;
  vertical-align: top;
}

.effected-editor-table th {
  font-weight: 600;
  background: var(--editor-toolbar-bg);
}

.effected-editor-image {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0.5rem 0;
  border-radius: 4px;
}

.effected-editor-details {
  border: 1px solid var(--editor-border);
  border-radius: 6px;
  padding: 0.5rem 0.75rem;
  margin: 0.5rem 0;
}

.effected-editor-details-summary {
  cursor: pointer;
  font-weight: 600;
}

.effected-editor-bubble-menu,
.effected-editor-floating-menu {
  display: flex;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem;
  border-top: 1px solid var(--editor-border);
  background: var(--editor-toolbar-bg);
}

.effected-editor .has-focus {
  border-radius: 3px;
  box-shadow: 0 0 0 1px var(--editor-accent);
}

.effected-editor .is-invisible-space::after {
  content: "·";
  opacity: 0.35;
}

.effected-editor .is-invisible-break {
  opacity: 0.35;
  user-select: none;
}

.effected-editor-ime-bridge {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
`
