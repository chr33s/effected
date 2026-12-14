/**
 * The Polaris side of the preview: one entry per web component, written as
 * the markup an app would put in the admin. `preview.ts` draws each entry
 * next to the matching `@chr33s/effected-polaris` view, and
 * `scripts/dump.js` reads the same markup to capture Polaris's shadow DOM.
 */
export interface CatalogEntry {
  readonly id: string
  readonly title: string
  readonly group: string
  readonly polaris: string
}

export const catalog: ReadonlyArray<CatalogEntry> = [
  // Actions
  {
    id: "button",
    title: "Button",
    group: "Actions",
    polaris: `<s-stack direction="inline" gap="base">
  <s-button variant="primary">Save</s-button>
  <s-button>Cancel</s-button>
  <s-button variant="tertiary">Tertiary</s-button>
  <s-button tone="critical">Delete</s-button>
  <s-button variant="primary" tone="critical">Delete</s-button>
  <s-button icon="plus">Add product</s-button>
  <s-button icon="duplicate" variant="tertiary" accessibilityLabel="Duplicate"></s-button>
  <s-button disabled>Disabled</s-button>
  <s-button variant="primary" disabled>Disabled</s-button>
</s-stack>`
  },
  {
    id: "button-group",
    title: "Button group",
    group: "Actions",
    polaris: `<s-button-group>
  <s-button slot="secondary-actions">Cancel</s-button>
  <s-button slot="primary-action" variant="primary">Save</s-button>
</s-button-group>`
  },
  {
    id: "link",
    title: "Link",
    group: "Actions",
    polaris: `<s-paragraph>Read the <s-link href="#">fulfillment guide</s-link> before shipping.</s-paragraph>`
  },
  {
    id: "clickable-chip",
    title: "Clickable chip",
    group: "Actions",
    polaris: `<s-stack direction="inline" gap="small-300">
  <s-clickable-chip>Shirts</s-clickable-chip>
  <s-clickable-chip color="strong">Hats</s-clickable-chip>
</s-stack>`
  },
  // Feedback
  {
    id: "badge",
    title: "Badge",
    group: "Feedback and status indicators",
    polaris: `<s-stack direction="inline" gap="small-300">
  <s-badge>Draft</s-badge>
  <s-badge tone="info">Info</s-badge>
  <s-badge tone="success">Active</s-badge>
  <s-badge tone="caution">Caution</s-badge>
  <s-badge tone="warning">Pending</s-badge>
  <s-badge tone="critical">Overdue</s-badge>
  <s-badge tone="success" color="strong">Paid</s-badge>
  <s-badge tone="critical" icon="alert-circle">Action required</s-badge>
</s-stack>`
  },
  {
    id: "banner",
    title: "Banner",
    group: "Feedback and status indicators",
    polaris: `<s-stack gap="base">
  <s-banner heading="Order archived">This order was archived on March 7, 2026.</s-banner>
  <s-banner tone="info" heading="Shipping rates updated">Rates for international orders changed.</s-banner>
  <s-banner tone="success" heading="Payment captured">The customer was charged $42.00.</s-banner>
  <s-banner tone="warning" heading="Low stock" dismissible>3 products are running low.</s-banner>
  <s-banner tone="critical" heading="Payment failed">Update the card on file.</s-banner>
</s-stack>`
  },
  {
    id: "progress",
    title: "Progress",
    group: "Feedback and status indicators",
    polaris: `<s-stack gap="base">
  <s-progress value="0.4" accessibilityLabel="Uploading"></s-progress>
  <s-progress value="0.9" tone="critical" accessibilityLabel="Storage"></s-progress>
</s-stack>`
  },
  {
    id: "spinner",
    title: "Spinner",
    group: "Feedback and status indicators",
    polaris: `<s-stack direction="inline" gap="base">
  <s-spinner accessibilityLabel="Loading"></s-spinner>
  <s-spinner size="large" accessibilityLabel="Loading"></s-spinner>
</s-stack>`
  },
  // Forms
  {
    id: "text-field",
    title: "Text field",
    group: "Forms",
    polaris: `<s-stack gap="base">
  <s-text-field label="Store name" placeholder="Become a merchant" details="Shown on your storefront"></s-text-field>
  <s-text-field label="Phone number" prefix="+1" value="555 0100"></s-text-field>
  <s-text-field label="Weight" suffix="kg" error="Weight must be greater than 0"></s-text-field>
  <s-text-field label="SKU" value="SKU-1042" disabled></s-text-field>
</s-stack>`
  },
  {
    id: "text-area",
    title: "Text area",
    group: "Forms",
    polaris: `<s-text-area label="Description" rows="3" placeholder="Describe the product"></s-text-area>`
  },
  {
    id: "number-field",
    title: "Number field",
    group: "Forms",
    polaris: `<s-number-field label="Quantity" value="3" min="0"></s-number-field>`
  },
  {
    id: "money-field",
    title: "Money field",
    group: "Forms",
    polaris: `<s-money-field label="Price" value="19.99"></s-money-field>`
  },
  {
    id: "search-field",
    title: "Search field",
    group: "Forms",
    polaris: `<s-search-field label="Search" labelAccessibilityVisibility="exclusive" placeholder="Search orders"></s-search-field>`
  },
  {
    id: "password-field",
    title: "Password field",
    group: "Forms",
    polaris: `<s-password-field label="Password" value="hunter22"></s-password-field>`
  },
  {
    id: "email-field",
    title: "Email field",
    group: "Forms",
    polaris: `<s-email-field label="Email" placeholder="bernadette@example.com"></s-email-field>`
  },
  {
    id: "url-field",
    title: "URL field",
    group: "Forms",
    polaris: `<s-url-field label="Website" placeholder="https://example.com"></s-url-field>`
  },
  {
    id: "date-field",
    title: "Date field",
    group: "Forms",
    polaris: `<s-date-field label="Ship date" value="2026-12-14"></s-date-field>`
  },
  {
    id: "date-picker",
    title: "Date picker",
    group: "Forms",
    polaris: `<s-date-picker value="2026-12-14" view="2026-12"></s-date-picker>`
  },
  {
    id: "select",
    title: "Select",
    group: "Forms",
    polaris: `<s-select label="Sort by" value="newest">
  <s-option value="newest">Newest update</s-option>
  <s-option value="oldest">Oldest update</s-option>
  <s-option value="az">Title A–Z</s-option>
</s-select>`
  },
  {
    id: "checkbox",
    title: "Checkbox",
    group: "Forms",
    polaris: `<s-stack gap="small-300">
  <s-checkbox label="Email me with news and offers"></s-checkbox>
  <s-checkbox label="Track quantity" checked></s-checkbox>
  <s-checkbox label="Some variants" indeterminate></s-checkbox>
  <s-checkbox label="Charge tax" details="Applies to all markets" checked></s-checkbox>
  <s-checkbox label="Disabled" disabled></s-checkbox>
</s-stack>`
  },
  {
    id: "choice-list",
    title: "Choice list",
    group: "Forms",
    polaris: `<s-stack gap="base">
  <s-choice-list label="Shipping method" name="shipping">
    <s-choice value="standard" selected>Standard</s-choice>
    <s-choice value="express">Express</s-choice>
    <s-choice value="pickup">Local pickup</s-choice>
  </s-choice-list>
  <s-choice-list label="Sales channels" name="channels" multiple>
    <s-choice value="online" selected>Online Store</s-choice>
    <s-choice value="pos">Point of Sale</s-choice>
  </s-choice-list>
</s-stack>`
  },
  {
    id: "switch",
    title: "Switch",
    group: "Forms",
    polaris: `<s-stack gap="small-300">
  <s-switch label="Enable notifications"></s-switch>
  <s-switch label="Auto-archive orders" checked></s-switch>
  <s-switch label="Disabled" disabled></s-switch>
</s-stack>`
  },
  {
    id: "drop-zone",
    title: "Drop zone",
    group: "Forms",
    polaris: `<s-drop-zone label="Product images" accept="image/*" multiple></s-drop-zone>`
  },
  // Layout
  {
    id: "box",
    title: "Box",
    group: "Layout and structure",
    polaris: `<s-box padding="base" background="subdued" border="base" borderRadius="base">Box with padding, background and border</s-box>`
  },
  {
    id: "stack",
    title: "Stack",
    group: "Layout and structure",
    polaris: `<s-stack direction="inline" gap="base" alignItems="center">
  <s-badge>One</s-badge><s-badge>Two</s-badge><s-badge>Three</s-badge>
</s-stack>`
  },
  {
    id: "grid",
    title: "Grid",
    group: "Layout and structure",
    polaris: `<s-grid gridTemplateColumns="1fr 1fr 1fr" gap="base">
  <s-box padding="base" background="subdued" borderRadius="base">1</s-box>
  <s-box padding="base" background="subdued" borderRadius="base">2</s-box>
  <s-box padding="base" background="subdued" borderRadius="base">3</s-box>
</s-grid>`
  },
  {
    id: "divider",
    title: "Divider",
    group: "Layout and structure",
    polaris: `<s-stack gap="base"><s-text>Above</s-text><s-divider></s-divider><s-text>Below</s-text></s-stack>`
  },
  {
    id: "section",
    title: "Section",
    group: "Layout and structure",
    polaris: `<s-section heading="Inventory">
  <s-paragraph>Track stock across 2 locations.</s-paragraph>
</s-section>`
  },
  {
    id: "lists",
    title: "Ordered and unordered list",
    group: "Layout and structure",
    polaris: `<s-stack gap="base">
  <s-ordered-list><s-list-item>Pick</s-list-item><s-list-item>Pack</s-list-item><s-list-item>Ship</s-list-item></s-ordered-list>
  <s-unordered-list><s-list-item>Red</s-list-item><s-list-item>Green</s-list-item></s-unordered-list>
</s-stack>`
  },
  {
    id: "table",
    title: "Table",
    group: "Layout and structure",
    polaris: `<s-table>
  <s-table-header-row>
    <s-table-header>Product</s-table-header>
    <s-table-header>Status</s-table-header>
    <s-table-header format="numeric">Inventory</s-table-header>
  </s-table-header-row>
  <s-table-body>
    <s-table-row><s-table-cell>Snowboard</s-table-cell><s-table-cell><s-badge tone="success">Active</s-badge></s-table-cell><s-table-cell>12</s-table-cell></s-table-row>
    <s-table-row><s-table-cell>Wax</s-table-cell><s-table-cell><s-badge>Draft</s-badge></s-table-cell><s-table-cell>140</s-table-cell></s-table-row>
  </s-table-body>
</s-table>`
  },
  // Media
  {
    id: "avatar",
    title: "Avatar",
    group: "Media and visuals",
    polaris: `<s-stack direction="inline" gap="base" alignItems="center">
  <s-avatar initials="AL" alt="Ada Lovelace"></s-avatar>
  <s-avatar initials="GH" size="large" alt="Grace Hopper"></s-avatar>
  <s-avatar alt="Customer"></s-avatar>
</s-stack>`
  },
  {
    id: "icon",
    title: "Icon",
    group: "Media and visuals",
    polaris: `<s-stack direction="inline" gap="base">
  <s-icon type="plus"></s-icon>
  <s-icon type="search"></s-icon>
  <s-icon type="alert-circle" tone="critical"></s-icon>
  <s-icon type="check-circle" tone="success"></s-icon>
</s-stack>`
  },
  {
    id: "thumbnail",
    title: "Thumbnail",
    group: "Media and visuals",
    polaris: `<s-stack direction="inline" gap="base" alignItems="center">
  <s-thumbnail size="small" alt="Product"></s-thumbnail>
  <s-thumbnail alt="Product"></s-thumbnail>
  <s-thumbnail size="large" alt="Product"></s-thumbnail>
</s-stack>`
  },
  // Typography
  {
    id: "heading",
    title: "Heading",
    group: "Typography and content",
    polaris: `<s-heading>Online store dashboard</s-heading>`
  },
  {
    id: "text",
    title: "Text and paragraph",
    group: "Typography and content",
    polaris: `<s-stack gap="small-300">
  <s-paragraph>Plain paragraph text.</s-paragraph>
  <s-paragraph color="subdued">Subdued paragraph text.</s-paragraph>
  <s-text type="strong">Strong text</s-text>
  <s-text tone="critical">Critical text</s-text>
  <s-text tone="success">Success text</s-text>
</s-stack>`
  },
  {
    id: "chip",
    title: "Chip",
    group: "Typography and content",
    polaris: `<s-stack direction="inline" gap="small-300">
  <s-chip>Wholesale</s-chip>
  <s-chip color="strong">VIP</s-chip>
</s-stack>`
  },
  // Overlays
  {
    id: "tooltip",
    title: "Tooltip",
    group: "Overlays",
    polaris: `<s-button interestFor="preview-tooltip">Hover me</s-button>
<s-tooltip id="preview-tooltip">Copy order number</s-tooltip>`
  },
  {
    id: "popover",
    title: "Popover",
    group: "Overlays",
    polaris: `<s-button commandFor="preview-popover">Open popover</s-button>
<s-popover id="preview-popover"><s-box padding="base"><s-paragraph>Popover content</s-paragraph></s-box></s-popover>`
  },
  {
    id: "menu",
    title: "Menu",
    group: "Actions",
    polaris: `<s-button commandFor="preview-menu">More actions</s-button>
<s-menu id="preview-menu" accessibilityLabel="Order actions">
  <s-button icon="duplicate">Duplicate</s-button>
  <s-button icon="archive">Archive</s-button>
  <s-button icon="delete" tone="critical">Delete</s-button>
</s-menu>`
  },
  {
    id: "modal",
    title: "Modal",
    group: "Overlays",
    polaris: `<s-button commandFor="preview-modal">Open modal</s-button>
<s-modal id="preview-modal" heading="Delete product?">
  <s-paragraph>This can't be undone.</s-paragraph>
  <s-button slot="secondary-actions" commandFor="preview-modal" command="--hide">Cancel</s-button>
  <s-button slot="primary-action" variant="primary" tone="critical" commandFor="preview-modal" command="--hide">Delete</s-button>
</s-modal>`
  }
]

