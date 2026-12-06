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

/** App-scoped. Its `token` is the SHA-256 hex of the human operator's token, so only the hash lives in the app. */
export const gateVerifier = defineProvider({
  name: "jstack human gate verifier",
  auth: {
    token: secrets({
      label: "Gate verifier hash",
      fields: object({ token: string({ minLength: 1, description: "SHA-256 hex of the human operator's token." }) }),
    }),
  },
  health: async () => ({ accountInfo: { externalId: "jstack-gate-verifier", displayName: "jstack human gate verifier" } }),
})

export const requirements = { app: { accounts: { github, gateVerifier } }, user: { accounts: { humanOperator: humanOperator.many() } } }

export type Reads = QueryContext<typeof requirements>
export type Writes = MutationContext<typeof requirements>
/** The context of work that runs without a caller, such as an app schedule. */
export type AppWrites = MutationContext<typeof requirements, "app">
