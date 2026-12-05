import { Effect, Layer } from "effect"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { App } from "./App"
import { DemoExecutorAppClient } from "./ExecutorAppClient"
import { AppRoute, tabOfRoute } from "./routes"
import { applyTheme, readStoredTheme } from "./theme"
import "./theme.css"

/** Set by Vite: true only in the standalone demo build. Unset, the page is live. */
declare const __JSTACK_DEMO__: boolean | undefined
const demo = typeof __JSTACK_DEMO__ !== "undefined" && __JSTACK_DEMO__

// A failed chunk request can be cached by the browser and fail every later
// load, so reload once on Vite's preload error.
window.addEventListener("vite:preloadError", () => window.location.reload())

const theme = readStoredTheme()
applyTheme(theme)

// Hash routes work on any static host, with no server rewrites.
const props = Effect.gen(function* () {
  const { route } = yield* Router.props(AppRoute)
  return { tab: tabOfRoute(route), theme }
})

const root = document.getElementById("app")

// The standalone preview shows a fixed demo. Only the Executor build talks to the app.
// The live layer sits behind a constant `if`, so the standalone build drops it
// and the `apps` bridge it imports.
const client = demo
  ? DemoExecutorAppClient(150)
  : Layer.unwrap(Effect.promise(() => import("./ExecutorAppClientLive").then((m) => m.ExecutorAppClientLive)))

// A page without #app has nothing to mount into.
if (root !== null) {
  const Main = BrowserHost.mount(App, props, root).pipe(
    Layer.provide([BrowserRouter.layerHash({ routes: AppRoute }), client]),
  )
  Layer.launch(Main).pipe(Effect.runFork)
}
