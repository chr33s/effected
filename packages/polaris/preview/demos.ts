/**
 * The view for each catalog entry, drawn with `@chr33s/effected-polaris`.
 * Each mirrors the Polaris markup of the same id in `catalog.ts`.
 */
import { DateTime, Redacted } from "effect"
import { TimeOfDay } from "effect/ui/kit"
import type { Html } from "effect/ui/html"
import { ToastButtons } from "./toast.ts"
import {
  Accordion,
  AlertDialog,
  Collapsible,
  Combobox,
  ContextMenu,
  Drawer,
  Meter,
  OTPField,
  PreviewCard,
  Progress,
  ScrollArea,
  Slider,
  Tabs,
  TimeField,
  Toasts,
  Toggle,
  ToggleGroup,
  Toolbar,
  Avatar,
  Badge,
  Banner,
  Box,
  Button,
  ButtonGroup,
  Checkbox,
  Chip,
  ChoiceList,
  ClickableChip,
  DateField,
  DatePicker,
  Divider,
  DropZone,
  EmailField,
  Grid,
  Heading,
  Icon,
  Link,
  Menu,
  Modal,
  MoneyField,
  NumberField,
  OrderedList,
  Paragraph,
  PasswordField,
  Popover,
  SearchField,
  Section,
  Select,
  Spinner,
  Stack,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderRow,
  TableRow,
  Text,
  TextArea,
  TextField,
  Thumbnail,
  Tooltip,
  URLField,
  UnorderedList
} from "../src/index.ts"
import type { Content } from "../src/index.ts"

type Value = boolean | string | number | null | ReadonlyArray<string>
type Model = Readonly<Record<string, Value>>

export interface DemoDefinition {
  readonly init?: Model
  readonly view: <M>(
    h: Html.H<M>,
    model: Model,
    set: (key: string, value: Value) => M
  ) => Content<M>
}

const str = (model: Model, key: string, fallback = ""): string => {
  const value = model[key]
  return typeof value === "string" ? value : fallback
}
const bool = (model: Model, key: string, fallback = false): boolean => {
  const value = model[key]
  return typeof value === "boolean" ? value : fallback
}
const isStringList = (value: Value | undefined): value is ReadonlyArray<string> =>
  Array.isArray(value)
const list = (model: Model, key: string): ReadonlyArray<string> => {
  const value = model[key]
  return isStringList(value) ? value : []
}
const date = (model: Model, key: string): DateTime.Utc | null => {
  const value = model[key]
  return typeof value === "string" ? DateTime.makeUnsafe(`${value}T00:00:00Z`) : null
}
const iso = (value: DateTime.DateTime | null): string | null =>
  value === null ? null : DateTime.formatIsoDateUtc(DateTime.toUtc(value))

const today = DateTime.makeUnsafe("2026-12-14T00:00:00Z")

/** Every demo, by catalog id. */
export interface Demos {
  readonly [id: string]: DemoDefinition
}

