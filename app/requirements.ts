import {
  bearer,
  defineProvider,
  type MutationContext,
  object,
  type QueryContext,
  secrets,
  string,
} from "apps"

export const github = defineProvider({
  name: "github",
  hosts: ["api.github.com"],
  auth: {
    token: secrets({
      label: "GitHub token",
      fields: object({
        token: string({ description: "A fine-grained token with pull request write access." }),
      }),
      request: ({ token }) => bearer(token),
    }),
  },
})

export const requirements = { app: { accounts: { github } } }

export type Reads = QueryContext<typeof requirements>
export type Writes = MutationContext<typeof requirements>
/** The context of work that runs without a caller, such as an app schedule. */
export type AppWrites = MutationContext<typeof requirements, "app">