export interface ExtraEntry {
  readonly id: string
  readonly title: string
  /** The `effect/ui/kit` component the view function draws. */
  readonly kit: string
}

/**
 * `effect/ui/kit` components with no Polaris web component. The preview draws
 * them below the catalog, in the kit column only, styled by `extras.css`.
 */
export const extras: ReadonlyArray<ExtraEntry> = [
  { id: "x-tabs", title: "Tabs", kit: "Tabs" },
  { id: "x-accordion", title: "Accordion", kit: "Accordion" },
  { id: "x-collapsible", title: "Collapsible", kit: "Collapsible" },
  { id: "x-toggle", title: "Toggle", kit: "Toggle" },
  { id: "x-toggle-group", title: "Toggle group", kit: "ToggleGroup" },
  { id: "x-toolbar", title: "Toolbar", kit: "Toolbar" },
  { id: "x-slider", title: "Slider", kit: "Slider" },
  { id: "x-meter", title: "Meter", kit: "Meter" },
  { id: "x-otp-field", title: "One-time code field", kit: "OTPField" },
  { id: "x-time-field", title: "Time field", kit: "TimeField" },
  { id: "x-combobox", title: "Combobox", kit: "Combobox" },
  { id: "x-alert-dialog", title: "Alert dialog", kit: "AlertDialog" },
  { id: "x-drawer", title: "Drawer", kit: "Drawer" },
  { id: "x-context-menu", title: "Context menu", kit: "ContextMenu" },
  { id: "x-preview-card", title: "Preview card", kit: "PreviewCard" },
  { id: "x-scroll-area", title: "Scroll area", kit: "ScrollArea" },
  { id: "x-toast", title: "Toast", kit: "ToastProvider" }
]
