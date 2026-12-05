import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const ui = fileURLToPath(new URL("../app/ui", import.meta.url))

/**
 * Two builds of the same page.
 *
 * - default: a standalone preview over the demo client, into `dist-ui`.
 * - `--mode executor`: the page the Executor host serves, over `apps/client`.
 *   The host provides `apps` and `apps/client`, so they stay external.
 */
export default defineConfig(({ mode }) => {
  const live = mode === "executor"
  return {
    root: ui,
    base: "./",
    // Only the page needs a static host. The repo's `app/ui` has nothing to copy.
    publicDir: false,
    define: { __JSTACK_DEMO__: JSON.stringify(!live) },
    build: {
      outDir: fileURLToPath(new URL(live ? "./dist-ui-executor" : "./dist-ui", import.meta.url)),
      emptyOutDir: true,
      target: "es2022",
      sourcemap: false,
      rollupOptions: { external: live ? ["apps", "apps/client"] : [] },
    },
  }
})
