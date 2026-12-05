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

/** A personal token that only a signed-in human holds. No `hosts`: app code reads it as plain text to hash it. */
export const humanOperator = defineProvider({
  name: "human-operator",
  auth: {
    token: secrets({
      label: "Operator token",
      fields: object({ token: string({ minLength: 1, description: "A personal token that proves a human is at the console." }) }),
    }),
  },
})

export const requirements = { app: { accounts: { github } }, user: { accounts: { humanOperator: humanOperator.many() } } }

export type Reads = QueryContext<typeof requirements>
export type Writes = MutationContext<typeof requirements>
/** The context of work that runs without a caller, such as an app schedule. */
export type AppWrites = MutationContext<typeof requirements, "app">
