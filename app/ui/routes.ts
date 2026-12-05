import { Route } from "effect/ui"
import type { TabId } from "./logic/types"

/**
 * One path per tab. A link, a reload and Back all land on the same page.
 * The union ends with a catch-all, which `Router.props` needs.
 */
export const AppRoute = Route.union({
  Inbox: Route.make("/"),
  Taste: Route.make("/taste"),
  Waves: Route.make("/waves"),
  Rig: Route.make("/rig"),
  NotFound: Route.make("/*"),
})

const TAB_OF_ROUTE: Readonly<Record<string, TabId>> = { Taste: "taste", Waves: "waves", Rig: "rig" }

export const tabOfRoute = (route: typeof AppRoute.Type): TabId =>
  // oxlint-disable-next-line executor/no-manual-tag-check -- a total lookup by route name; other names are the inbox.
  TAB_OF_ROUTE[route._tag] ?? "inbox"

const ROUTE_OF_TAB: Readonly<Record<TabId, () => typeof AppRoute.Type>> = {
  inbox: () => AppRoute.Inbox(),
  taste: () => AppRoute.Taste(),
  waves: () => AppRoute.Waves(),
  rig: () => AppRoute.Rig(),
}

export const routeOfTab = (tab: TabId): typeof AppRoute.Type => ROUTE_OF_TAB[tab]()

const HREF_OF_TAB: Readonly<Record<TabId, () => string>> = {
  inbox: () => AppRoute.Inbox.href(),
  taste: () => AppRoute.Taste.href(),
  waves: () => AppRoute.Waves.href(),
  rig: () => AppRoute.Rig.href(),
}

export const hrefOfTab = (tab: TabId): string => HREF_OF_TAB[tab]()
