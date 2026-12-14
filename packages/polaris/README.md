# @chr33s/effected-polaris

Shopify [Polaris web components](https://shopify.dev/docs/api/polaris/using-polaris-web-components) for [Effect](https://effect.website) `effect/ui`. Each view function draws an `effect/ui/kit` component with the same elements and classes that the Polaris custom element draws in its shadow root, and `polaris.css` styles them with Polaris's own rules. A `Button` here looks the same as an `<s-button>`, and it still behaves as the kit's `Button`.

```ts
import { Badge, Button, Section, Stack, TextField } from "@chr33s/effected-polaris"
import "@chr33s/effected-polaris/polaris.css"

const view = (h, model) =>
  Section(
    h,
    { heading: "Product" },
    Stack(
      h,
      { gap: "base" },
      TextField(h, {
        key: "title",
        label: "Title",
        value: model.title,
        onInput: (title) => Message.UpdatedTitle({ title })
      }),
      Stack(
        h,
        { direction: "inline", gap: "small-300" },
        Badge(h, { tone: "success" }, "Active"),
        Button(h, { variant: "primary", onPress: Message.Saved() }, "Save")
      )
    )
  )
```

## Installation

```sh
npm install @chr33s/effected-polaris effect
```

`effect` 4.2 or later is a peer dependency. Polaris uses the Inter font. Load it as the admin does:

```html
<link rel="stylesheet" href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css" />
```

## Components

Every view function takes the caller's `h` first. Stateless components take an options object, then their children. Components backed by a stateful kit component take the kit's `key`, `props` and `onEmit`, plus Polaris's presentational options such as `label`, `details` and `error`.

| Polaris                                                          | View function                                                                  | Kit component                                       |
| :--------------------------------------------------------------- | :----------------------------------------------------------------------------- | :-------------------------------------------------- |
| `s-button`, `s-button-group`, `s-link`, `s-clickable-chip`       | `Button`, `ButtonGroup`, `Link`, `ClickableChip`                               | `Button`                                            |
| `s-menu`                                                         | `Menu`                                                                         | `Menu`                                              |
| `s-badge`, `s-banner`, `s-spinner`, `s-progress`                 | `Badge`, `Banner`, `Spinner`, `Progress`                                       | `Button` (dismiss), `Progress`                      |
| `s-text-field`, `s-email-field`, `s-url-field`, `s-search-field` | `TextField`, `EmailField`, `URLField`, `SearchField`                           | `Field`, `Input`                                    |
| `s-money-field`, `s-password-field`, `s-text-area`               | `MoneyField`, `PasswordField`, `TextArea`                                      | `Field`, `Input`                                    |
| `s-number-field`                                                 | `NumberField`                                                                  | `Field`, `NumberField`                              |
| `s-select`                                                       | `Select`                                                                       | `Select`                                            |
| `s-checkbox`, `s-choice-list`, `s-switch`                        | `Checkbox`, `ChoiceList`, `Switch`                                             | `Checkbox`, `RadioGroup`, `CheckboxGroup`, `Switch` |
| `s-drop-zone`                                                    | `DropZone`                                                                     | `FileDrop`                                          |
| `s-date-picker`, `s-date-field`                                  | `DatePicker`, `DateField`                                                      | `Calendar`, `DatePicker`                            |
| `s-box`, `s-stack`, `s-grid`, `s-grid-item`, `s-divider`         | `Box`, `Stack`, `Grid`, `GridItem`, `Divider`                                  |                                                     |
| `s-section`, `s-ordered-list`, `s-unordered-list`                | `Section`, `OrderedList`, `UnorderedList`                                      |                                                     |
| `s-table` and its parts                                          | `Table`, `TableHeaderRow`, `TableHeader`, `TableBody`, `TableRow`, `TableCell` |                                                     |
| `s-avatar`, `s-icon`, `s-thumbnail`                              | `Avatar`, `Icon`, `Thumbnail`                                                  | `Avatar`                                            |
| `s-heading`, `s-text`, `s-paragraph`, `s-chip`                   | `Heading`, `Text`, `Paragraph`, `Chip`                                         |                                                     |
| `s-tooltip`, `s-popover`, `s-modal`                              | `Tooltip`, `Popover`, `Modal`                                                  | `Tooltip`, `Popover`, `Dialog`                      |

Props follow Polaris's names and values: `variant: "primary"`, `tone: "critical"`, `padding: "base"`, `gap: "small-300"`, `borderRadius: "base"`. Where Polaris reads child elements for data, such as `<s-option>` or `<s-choice>`, the view function takes the data as an option (`options`, `choices`, `items`).

Polaris opens an overlay from a separate `<s-button commandFor>`. The kit keeps the trigger in the same component, so `Menu`, `Tooltip`, `Popover` and `Modal` take a `trigger` (or `label`) and draw the button too. Their open state is the caller's: handle `RequestedOpen` and `RequestedClose`, as with the kit.

```ts
Modal(
  h,
  {
    trigger: { label: "Delete" },
    heading: "Delete product?",
    props: { open: model.confirming },
    onEmit: {
      RequestedOpen: () => Message.Confirming({ open: true }),
      RequestedClose: () => Message.Confirming({ open: false }),
      Settled: () => undefined
    },
    secondaryActions: Button(
      h,
      { variant: "secondary", onPress: Message.Confirming({ open: false }) },
      "Cancel"
    ),
    primaryAction: Button(
      h,
      { variant: "primary", tone: "critical", onPress: Message.Deleted() },
      "Delete"
    )
  },
  Paragraph(h, {}, "This can't be undone.")
)
```

## Kit components without a Polaris counterpart

`effect/ui/kit` has components Polaris has no web component for. These view functions draw them the way Polaris would, from Polaris's own pieces: tabs, toggles and toolbars are Polaris buttons, the time field and combobox sit in a Polaris text field, menus and popovers use `<s-menu>` and `<s-popover>` styles, the alert dialog is a Polaris modal and the meter is a Polaris progress bar. The rest is styled by `extras.css` from the Polaris tokens.

```ts
import "@chr33s/effected-polaris/polaris.css"
import "@chr33s/effected-polaris/extras.css"
```

| View function | Kit component                |
| :------------ | :--------------------------- |
| `Tabs`        | `Tabs`                       |
| `Accordion`   | `Accordion`, `AccordionItem` |
| `Collapsible` | `Collapsible`                |
| `Toggle`      | `Toggle`                     |
| `ToggleGroup` | `ToggleGroup`                |
| `Toolbar`     | `Toolbar`, `Button`          |
| `Slider`      | `Slider`, `Field`            |
| `Meter`       | `Meter`                      |
| `OTPField`    | `OTPField`                   |
| `TimeField`   | `TimeField`, `Field`         |
| `Combobox`    | `Combobox`, `Field`          |
| `AlertDialog` | `AlertDialog`                |
| `Drawer`      | `Drawer`                     |
| `ContextMenu` | `ContextMenu`                |
| `PreviewCard` | `PreviewCard`                |
| `ScrollArea`  | `ScrollArea`                 |
| `Toasts`      | `ToastProvider`              |

`Toasts` draws the kit's `ToastProvider` and its children. A component below it posts a toast from its `update` with `$.send(ToastProvider, ...)`, as the kit describes; `type: "error"` draws it critical.

## How the styles work

`src/polaris.css` is generated from the stylesheets polaris.js adopts in each shadow root:

- Each component's rules are wrapped in `@scope ([data-p="<name>"]) to (...)`. The view functions draw a host element with `data-p` where Polaris has its custom element, so the shadow rules match the same elements. The scope's lower bound stands in for the shadow boundary: rules stop at nested components and at the caller's content.
- `:host` rules move to a `polaris-host` layer, because in a shadow root they lose to the styles of the page around the host.
- Where Polaris draws a native control and the kit an ARIA one, `input` also matches `[role="checkbox"]`, `[role="radio"]` or `[role="switch"]`, `select` matches `[role="combobox"]`, and `:checked`, `:indeterminate` and `:disabled` match the ARIA state.
- The design tokens are Polaris's, without the build hash: `--p-color-bg-surface`, `--p-space-400` and so on. The `admin-next` theme is the default. Add the class `p-partial-theme-admin-next-dark` for the dark tokens.

Light DOM has no shadow boundary, so a page's own type selectors can reach inside a component: a page rule for `h2` or `.layout` also matches the elements of a heading or a modal. Scope page styles to your own classes.

To update the styles for a new polaris.js release, open `preview.html`, run `scripts/dump.js` in the console and save the JSON it returns, then run:

```sh
npm run build:css -w packages/polaris -- path/to/polaris-dump.json
```

## Preview

`preview.html` draws every component twice: on the left with this package on `effect/ui/kit`, on the right with polaris.js from Shopify's CDN. The left column is live. Below them, the kit components without a Polaris counterpart are drawn in the left column only. Rebuild it with:

```sh
npm run preview -w packages/polaris
```

Known differences:

- `DateField` shows the date as the kit's segmented field types it (`2026-12-14`). Polaris shows `December 14, 2026` while the field is not focused.
- `Select` opens the kit's listbox, drawn as an `s-menu`. Polaris opens the browser's native dropdown.
- `s-page`, `s-color-field`, `s-color-picker` and `s-empty-state` have no view function yet.

## License

MIT. The generated stylesheet and the icon paths are captured from Shopify's polaris.js, which Shopify licenses separately.