export const demos: Demos = {
  button: {
    view: (h, model, set) =>
      Stack(
        h,
        { direction: "inline", gap: "base" },
        Button(h, { variant: "primary", onPress: set("pressed", "Save") }, "Save"),
        Button(h, { onPress: set("pressed", "Cancel") }, "Cancel"),
        Button(h, { variant: "tertiary" }, "Tertiary"),
        Button(h, { tone: "critical" }, "Delete"),
        Button(h, { variant: "primary", tone: "critical" }, "Delete"),
        Button(h, { icon: "plus" }, "Add product"),
        Button(h, { icon: "duplicate", variant: "tertiary", accessibilityLabel: "Duplicate" }),
        Button(h, { disabled: true }, "Disabled"),
        Button(h, { variant: "primary", disabled: true }, "Disabled")
      )
  },
  "button-group": {
    view: (h) =>
      ButtonGroup(h, {
        secondaryActions: Button(h, { variant: "secondary" }, "Cancel"),
        primaryAction: Button(h, { variant: "primary" }, "Save")
      })
  },
  link: {
    view: (h) =>
      Paragraph(
        h,
        {},
        "Read the ",
        Link(h, { href: "#" }, "fulfillment guide"),
        " before shipping."
      )
  },
  "clickable-chip": {
    view: (h, _model, set) =>
      Stack(
        h,
        { direction: "inline", gap: "small-300" },
        ClickableChip(h, { onPress: set("chip", "Shirts") }, "Shirts"),
        ClickableChip(h, { color: "strong", onPress: set("chip", "Hats") }, "Hats")
      )
  },
  "text-field": {
    init: { store: "", phone: "555 0100", weight: "", sku: "SKU-1042" },
    view: (h, model, set) =>
      Stack(
        h,
        { gap: "base" },
        TextField(h, {
          key: "store",
          label: "Store name",
          placeholder: "Become a merchant",
          details: "Shown on your storefront",
          value: str(model, "store"),
          onInput: (value) => set("store", value)
        }),
        TextField(h, {
          key: "phone",
          label: "Phone number",
          prefix: "+1",
          value: str(model, "phone"),
          onInput: (value) => set("phone", value)
        }),
        TextField(h, {
          key: "weight",
          label: "Weight",
          suffix: "kg",
          error: "Weight must be greater than 0",
          value: str(model, "weight"),
          onInput: (value) => set("weight", value)
        }),
        TextField(h, { key: "sku", label: "SKU", value: str(model, "sku"), disabled: true })
      )
  },
  "text-area": {
    view: (h, model, set) =>
      TextArea(h, {
        label: "Description",
        rows: 3,
        placeholder: "Describe the product",
        value: str(model, "description"),
        onInput: (value) => set("description", value)
      })
  },
  "number-field": {
    init: { quantity: 3 },
    view: (h, model, set) =>
      NumberField(h, {
        label: "Quantity",
        props: { value: typeof model.quantity === "number" ? model.quantity : null, min: 0 },
        onEmit: { Updated: ({ value }) => set("quantity", value), Committed: () => undefined }
      })
  },
  "money-field": {
    init: { price: "19.99" },
    view: (h, model, set) =>
      MoneyField(h, {
        label: "Price",
        value: str(model, "price"),
        onInput: (value) => set("price", value)
      })
  },
  "search-field": {
    view: (h, model, set) =>
      SearchField(h, {
        label: "Search",
        labelAccessibilityVisibility: "exclusive",
        placeholder: "Search orders",
        value: str(model, "query"),
        onInput: (value) => set("query", value)
      })
  },
  "password-field": {
    init: { password: "hunter22", revealed: false },
    view: (h, model, set) =>
      PasswordField(h, {
        label: "Password",
        value: str(model, "password"),
        onInput: (value) => set("password", value),
        revealed: bool(model, "revealed"),
        onToggleReveal: set("revealed", !bool(model, "revealed"))
      })
  },
  "email-field": {
    view: (h, model, set) =>
      EmailField(h, {
        label: "Email",
        placeholder: "bernadette@example.com",
        value: str(model, "email"),
        onInput: (value) => set("email", value)
      })
  },
  "url-field": {
    view: (h, model, set) =>
      URLField(h, {
        label: "Website",
        placeholder: "https://example.com",
        value: str(model, "url"),
        onInput: (value) => set("url", value)
      })
  },
  "date-field": {
    init: { date: "2026-12-14", month: "2026-12-01", open: false },
    view: (h, model, set) =>
      DateField(h, {
        label: "Ship date",
        props: {
          value: date(model, "date"),
          month: date(model, "month") ?? today,
          today,
          open: bool(model, "open")
        },
        onEmit: {
          Picked: ({ date }) => set("date", iso(date)),
          RequestedOpen: () => set("open", true),
          RequestedClose: () => set("open", false),
          RequestedMonth: ({ month }) => set("month", iso(month))
        }
      })
  },
  "date-picker": {
    init: { date: "2026-12-14", month: "2026-12-01" },
    view: (h, model, set) =>
      DatePicker(h, {
        props: { value: date(model, "date"), month: date(model, "month") ?? today, today },
        onEmit: {
          Picked: ({ date }) => set("date", iso(date)),
          RequestedMonth: ({ month }) => set("month", iso(month))
        }
      })
  },
  select: {
    init: { sort: "newest", open: false },
    view: (h, model, set) =>
      Select(h, {
        label: "Sort by",
        options: [
          { value: "newest", label: "Newest update" },
          { value: "oldest", label: "Oldest update" },
          { value: "az", label: "Title A–Z" }
        ],
        props: { value: str(model, "sort"), open: bool(model, "open") },
        onEmit: {
          RequestedOpen: () => set("open", true),
          RequestedClose: () => set("open", false),
          Picked: ({ value }) => set("sort", String(value)),
          Settled: () => undefined
        }
      })
  },
  checkbox: {
    init: { news: false, track: true, variants: false, tax: true },
    view: (h, model, set) =>
      Stack(
        h,
        { gap: "small-300" },
        Checkbox(h, {
          key: "news",
          label: "Email me with news and offers",
          props: { checked: bool(model, "news") },
          onEmit: { Toggled: ({ checked }) => set("news", checked) }
        }),
        Checkbox(h, {
          key: "track",
          label: "Track quantity",
          props: { checked: bool(model, "track") },
          onEmit: { Toggled: ({ checked }) => set("track", checked) }
        }),
        Checkbox(h, {
          key: "variants",
          label: "Some variants",
          props: { checked: bool(model, "variants"), indeterminate: !bool(model, "variants") },
          onEmit: { Toggled: ({ checked }) => set("variants", checked) }
        }),
        Checkbox(h, {
          key: "tax",
          label: "Charge tax",
          details: "Applies to all markets",
          props: { checked: bool(model, "tax") },
          onEmit: { Toggled: ({ checked }) => set("tax", checked) }
        }),
        Checkbox(h, {
          key: "disabled",
          label: "Disabled",
          props: { checked: false, disabled: true }
        })
      )
  },
  "choice-list": {
    init: { shipping: "standard", channels: ["online"] },
    view: (h, model, set) =>
      Stack(
        h,
        { gap: "base" },
        ChoiceList(h, {
          key: "shipping",
          label: "Shipping method",
          name: "shipping",
          choices: [
            { value: "standard", label: "Standard" },
            { value: "express", label: "Express" },
            { value: "pickup", label: "Local pickup" }
          ],
          value: str(model, "shipping"),
          onChange: (value) => set("shipping", value)
        }),
        ChoiceList(h, {
          key: "channels",
          label: "Sales channels",
          name: "channels",
          multiple: true,
          choices: [
            { value: "online", label: "Online Store" },
            { value: "pos", label: "Point of Sale" }
          ],
          values: list(model, "channels"),
          onChange: (values) => set("channels", values)
        })
      )
  },
  switch: {
    init: { notify: false, archive: true },
    view: (h, model, set) =>
      Stack(
        h,
        { gap: "small-300" },
        Switch(h, {
          label: "Enable notifications",
          checked: bool(model, "notify"),
          onToggle: (checked) => set("notify", checked)
        }),
        Switch(h, {
          label: "Auto-archive orders",
          checked: bool(model, "archive"),
          onToggle: (checked) => set("archive", checked)
        }),
        Switch(h, { label: "Disabled", checked: false, disabled: true })
      )
  },
  "drop-zone": {
    view: (h, model, set) =>
      DropZone(h, {
        label: "Product images",
        props: { accept: ["image/*"], multiple: true },
        onEmit: {
          Picked: ({ files }) =>
            set(
              "files",
              files.map((file) => file.name)
            ),
          Rejected: () => undefined
        }
      })
  },
  tooltip: {
    init: { open: false },
    view: (h, model, set) =>
      Tooltip(h, {
        trigger: { label: "Hover me" },
        content: "Copy order number",
        props: { open: bool(model, "open") },
        onEmit: { RequestedOpen: () => set("open", true), RequestedClose: () => set("open", false) }
      })
  },
  popover: {
    init: { open: false },
    view: (h, model, set) =>
      Popover(
        h,
        {
          trigger: { label: "Open popover" },
          props: { open: bool(model, "open") },
          onEmit: {
            RequestedOpen: () => set("open", true),
            RequestedClose: () => set("open", false),
            Settled: () => undefined
          }
        },
        Box(h, { padding: "base" }, Paragraph(h, {}, "Popover content"))
      )
  },
  modal: {
    init: { open: false },
    view: (h, model, set) =>
      Modal(
        h,
        {
          trigger: { label: "Open modal" },
          heading: "Delete product?",
          props: { open: bool(model, "open") },
          onEmit: {
            RequestedOpen: () => set("open", true),
            RequestedClose: () => set("open", false),
            Settled: () => undefined
          },
          secondaryActions: Button(
            h,
            { variant: "secondary", onPress: set("open", false) },
            "Cancel"
          ),
          primaryAction: Button(
            h,
            { variant: "primary", tone: "critical", onPress: set("open", false) },
            "Delete"
          )
        },
        Paragraph(h, {}, "This can't be undone.")
      )
  },
  badge: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "small-300" },
        Badge(h, {}, "Draft"),
        Badge(h, { tone: "info" }, "Info"),
        Badge(h, { tone: "success" }, "Active"),
        Badge(h, { tone: "caution" }, "Caution"),
        Badge(h, { tone: "warning" }, "Pending"),
        Badge(h, { tone: "critical" }, "Overdue"),
        Badge(h, { tone: "success", color: "strong" }, "Paid"),
        Badge(h, { tone: "critical", icon: "alert-circle" }, "Action required")
      )
  },
  banner: {
    view: (h, model, set) =>
      Stack(
        h,
        { gap: "base" },
        Banner(h, { heading: "Order archived" }, "This order was archived on March 7, 2026."),
        Banner(
          h,
          { tone: "info", heading: "Shipping rates updated" },
          "Rates for international orders changed."
        ),
        Banner(
          h,
          { tone: "success", heading: "Payment captured" },
          "The customer was charged $42.00."
        ),
        bool(model, "dismissed")
          ? null
          : Banner(
              h,
              { tone: "warning", heading: "Low stock", onDismiss: set("dismissed", true) },
              "3 products are running low."
            ),
        Banner(h, { tone: "critical", heading: "Payment failed" }, "Update the card on file.")
      )
  },
  progress: {
    view: (h) =>
      Stack(
        h,
        { gap: "base" },
        Progress(h, { key: "upload", value: 0.4, accessibilityLabel: "Uploading" }),
        Progress(h, { key: "storage", value: 0.9, tone: "critical", accessibilityLabel: "Storage" })
      )
  },
  spinner: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "base" },
        Spinner(h, { accessibilityLabel: "Loading" }),
        Spinner(h, { size: "large", accessibilityLabel: "Loading" })
      )
  },
  box: {
    view: (h) =>
      Box(
        h,
        { padding: "base", background: "subdued", border: "base", borderRadius: "base" },
        "Box with padding, background and border"
      )
  },
  stack: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "base", alignItems: "center" },
        Badge(h, {}, "One"),
        Badge(h, {}, "Two"),
        Badge(h, {}, "Three")
      )
  },
  grid: {
    view: (h) =>
      Grid(
        h,
        { gridTemplateColumns: "1fr 1fr 1fr", gap: "base" },
        Box(h, { padding: "base", background: "subdued", borderRadius: "base" }, "1"),
        Box(h, { padding: "base", background: "subdued", borderRadius: "base" }, "2"),
        Box(h, { padding: "base", background: "subdued", borderRadius: "base" }, "3")
      )
  },
  divider: {
    view: (h) => Stack(h, { gap: "base" }, Text(h, {}, "Above"), Divider(h), Text(h, {}, "Below"))
  },
  section: {
    view: (h) =>
      Section(h, { heading: "Inventory" }, Paragraph(h, {}, "Track stock across 2 locations."))
  },
  lists: {
    view: (h) =>
      Stack(
        h,
        { gap: "base" },
        OrderedList(h, "Pick", "Pack", "Ship"),
        UnorderedList(h, "Red", "Green")
      )
  },
  table: {
    view: (h) =>
      Table(h, {
        columns: 3,
        header: TableHeaderRow(
          h,
          TableHeader(h, {}, "Product"),
          TableHeader(h, {}, "Status"),
          TableHeader(h, { format: "numeric" }, "Inventory")
        ),
        body: TableBody(
          h,
          TableRow(
            h,
            TableCell(h, {}, "Snowboard"),
            TableCell(h, {}, Badge(h, { tone: "success" }, "Active")),
            TableCell(h, { format: "numeric" }, "12")
          ),
          TableRow(
            h,
            TableCell(h, {}, "Wax"),
            TableCell(h, {}, Badge(h, {}, "Draft")),
            TableCell(h, { format: "numeric" }, "140")
          )
        )
      })
  },
  avatar: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "base", alignItems: "center" },
        Avatar(h, { initials: "AL", alt: "Ada Lovelace" }),
        Avatar(h, { initials: "GH", size: "large", alt: "Grace Hopper" }),
        Avatar(h, { alt: "Customer" })
      )
  },
  icon: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "base" },
        Icon(h, { type: "plus" }),
        Icon(h, { type: "search" }),
        Icon(h, { type: "alert-circle", tone: "critical" }),
        Icon(h, { type: "check-circle", tone: "success" })
      )
  },
  thumbnail: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "base", alignItems: "center" },
        Thumbnail(h, { size: "small", alt: "Product" }),
        Thumbnail(h, { alt: "Product" }),
        Thumbnail(h, { size: "large", alt: "Product" })
      )
  },
  heading: {
    view: (h) => Heading(h, {}, "Online store dashboard")
  },
  text: {
    view: (h) =>
      Stack(
        h,
        { gap: "small-300" },
        Paragraph(h, {}, "Plain paragraph text."),
        Paragraph(h, { color: "subdued" }, "Subdued paragraph text."),
        Text(h, { type: "strong" }, "Strong text"),
        Text(h, { tone: "critical" }, "Critical text"),
        Text(h, { tone: "success" }, "Success text")
      )
  },
  chip: {
    view: (h) =>
      Stack(
        h,
        { direction: "inline", gap: "small-300" },
        Chip(h, {}, "Wholesale"),
        Chip(h, { color: "strong" }, "VIP")
      )
  },
  menu: {
    init: { open: false },
    view: (h, model, set) =>
      Menu(h, {
        key: "menu",
        label: "More actions",
        accessibilityLabel: "Order actions",
        items: [
          { value: "duplicate", label: "Duplicate", icon: "duplicate" },
          { value: "archive", label: "Archive", icon: "archive" },
          { value: "delete", label: "Delete", icon: "delete", tone: "critical" }
        ],
        props: { open: bool(model, "open") },
        onEmit: {
          RequestedOpen: () => set("open", true),
          RequestedClose: () => set("open", false),
          Picked: ({ value }) => set("picked", value),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined
        }
      })
  },
  "x-tabs": {
    init: { tab: "all" },
    view: (h, model, set) =>
      Tabs(h, {
        props: { value: str(model, "tab", "all") },
        onEmit: { Selected: ({ value }) => set("tab", value) },
        tabs: [
          {
            value: "all",
            label: "All",
            panel: Paragraph(h, {}, "Every order from the last 30 days.")
          },
          {
            value: "unfulfilled",
            label: "Unfulfilled",
            panel: Paragraph(h, {}, "12 orders are waiting to ship.")
          },
          {
            value: "unpaid",
            label: "Unpaid",
            panel: Paragraph(h, {}, "3 orders have payment pending.")
          },
          { value: "archived", label: "Archived", disabled: true }
        ]
      })
  },
  "x-accordion": {
    init: { open: ["shipping"] },
    view: (h, model, set) =>
      Accordion(h, {
        props: { value: list(model, "open") },
        onEmit: { Toggled: ({ value }) => set("open", value) },
        sections: [
          {
            value: "shipping",
            heading: "Shipping",
            content: "Orders ship within 2 business days."
          },
          {
            value: "returns",
            heading: "Returns",
            content: "Customers can return items within 30 days."
          },
          { value: "taxes", heading: "Taxes", content: "Taxes are calculated at checkout." }
        ]
      })
  },
  "x-collapsible": {
    init: { open: false },
    view: (h, model, set) =>
      Collapsible(
        h,
        {
          label: "Advanced settings",
          props: { open: bool(model, "open") },
          onEmit: { Toggled: ({ open }) => set("open", open), Settled: () => undefined }
        },
        Paragraph(
          h,
          { color: "subdued" },
          "Set a custom handle and SEO description for this product."
        )
      )
  },
  "x-toggle": {
    init: { bold: true, star: false },
    view: (h, model, set) =>
      Stack(
        h,
        { direction: "inline", gap: "base" },
        Toggle(
          h,
          { pressed: bool(model, "bold"), onToggle: (pressed) => set("bold", pressed) },
          "Show archived"
        ),
        Toggle(h, {
          pressed: bool(model, "star"),
          onToggle: (pressed) => set("star", pressed),
          icon: "star",
          accessibilityLabel: "Favorite"
        })
      )
  },
  "x-toggle-group": {
    init: { view: ["list"] },
    view: (h, model, set) =>
      ToggleGroup(h, {
        accessibilityLabel: "Layout",
        value: list(model, "view"),
        onChange: (value) => set("view", value),
        items: [
          { value: "list", label: "List" },
          { value: "grid", label: "Grid" },
          { value: "calendar", label: "Calendar" }
        ]
      })
  },
  "x-toolbar": {
    view: (h, _model, set) =>
      Toolbar(h, {
        accessibilityLabel: "Product actions",
        actions: [
          {
            value: "edit",
            icon: "edit",
            accessibilityLabel: "Edit",
            onPress: set("action", "edit")
          },
          {
            value: "duplicate",
            icon: "duplicate",
            accessibilityLabel: "Duplicate",
            onPress: set("action", "duplicate")
          },
          {
            value: "archive",
            icon: "archive",
            accessibilityLabel: "Archive",
            onPress: set("action", "archive")
          },
          {
            value: "delete",
            icon: "delete",
            accessibilityLabel: "Delete",
            separated: true,
            onPress: set("action", "delete")
          }
        ]
      })
  },
  "x-slider": {
    init: { discount: 20 },
    view: (h, model, set) =>
      Slider(h, {
        label: "Discount",
        details: "Applies to every product in the collection",
        output: (value) => `${value}%`,
        props: {
          value: typeof model.discount === "number" ? model.discount : 0,
          min: 0,
          max: 100,
          step: 5
        },
        onEmit: {
          Moved: ({ value }) => set("discount", typeof value === "number" ? value : 0),
          Committed: () => undefined
        }
      })
  },
  "x-meter": {
    view: (h) =>
      Stack(
        h,
        { gap: "base" },
        Meter(h, {
          key: "storage",
          label: "Storage",
          value: 12,
          max: 16,
          valueText: "12 of 16 GB"
        }),
        Meter(h, {
          key: "products",
          label: "Products",
          value: 4800,
          max: 5000,
          valueText: "4,800 of 5,000",
          tone: "critical"
        })
      )
  },
  "x-otp-field": {
    init: { code: "12" },
    view: (h, model, set) =>
      OTPField(h, {
        label: "Verification code",
        details: "Enter the 6-digit code we sent to your phone",
        props: { value: Redacted.make(str(model, "code")), length: 6 },
        onEmit: {
          Updated: ({ value }) => set("code", Redacted.value(value)),
          Completed: () => undefined,
          Rejected: () => undefined
        }
      })
  },
  "x-time-field": {
    init: { time: "14:30" },
    view: (h, model, set) =>
      TimeField(h, {
        label: "Pickup time",
        props: { value: TimeOfDay.make(str(model, "time", "14:30")), locale: "en-US" },
        onEmit: { Committed: ({ time }) => set("time", time) }
      })
  },
  "x-combobox": {
    init: { open: false, value: "snowboard", text: "Snowboard" },
    view: (h, model, set) =>
      Combobox(h, {
        label: "Product",
        placeholder: "Search products",
        options: [
          { value: "snowboard", label: "Snowboard" },
          { value: "skis", label: "Skis" },
          { value: "wax", label: "Wax" },
          { value: "goggles", label: "Goggles" }
        ],
        props: {
          open: bool(model, "open"),
          value: typeof model.value === "string" ? model.value : null,
          inputValue: str(model, "text")
        },
        onEmit: {
          RequestedOpen: () => set("open", true),
          RequestedClose: () => set("open", false),
          Picked: ({ value }) => set("value", typeof value === "string" ? value : null),
          RequestedInputValue: ({ inputValue }) => set("text", inputValue),
          Highlighted: () => undefined,
          Settled: () => undefined
        }
      })
  },
  "x-alert-dialog": {
    init: { open: false },
    view: (h, model, set) =>
      AlertDialog(
        h,
        {
          trigger: { label: "Discard changes", tone: "critical" },
          heading: "Discard all unsaved changes?",
          props: { open: bool(model, "open") },
          onEmit: {
            RequestedOpen: () => set("open", true),
            RequestedClose: () => set("open", false),
            Settled: () => undefined
          },
          secondaryActions: Button(
            h,
            { variant: "secondary", onPress: set("open", false) },
            "Keep editing"
          ),
          primaryAction: Button(
            h,
            { variant: "primary", tone: "critical", onPress: set("open", false) },
            "Discard"
          )
        },
        Paragraph(h, {}, "Your edits will be lost.")
      )
  },
  "x-drawer": {
    init: { open: false },
    view: (h, model, set) =>
      Drawer(
        h,
        {
          trigger: { label: "Filters" },
          heading: "Filter orders",
          props: { open: bool(model, "open") },
          onEmit: {
            RequestedOpen: () => set("open", true),
            RequestedClose: () => set("open", false),
            Settled: () => undefined,
            Snapped: () => undefined
          },
          footer: Button(h, { variant: "primary", onPress: set("open", false) }, "Apply")
        },
        Stack(
          h,
          { gap: "base" },
          Paragraph(h, { color: "subdued" }, "Narrow the order list."),
          Checkbox(h, { key: "paid", label: "Paid", props: { checked: true } }),
          Checkbox(h, { key: "unfulfilled", label: "Unfulfilled", props: { checked: false } })
        )
      )
  },
  "x-context-menu": {
    init: { open: false },
    view: (h, model, set) =>
      ContextMenu(
        h,
        {
          props: { open: bool(model, "open") },
          actions: [
            { value: "duplicate", label: "Duplicate", icon: "duplicate" },
            { value: "archive", label: "Archive", icon: "archive" },
            { value: "delete", label: "Delete", icon: "delete", tone: "critical" }
          ],
          onEmit: {
            RequestedOpen: () => set("open", true),
            RequestedClose: () => set("open", false),
            Picked: ({ value }) => set("picked", value),
            Highlighted: () => undefined,
            Settled: () => undefined
          }
        },
        "Right-click this area"
      )
  },
  "x-preview-card": {
    init: { open: false },
    view: (h, model, set) =>
      Paragraph(
        h,
        {},
        "Fulfilled by ",
        PreviewCard(
          h,
          {
            href: "#",
            label: "Snow City Warehouse",
            props: { open: bool(model, "open") },
            onEmit: {
              RequestedOpen: () => set("open", true),
              RequestedClose: () => set("open", false),
              Settled: () => undefined
            }
          },
          Heading(h, {}, "Snow City Warehouse"),
          Paragraph(h, { color: "subdued" }, "12 Alpine Road, Whistler. Ships 140 orders a day."),
          Badge(h, { tone: "success" }, "Active")
        ),
        " on March 7."
      )
  },
  "x-scroll-area": {
    view: (h) =>
      ScrollArea(
        h,
        { maxBlockSize: "10rem" },
        OrderedList(
          h,
          ...Array.from({ length: 14 }, (_, index) => `Order #${1001 + index} was fulfilled`)
        )
      )
  },
  "x-toast": {
    view: (h) => Toasts(h, {}, ToastButtons(h, {}))
  }
}
