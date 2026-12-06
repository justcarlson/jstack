import { Effect, Predicate, Schema } from "effect"
import { Command, Component, Head, Router, UiSchema } from "effect/ui"
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html"
import { ShellCommands, ShellLogic, ShellMessage, pillLabel } from "./logic/shell"
import { TAB_ORDER, TabId, ThemeMode } from "./logic/types"
import { AppRoute, hrefOfTab, routeOfTab, tabOfRoute } from "./routes"
import { applyTheme } from "./theme"

// Each page loads from its own chunk. The `import()` is the only reference to
// the page module, so the entry chunk stays small.
const InboxPage = Component.lazy("InboxPage", () => import("./routes/Inbox").then((m) => m.Inbox))
const TastePage = Component.lazy("TastePage", () => import("./routes/Taste").then((m) => m.Taste))
const WavesPage = Component.lazy("WavesPage", () => import("./routes/Waves").then((m) => m.Waves))
const RigPage = Component.lazy("RigPage", () => import("./routes/Rig").then((m) => m.Rig))

const Navigation = Router.navigable(AppRoute)

/** Messages only the browser has: moving to a tab means moving the URL. */
const WebMessage = UiSchema.TaggedEnum({
  NavigatedTab: { tab: TabId },
  PressedTabKey: { delta: Schema.Number },
})

const ApplyTheme = Command.make("ApplyTheme", { args: { mode: ThemeMode } },({ mode }) => Effect.sync(() => applyTheme(mode)))

const TAB_LABELS: Readonly<Record<TabId, string>> = {
  inbox: "Inbox",
  taste: "Taste",
  waves: "Waves",
  rig: "Display",
}

const NAVIGATE = {
  inbox: () => Navigation.Inbox.push(),
  taste: () => Navigation.Taste.push(),
  waves: () => Navigation.Waves.push(),
  rig: () => Navigation.Rig.push(),
} as const

const navigate = (tab: TabId) => NAVIGATE[tab]()

const loading = <M>(h: Html.H<M>) => h.p.class("note").attr("role", "status").children("Loading…")
const failed = <M>(h: Html.H<M>) => h.p.class("err").attr("role", "alert").children("This page could not load. Reload to try again.")

export const App = Html.component(ShellLogic, { message: WebMessage })
  .make({
    update: {
      NavigatedTab: ($, { tab }) => $.run(navigate(tab).pipe(Command.asNoop)),
      PressedTabKey: ($, { delta }) => {
        const at = TAB_ORDER.indexOf($.model.tab)
        const tab = TAB_ORDER[(((at + delta) % TAB_ORDER.length) + TAB_ORDER.length) % TAB_ORDER.length] ?? $.model.tab
        return $.run(navigate(tab).pipe(Command.asNoop))
      },
      // The logic changed the mode. The browser paints and remembers it.
      CycledTheme: ($) => $.run(ApplyTheme.make({ mode: $.model.theme }).pipe(Command.asNoop)),
      ChangedTheme: ($) => $.run(ApplyTheme.make({ mode: $.model.theme }).pipe(Command.asNoop)),
    },
    subscriptions: ({ model }) => [
      // A link, Back or a reload moves the URL, and the tab follows it.
      Router.subscription(AppRoute, routeOfTab(model.tab), (route) => ShellMessage.SelectedTab({ tab: tabOfRoute(route) })),
      HtmlSubscription.keySequences([
        { key: "ArrowLeft", message: WebMessage.PressedTabKey({ delta: -1 }) },
        { key: "ArrowRight", message: WebMessage.PressedTabKey({ delta: 1 }) },
        { key: "Home", message: WebMessage.NavigatedTab({ tab: "inbox" }) },
        { key: "End", message: WebMessage.NavigatedTab({ tab: "rig" }) },
      ]),
    ],
    head: ({ model }) => [
      Head.titleTemplate((title) => `${title} · Jstack`),
      Head.title(`${TAB_LABELS[model.tab]}`),
      HtmlHead.lang("en"),
    ],
    view: (h, model) =>
      h.div.class("wrap").children(
        h.header.class("mast").children(
          h.div.class("logo").children("Jstack", h.small.children("Executor console")),
          h.div.class("mast-end").children(
            h.span.class("pill").attr("role", "status").attr("data-stage", model.epic === null ? "idle" : model.epic.stage).children(pillLabel(model.epic)),
            h.button
              .class("pill")
              .attr("type", "button")
              .attr("data-act", "theme")
              .attr("aria-label", `Theme: ${model.theme}. Press to change.`)
              .on("click", ShellMessage.CycledTheme())
              .children(`Theme: ${model.theme}`),
          ),
        ),
        h.nav.class("tabs").attr("aria-label", "Sections").children(
          TAB_ORDER.map((tab) =>
            h.a
              .class("tab")
              .attr("href", hrefOfTab(tab))
              .attr("data-tab", tab)
              .attr("aria-current", model.tab === tab ? "page" : "false")
              .children(
                TAB_LABELS[tab],
                tab === "inbox" &&
                  h.span.class("badge").attr("data-zero", model.inboxCount === 0 ? "true" : "false").attr("aria-label", `${model.inboxCount} waiting`).children(String(model.inboxCount)),
              ),
          ),
        ),
        h.main.children(
          model.error !== null && h.p.class("err").attr("role", "alert").children(model.error),
          model.tab === "inbox" &&
            InboxPage(h, {
              key: "inbox",
              onEmit: {
                ChangedGates: () => ShellMessage.ChangedGates(),
                SteeredEpic: () => ShellMessage.SteeredEpic(),
                RequestedTab: ({ tab }) => WebMessage.NavigatedTab({ tab }),
              },
              fallback: (result) => (Predicate.isTagged(result, "Failure") ? failed(h) : loading(h)),
            }),
          model.tab === "taste" &&
            TastePage(h, {
              key: "taste",
              onEmit: { PickedTaste: () => ShellMessage.PickedTaste() },
              fallback: (result) => (Predicate.isTagged(result, "Failure") ? failed(h) : loading(h)),
            }),
          model.tab === "waves" &&
            WavesPage(h, {
              key: "waves",
              fallback: (result) => (Predicate.isTagged(result, "Failure") ? failed(h) : loading(h)),
            }),
          model.tab === "rig" &&
            RigPage(h, {
              key: "rig",
              props: { theme: model.theme, logOpen: model.logOpen },
              onEmit: {
                CycledTheme: () => ShellMessage.CycledTheme(),
                ToggledLog: () => ShellMessage.ToggledLog(),
              },
              fallback: (result) => (Predicate.isTagged(result, "Failure") ? failed(h) : loading(h)),
            }),
        ),
        h.aside.class("dev").attr("aria-label", "Message log").children(
          h.div.class("devbar").children(
            h.code.class("latest").children(model.log.length === 0 ? "no messages yet" : (model.log[model.log.length - 1] ?? "")),
            h.button
              .class("devbtn")
              .attr("type", "button")
              .attr("data-act", "log")
              .attr("aria-expanded", model.logOpen ? "true" : "false")
              .on("click", ShellMessage.ToggledLog())
              .children(model.logOpen ? "Hide log" : "Log"),
          ),
          model.logOpen &&
            h.ol.class("loglist").children(
              model.log.map((entry, i) => h.li.children(h.span.children(String(i + 1)), h.span.class("lm").children(entry))).reverse(),
            ),
        ),
      ),
  })
  .pipe(Component.provide(ShellCommands))
