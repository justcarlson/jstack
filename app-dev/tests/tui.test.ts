import { TestOpenTuiEvents } from "@effect/ui-opentui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { TestHost } from "effect/ui/testing"
import { DemoExecutorAppClient } from "../../app/ui/ExecutorAppClient"
import { InboxScreen, TasteScreen, TuiApp } from "../../tui/screens"

// FFI-free: TestHost with the fake terminal events never loads OpenTUI's native library.
const host = Layer.mergeAll(TestHost.layer(), TestOpenTuiEvents.layer, DemoExecutorAppClient(0))

const press = (key: string) => TestOpenTuiEvents.pressKey(key).pipe(Effect.andThen(TestHost.settle))

describe("jstack tui over the shared logic", () => {
  it.effect("a gate needs a, then y: the keys walk pending -> confirming -> approved", () =>
    Effect.gen(function* () {
      const root = yield* TestHost.mount(InboxScreen, {})
      yield* TestHost.settle
      expect(root.model()?.rows[0]?.phase).toBe("pending")

      yield* press("a")
      expect(root.model()?.rows[0]?.phase).toBe("confirming")

      yield* press("y")
      expect(root.model()?.rows[0]?.phase).toBe("approved")
    }).pipe(Effect.provide(host), Effect.scoped),
  )

  it.effect("n cancels a confirming gate and nothing is sent", () =>
    Effect.gen(function* () {
      const root = yield* TestHost.mount(InboxScreen, {})
      yield* TestHost.settle
      yield* press("r")
      expect(root.model()?.rows[0]?.choice).toBe("reject")
      yield* press("n")
      expect(root.model()?.rows[0]?.phase).toBe("pending")
    }).pipe(Effect.provide(host), Effect.scoped),
  )

  it.effect("taste: arrows select a blind card, s ships, then the families show", () =>
    Effect.gen(function* () {
      const root = yield* TestHost.mount(TasteScreen, {})
      yield* TestHost.settle
      expect(root.model()?.round?.cards.every((c) => c.family === null)).toBe(true)

      yield* press("s")
      // No card is selected yet, so nothing ships.
      expect(root.model()?.shipping).toBe(false)

      yield* press("right")
      expect(root.model()?.selected).not.toBeNull()
      yield* press("s")
      expect(root.model()?.round?.status).toBe("picked")
      expect(root.model()?.round?.cards.every((c) => c.family !== null)).toBe(true)
      expect(root.model()?.epic?.stage).toBe("wave_running")
    }).pipe(Effect.provide(host), Effect.scoped),
  )

  it.effect("the shell: 1-4 pick a tab and t cycles the theme auto -> light -> dark", () =>
    Effect.gen(function* () {
      const root = yield* TestHost.mount(TuiApp, { tab: "inbox", theme: "auto" })
      yield* TestHost.settle
      yield* press("3")
      expect(root.model()?.tab).toBe("waves")
      yield* press("t")
      expect(root.model()?.theme).toBe("light")
      yield* press("t")
      expect(root.model()?.theme).toBe("dark")
      yield* press("4")
      expect(root.model()?.tab).toBe("rig")
      // On the Rig tab the page owns `t` and the shell still hears it through the event.
      yield* press("t")
      expect(root.model()?.theme).toBe("auto")
      yield* press("l")
      expect(root.model()?.logOpen).toBe(true)
      expect(root.model()?.log).toContain("ThemeChanged auto")
    }).pipe(Effect.provide(host), Effect.scoped),
  )
})
