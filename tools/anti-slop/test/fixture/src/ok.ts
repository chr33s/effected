declare const value: { status: string } | null

if (value === null || value === undefined) {
  throw new Error("missing")
}

const ready = value.status === "Ready"
