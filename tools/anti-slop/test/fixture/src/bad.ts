declare const value: { _tag: string }
declare const payload: unknown

if (value == null) {
  const ready = value._tag === "Ready"
}

const built = { _tag: "Ready", payload }
