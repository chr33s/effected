import { fileURLToPath } from "node:url"
import { transformSync } from "@nkzw/fbtee-compiler"

type Load = (
  url: string,
  context: { format?: string | null },
  next: (
    url: string,
    context: { format?: string | null }
  ) => Promise<{ format?: string | null; source?: unknown }>
) => Promise<{ format?: string | null; source?: unknown; shortCircuit?: boolean }>

export const load: Load = async (url, context, next) => {
  const result = await next(url, context)
  if (
    !url.startsWith("file:") ||
    !url.endsWith(".ts") ||
    !url.includes("/test/") ||
    url.includes("/fbtee-")
  ) {
    return result
  }
  const filename = fileURLToPath(url)
  const source = String(result.source)
  if (!/\bfb[st]\(/.test(source)) {
    return result
  }
  const { code, errors } = transformSync(filename, source)
  if (errors.length > 0) {
    throw new Error(`${filename}: ${errors.map((error) => error.message).join("\n")}`)
  }
  return { ...result, source: code }
}
