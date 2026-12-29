import { join } from "node:path"
import { stat } from "../cli.mts"
import type { Cartridges } from "./ports.mts"
export const hostPlugins = {
  discover(root) {
    const executable = join(root, "skills/omarchy-dev/scripts/omarchy-vm")
    return stat(executable)?.isFile() ? [{ name: "omarchy-dev", executable }] : []
  },
} satisfies Cartridges
