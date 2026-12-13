import type { Plugin } from "vite"
import reyloEffect from "../dist/vite.js"

export const plugin: Plugin = reyloEffect({ serverEnvironments: ["ssr"] })
export const legacy: Plugin = reyloEffect({ nodeEnvironments: ["ssr"] })
