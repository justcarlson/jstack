import {
  defineProvider,
  type MutationContext,
  object,
  type QueryContext,
  secrets,
  string,
  type WebhookContext,
} from "apps"
import { pemToPkcs8 } from "./github"
import { Option } from "effect"

/**
 * The GitHub App's raw private key (`.pem`). It has no `hosts`, so app code reads it as plain text
 * and signs its own RS256 JWT. With no App id configured, the same field may hold a plain token
 * (a PAT or a ready installation token), which keeps a standalone install simple.
 */
export const githubApp = defineProvider({
  name: "jstack GitHub App",
  auth: {
    token: secrets({
      label: "GitHub App private key (.pem)",
      fields: object({
        token: string({ minLength: 1, description: "The App's private key, as the raw .pem text. Or a plain GitHub token when no App id is set." }),
      }),
    }),
  },
  async health({ account }) {
    const key = account.fields.token
    const pem = Option.isSome(pemToPkcs8(key))
    // A PEM that does not parse is not usable as a key; anything else is read as a plain token.
    // oxlint-disable-next-line executor/no-try-catch-or-throw, executor/no-error-constructor -- the provider health hook reports a bad key by rejecting.
    if (key.includes("PRIVATE KEY") && !pem) throw new Error("the GitHub App private key is not a PEM RSA key")
    return { accountInfo: { externalId: "jstack-github-app", name: pem ? "jstack GitHub App key" : "jstack GitHub token" } }
  },
})

/** The shared secret GitHub signs each webhook delivery with (`X-Hub-Signature-256`). No `hosts`: app code reads it as plain text. */
export const webhookAuth = defineProvider({
  name: "jstack webhook secret",
  auth: {
    token: secrets({ label: "Webhook secret (JSTACK_WEBHOOK_SECRET)", fields: object({ token: string({ minLength: 16 }) }) }),
  },
  async health() {
    return { accountInfo: { externalId: "jstack-webhook", name: "jstack webhook secret" } }
  },
})

/** A personal token that only a signed-in human holds. No `hosts`: app code reads it as plain text to hash it. */
export const humanOperator = defineProvider({
  name: "jstack human operator",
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
  async health() {
    return { accountInfo: { externalId: "jstack-gate-verifier", name: "jstack human gate verifier" } }
  },
})

export const requirements = {
  app: { accounts: { githubApp, webhookAuth, gateVerifier } },
  user: { accounts: { humanOperator: humanOperator.many() } },
}

export type Reads = QueryContext<typeof requirements>
export type Writes = MutationContext<typeof requirements>
/** The context of work that runs without a caller, such as a workflow step. */
export type AppWrites = MutationContext<typeof requirements, "app">
export type Hook = WebhookContext<typeof requirements, "app">
