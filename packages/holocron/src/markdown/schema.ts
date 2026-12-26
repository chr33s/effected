/**
 * Attribute schemas for Holocron's `effect/ui/html` Markdown block and inline
 * islands (`:::Callout`, `:::Accordion`, `:::Tabs`, `:::Card`, etc.).
 *
 * Passed both to `MarkdownParser` (so authored pages validate attributes) and
 * to `Markdown.islandsFor` (so island views receive typed decoded attributes).
 *
 * @since 0.1.0
 */
import type { Markdown } from "effect/ui/html"
import { Schema } from "effect"

const OptionalString = Schema.optional(Schema.String)

/**
 * Block island attribute schemas (`::Name{...}` and `:::Name{...}`).
 *
 * @since 0.1.0
 * @category schemas
 */
export const HolocronBlockIslandSchemas = {
  Callout: Schema.Struct({
    type: OptionalString,
    title: OptionalString,
    icon: OptionalString
  }),
  Note: Schema.Struct({ title: OptionalString }),
  Warning: Schema.Struct({ title: OptionalString }),
  Info: Schema.Struct({ title: OptionalString }),
  Tip: Schema.Struct({ title: OptionalString }),
  Check: Schema.Struct({ title: OptionalString }),
  Danger: Schema.Struct({ title: OptionalString }),

  AccordionGroup: Schema.Struct({
    multiple: OptionalString
  }),
  Accordion: Schema.Struct({
    title: Schema.String,
    description: OptionalString,
    icon: OptionalString,
    defaultOpen: OptionalString
  }),

  Tabs: Schema.Struct({
    sync: OptionalString,
    defaultValue: OptionalString
  }),
  Tab: Schema.Struct({
    title: Schema.String,
    icon: OptionalString
  }),

  CodeGroup: Schema.Struct({
    sync: OptionalString
  }),

  Steps: Schema.Struct({
    titleSize: OptionalString
  }),
  Step: Schema.Struct({
    title: Schema.String,
    stepNumber: OptionalString,
    icon: OptionalString
  }),

  CardGroup: Schema.Struct({
    cols: OptionalString
  }),
  Columns: Schema.Struct({
    cols: OptionalString
  }),
  Card: Schema.Struct({
    title: Schema.String,
    href: OptionalString,
    icon: OptionalString,
    horizontal: OptionalString,
    cta: OptionalString
  }),

  Expandable: Schema.Struct({
    title: Schema.String,
    defaultOpen: OptionalString
  }),

  ParamField: Schema.Struct({
    name: OptionalString,
    path: OptionalString,
    query: OptionalString,
    header: OptionalString,
    body: OptionalString,
    type: OptionalString,
    required: OptionalString,
    deprecated: OptionalString,
    default: OptionalString
  }),
  ResponseField: Schema.Struct({
    name: Schema.String,
    type: OptionalString,
    required: OptionalString,
    deprecated: OptionalString,
    default: OptionalString
  }),

  Frame: Schema.Struct({
    caption: OptionalString
  }),

  Tree: Schema.Struct({}),
  TreeFolder: Schema.Struct({
    name: Schema.String,
    defaultOpen: OptionalString
  }),
  TreeFile: Schema.Struct({
    name: Schema.String
  }),

  Update: Schema.Struct({
    label: Schema.String,
    description: OptionalString,
    tags: OptionalString
  }),

  Panel: Schema.Struct({
    title: OptionalString
  }),
  Aside: Schema.Struct({
    title: OptionalString
  }),
  Hero: Schema.Struct({
    title: OptionalString,
    description: OptionalString
  }),
  Divider: Schema.Struct({}),
  Badge: Schema.Struct({
    color: OptionalString,
    size: OptionalString
  }),
  Prompt: Schema.Struct({
    description: OptionalString
  })
} satisfies Markdown.IslandDefinitions

/**
 * Inline island attribute schemas (`:Name[label]{...}`).
 *
 * @since 0.1.0
 * @category schemas
 */
export const HolocronInlineIslandSchemas = {
  Badge: Schema.Struct({
    color: OptionalString,
    size: OptionalString
  }),
  Tooltip: Schema.Struct({
    tip: Schema.String,
    cta: OptionalString,
    href: OptionalString
  }),
  Icon: Schema.Struct({
    name: Schema.String
  }),
  Kbd: Schema.Struct({})
} satisfies Markdown.IslandDefinitions
