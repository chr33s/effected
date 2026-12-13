import type * as esbuild from "esbuild"
import plugin from "../dist/esbuild.js"

export const reylo: esbuild.Plugin = plugin()
