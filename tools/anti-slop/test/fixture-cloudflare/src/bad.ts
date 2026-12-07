declare const value: { _tag: string }
declare const owner: object
declare const key: string

export const ready = value._tag === "Ready"
export const read = Reflect.get(owner, key)
