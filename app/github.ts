import { Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { GitHubError, InvalidInputError } from "./errors"
import type { PolicyClearance } from "./policy"
import type { VerifiedProof } from "./proof"
import type { ExecutorCtx, GateClearance, GithubAuth } from "./store"

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const SHA = /^[0-9a-f]{7,64}$/i
const REF = /^[A-Za-z0-9_./-]{1,200}$/
const PER_PAGE = 100
/** GitHub lists at most this many files of one PR. A full list of this size may be cut short. */
const FILE_CAP = 3000
const MAX_PAGES = 30
/** An installation token lives 60 minutes; renew after 45. */
const TOKEN_TTL_MS = 45 * 60 * 1000

export const POLICY_CHECK = "jstack/policy"

const repoPath = (repo: string): Effect.Effect<string, InvalidInputError> =>
  REPO.test(repo) && !repo.split("/").some((part) => part === "." || part === "..")
    ? Effect.succeed(`/repos/${repo}`)
    : Effect.fail(new InvalidInputError({ message: "repo must look like owner/name" }))

/** Only `owner/name` and a positive PR number may reach a request path. */
const pullPath = (repo: string, pr: number): Effect.Effect<string, InvalidInputError> =>
  Number.isInteger(pr) && pr > 0
    ? Effect.map(repoPath(repo), (base) => `${base}/pulls/${pr}`)
    : Effect.fail(new InvalidInputError({ message: "pull request number must be a positive integer" }))

const shaOk = (sha: string): Effect.Effect<string, InvalidInputError> =>
  SHA.test(sha) ? Effect.succeed(sha) : Effect.fail(new InvalidInputError({ message: "sha must be a hex commit id" }))

const refOk = (ref: string): Effect.Effect<string, InvalidInputError> =>
  REF.test(ref) && !ref.includes("..")
    ? Effect.succeed(ref)
    : Effect.fail(new InvalidInputError({ message: "ref is not a safe branch, tag or commit" }))

const assetPath = (path: string): Effect.Effect<string, InvalidInputError> =>
  path !== "" && !path.startsWith("/") && !path.split("/").some((part) => part === "" || part === "." || part === "..")
    ? Effect.succeed(path.split("/").map(encodeURIComponent).join("/"))
    : Effect.fail(new InvalidInputError({ message: "asset path must be a clean relative path" }))

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

const PullWire = Schema.Struct({
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({ default_branch: Schema.String }),
  }),
  body: Schema.NullOr(Schema.String),
  mergeable_state: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  draft: Schema.optional(Schema.Boolean),
  merged: Schema.optional(Schema.Boolean),
})
const FileWire = Schema.Array(
  Schema.Struct({ filename: Schema.String, previous_filename: Schema.optional(Schema.NullOr(Schema.String)) }),
)
const CompareWire = Schema.Struct({
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({ filename: Schema.String, previous_filename: Schema.optional(Schema.NullOr(Schema.String)) }),
    ),
  ),
})
const CompareStatusWire = Schema.Struct({ status: Schema.String })
const CheckRunsWire = Schema.Struct({
  total_count: Schema.Number,
  check_runs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      app: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.Number }))),
    }),
  ),
})
const ReviewsWire = Schema.Array(
  Schema.Struct({
    state: Schema.String,
    commit_id: Schema.optional(Schema.NullOr(Schema.String)),
    user: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  }),
)
const ThreadsWire = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      pullRequest: Schema.Struct({
        reviewThreads: Schema.Struct({
          pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
          nodes: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              isResolved: Schema.Boolean,
              path: Schema.NullOr(Schema.String),
              line: Schema.NullOr(Schema.Number),
              comments: Schema.Struct({
                nodes: Schema.Array(Schema.Struct({ body: Schema.String })),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
})
const MergeWire = Schema.Struct({ sha: Schema.String })
const TokenWire = Schema.Struct({ token: Schema.String })
const InstallationWire = Schema.Struct({ id: Schema.Number })

const decodeBody = <A, I>(codec: Schema.Codec<A, I>) => (text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(codec))(text).pipe(
    Effect.mapError(() => new GitHubError({ status: 502, message: "github sent an unreadable body" })),
  )

// ---------------------------------------------------------------------------
// Domain shapes the policy reads
// ---------------------------------------------------------------------------

export interface PullInfo {
  readonly headSha: string
  readonly baseRef: string
  readonly defaultBranch: string
  readonly body: string
  readonly mergeableState: string
  readonly state: string
  readonly draft: boolean
  readonly merged: boolean
}
export interface ChangedFile {
  readonly filename: string
  readonly previousFilename: string | null
}
export interface ChangedFiles {
  readonly files: ReadonlyArray<ChangedFile>
  /** True when the list may be cut short: the cap or the page limit was hit. */
  readonly truncated: boolean
}
export interface CheckRunInfo {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  /** The GitHub App that owns the run (`integration_id`); 15368 is GitHub Actions. */
  readonly appId: number | null
}
export interface ReviewInfo {
  readonly login: string
  /** `approved`, `changes_requested` or `dismissed`; comments never count. */
  readonly state: string
  readonly commitId: string | null
}
export interface ThreadInfo {
  readonly id: string
  readonly path: string | null
  readonly line: number | null
  readonly body: string
}
export type PolicyCheckState = "in_progress" | "action_required" | "success"
export interface PolicyCheck {
  readonly state: PolicyCheckState
  readonly title: string
  readonly summary: string
}

// ---------------------------------------------------------------------------
// GitHub App auth: RS256 JWT over a PKCS#8 key
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()
const bytes = (values: ReadonlyArray<number>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(values.length))
  out.set(values)
  return out
}
const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((n, part) => n + part.length, 0)))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const derLength = (n: number): ReadonlyArray<number> =>
  n < 0x80 ? [n] : n <= 0xff ? [0x81, n] : n <= 0xffff ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]
const derTlv = (tag: number, body: Uint8Array): Uint8Array<ArrayBuffer> =>
  concat(bytes([tag, ...derLength(body.length)]), body)

/** INTEGER 0, then the rsaEncryption AlgorithmIdentifier with its NULL parameters. */
const PKCS8_PREFIX = bytes([0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00])

/** Wrap a PKCS#1 `RSAPrivateKey` in a PKCS#8 `PrivateKeyInfo`, the only form Web Crypto imports. */
export const pkcs1ToPkcs8 = (pkcs1: Uint8Array): Uint8Array<ArrayBuffer> =>
  derTlv(0x30, concat(PKCS8_PREFIX, derTlv(0x04, pkcs1)))

/** A PEM block by its dashed header, so no private-key banner appears as a literal in this source. */
const PEM = /-{5}BEGIN ([A-Z ]+)-{5}([\s\S]+?)-{5}END \1-{5}/

/** Decode base64; malformed text is `none`, never a thrown `DOMException`. */
const fromBase64 = (text: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  const clean = text.replace(/\s+/g, "")
  const ok = /^[A-Za-z0-9+/]*={0,2}$/.test(clean) && clean.length % 4 !== 1 && (clean.length % 4 === 0 || !clean.includes("="))
  return ok ? Option.some(bytes(Array.from(atob(clean), (char) => char.charCodeAt(0)))) : Option.none()
}
const toBase64Url = (data: Uint8Array): string =>
  btoa(String.fromCharCode(...data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")

/** Read an RSA (PKCS#1) or generic (PKCS#8) private-key PEM into PKCS#8 DER. */
export const pemToPkcs8 = (pem: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  // A key stored with literal `\n` text (an env var or secret form) still parses.
  const match = PEM.exec(pem.replace(/(?:\\r)?\\n/g, "\n"))
  const label = match?.[1]
  const body = match?.[2]
  if (body === undefined || (label !== "PRIVATE KEY" && label !== "RSA PRIVATE KEY")) return Option.none()
  return Option.map(fromBase64(body), (der) => (label === "RSA PRIVATE KEY" ? pkcs1ToPkcs8(der) : der))
}

const jsonBytes = (value: unknown): Uint8Array<ArrayBuffer> => encoder.encode(JSON.stringify(value))

/** A GitHub App JWT: RS256, issued a minute back for clock skew, valid nine minutes. */
export const signAppJwt = Effect.fn("jstack.github.signAppJwt")(function* (input: {
  readonly appId: string
  readonly privateKey: string
  readonly nowMs: number
}) {
  const der = pemToPkcs8(input.privateKey)
  if (Option.isNone(der)) {
    return yield* new GitHubError({ status: 0, message: "the GitHub App private key is not a PEM RSA key" })
  }
  const iat = Math.floor(input.nowMs / 1000) - 60
  const signing = `${toBase64Url(jsonBytes({ alg: "RS256", typ: "JWT" }))}.${toBase64Url(jsonBytes({ iat, exp: iat + 600, iss: input.appId }))}`
  const signature = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey("pkcs8", der.value, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
      return new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signing)))
    },
    catch: () => new GitHubError({ status: 0, message: "the GitHub App private key could not sign" }),
  })
  return `${signing}.${toBase64Url(signature)}`
})

/** Tokens already minted in this isolate, so a burst of tool calls pays for one exchange. */
const memoryTokens = new Map<string, { readonly token: string; readonly expiresAt: number }>()

// ---------------------------------------------------------------------------
// The gateway
// ---------------------------------------------------------------------------

export class GitHubGateway extends Context.Service<
  GitHubGateway,
  {
    readonly pull: (repo: string, pr: number) => Effect.Effect<PullInfo, GitHubError | InvalidInputError>
    readonly headSha: (repo: string, pr: number) => Effect.Effect<string, GitHubError | InvalidInputError>
    /** Paginated `pulls/:pr/files`: both `filename` and `previous_filename`. */
    readonly listPullFiles: (repo: string, pr: number) => Effect.Effect<ChangedFiles, GitHubError | InvalidInputError>
    readonly compareCommits: (
      repo: string,
      base: string,
      head: string,
    ) => Effect.Effect<ChangedFiles, GitHubError | InvalidInputError>
    /** True when `older` is `head` or one of its ancestors. */
    readonly isAncestor: (
      repo: string,
      older: string,
      head: string,
    ) => Effect.Effect<boolean, GitHubError | InvalidInputError>
    readonly listCheckRuns: (
      repo: string,
      sha: string,
    ) => Effect.Effect<{ readonly runs: ReadonlyArray<CheckRunInfo>; readonly truncated: boolean }, GitHubError | InvalidInputError>
    /** The latest state per reviewer. A dismissed review is gone. */
    readonly listReviews: (repo: string, pr: number) => Effect.Effect<ReadonlyArray<ReviewInfo>, GitHubError | InvalidInputError>
    readonly listUnresolvedReviewThreads: (
      repo: string,
      pr: number,
    ) => Effect.Effect<ReadonlyArray<ThreadInfo>, GitHubError | InvalidInputError>
    readonly updateBranch: (repo: string, pr: number, headSha: string) => Effect.Effect<void, GitHubError | InvalidInputError>
    /** One file at one ref, as bytes. A commit-pinned `pr-assets` link arrives here. */
    readonly fetchPrAsset: (
      repo: string,
      ref: string,
      path: string,
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, GitHubError | InvalidInputError>
    /** Post the `jstack/policy` Check Run bound to `headSha`. */
    readonly postPolicyCheck: (
      repo: string,
      headSha: string,
      check: PolicyCheck,
    ) => Effect.Effect<void, GitHubError | InvalidInputError>
    /**
     * Squash-merge `proof.headSha`. A verified proof and a clearance (a human gate or a Tier 0/1
     * policy pass) are required; neither can be built outside this app. GitHub refuses the merge
     * itself when the head moved after the proof.
     */
    readonly squashMerge: (
      repo: string,
      pr: number,
      proof: VerifiedProof,
      clearance: GateClearance | PolicyClearance,
      title?: string,
    ) => Effect.Effect<{ readonly sha: string }, GitHubError | InvalidInputError>
  }
>()("jstack/GitHubGateway") {
  static live = (
    ctx: Pick<ExecutorCtx, "fetch" | "signal" | "github">,
    apiBase: string,
  ): Layer.Layer<GitHubGateway> => {
    const auth: GithubAuth = ctx.github
    const send = (method: string, path: string, token: string, body: string | undefined, accept: string) =>
      Effect.tryPromise({
        try: () =>
          ctx
            .fetch(`${apiBase}${path}`, {
              method,
              signal: ctx.signal,
              headers: {
                accept,
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                "user-agent": "jstack",
                "x-github-api-version": "2022-11-28",
              },
              ...(body === undefined ? {} : { body }),
            })
            .then(async (response) => ({ status: response.status, data: new Uint8Array(await response.arrayBuffer()) })),
        catch: () => new GitHubError({ status: 0, message: "github request failed" }),
      }).pipe(
        Effect.flatMap((reply) =>
          reply.status >= 200 && reply.status < 300
            ? Effect.succeed(reply.data)
            : Effect.fail(new GitHubError({ status: reply.status, message: `github answered ${reply.status}` })),
        ),
      )
    const decoder = new TextDecoder()

    const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis)

    /** An installation token for `repo`: memory, then the host cache, then a fresh exchange. */
    const tokenFor = Effect.fn("jstack.github.token")(function* (repo: string) {
      // No app id: the key is a plain bearer token (a PAT or a ready installation token).
      if (auth.appId === undefined) return auth.privateKey
      const appId = auth.appId
      const slot = `${appId}:${auth.installationId ?? repo}`
      const now = yield* nowMs
      const held = memoryTokens.get(slot)
      if (held !== undefined && held.expiresAt > now) return held.token
      const key = { kind: "jstack.installation-token", slot }
      const cached = auth.cache === undefined ? undefined : yield* Effect.promise(() => auth.cache?.read(key) ?? Promise.resolve(undefined))
      if (cached !== undefined) {
        memoryTokens.set(slot, { token: cached, expiresAt: now + TOKEN_TTL_MS })
        return cached
      }
      const jwt = yield* signAppJwt({ appId, privateKey: auth.privateKey, nowMs: now })
      const installation =
        auth.installationId ??
        String(
          (yield* send("GET", `${yield* repoPath(repo)}/installation`, jwt, undefined, "application/vnd.github+json").pipe(
            Effect.flatMap((data) => decodeBody(InstallationWire)(decoder.decode(data))),
          )).id,
        )
      if (!/^\d+$/.test(installation)) return yield* new GitHubError({ status: 0, message: "installation id must be numeric" })
      const minted = yield* send("POST", `/app/installations/${installation}/access_tokens`, jwt, "{}", "application/vnd.github+json").pipe(
        Effect.flatMap((data) => decodeBody(TokenWire)(decoder.decode(data))),
      )
      memoryTokens.set(slot, { token: minted.token, expiresAt: now + TOKEN_TTL_MS })
      if (auth.cache !== undefined) yield* Effect.promise(() => auth.cache?.write(key, minted.token, TOKEN_TTL_MS) ?? Promise.resolve())
      return minted.token
    })

    const call = (repo: string, method: string, path: string, body?: string, accept = "application/vnd.github+json") =>
      Effect.flatMap(tokenFor(repo), (token) => send(method, path, token, body, accept))
    const text = (repo: string, method: string, path: string, body?: string) =>
      Effect.map(call(repo, method, path, body), (data) => decoder.decode(data))

    /** Collect a paged list. `truncated` is set when the page limit ends the walk with a full page. */
    const paged = <A, I>(repo: string, base: string, codec: Schema.Codec<ReadonlyArray<A>, I>, take: (page: ReadonlyArray<A>) => number) =>
      Effect.gen(function* () {
        const items: A[] = []
        for (let page = 1; page <= MAX_PAGES; page++) {
          const batch = yield* text(repo, "GET", `${base}${base.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`).pipe(
            Effect.flatMap(decodeBody(codec)),
          )
          items.push(...batch)
          if (take(batch) < PER_PAGE) return { items, truncated: false }
        }
        return { items, truncated: true }
      })

    const changed = (files: ReadonlyArray<{ filename: string; previous_filename?: string | null | undefined }>): ReadonlyArray<ChangedFile> =>
      files.map((f) => ({ filename: f.filename, previousFilename: f.previous_filename ?? null }))

    const pull = Effect.fn("jstack.github.pull")(function* (repo: string, pr: number) {
      const wire = yield* text(repo, "GET", yield* pullPath(repo, pr)).pipe(Effect.flatMap(decodeBody(PullWire)))
      return {
        headSha: wire.head.sha,
        baseRef: wire.base.ref,
        defaultBranch: wire.base.repo.default_branch,
        body: wire.body ?? "",
        mergeableState: wire.mergeable_state ?? "unknown",
        state: wire.state,
        draft: wire.draft === true,
        merged: wire.merged === true,
      } satisfies PullInfo
    })

    return Layer.succeed(
      GitHubGateway,
      GitHubGateway.of({
        pull,
        headSha: (repo, pr) => Effect.map(pull(repo, pr), (info) => info.headSha),
        listPullFiles: Effect.fn("jstack.github.listPullFiles")(function* (repo: string, pr: number) {
          const { items, truncated } = yield* paged(repo, `${yield* pullPath(repo, pr)}/files`, FileWire, (page) => page.length)
          return { files: changed(items), truncated: truncated || items.length >= FILE_CAP }
        }),
        compareCommits: Effect.fn("jstack.github.compareCommits")(function* (repo: string, base: string, head: string) {
          const root = yield* repoPath(repo)
          yield* refOk(base)
          yield* refOk(head)
          const seen: ChangedFile[] = []
          let truncated = false
          for (let page = 1; page <= MAX_PAGES; page++) {
            const wire = yield* text(repo, "GET", `${root}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=${PER_PAGE}&page=${page}`).pipe(
              Effect.flatMap(decodeBody(CompareWire)),
            )
            const files = wire.files ?? []
            seen.push(...changed(files))
            if (files.length < PER_PAGE) break
            truncated = page === MAX_PAGES
          }
          return { files: seen, truncated: truncated || seen.length >= FILE_CAP }
        }),
        isAncestor: Effect.fn("jstack.github.isAncestor")(function* (repo: string, older: string, head: string) {
          if (older === head) return true
          const root = yield* repoPath(repo)
          yield* shaOk(older)
          yield* shaOk(head)
          const wire = yield* text(repo, "GET", `${root}/compare/${older}...${head}?per_page=1`).pipe(
            Effect.flatMap(decodeBody(CompareStatusWire)),
          )
          return wire.status === "ahead" || wire.status === "identical"
        }),
        listCheckRuns: Effect.fn("jstack.github.listCheckRuns")(function* (repo: string, sha: string) {
          const root = yield* repoPath(repo)
          yield* shaOk(sha)
          const runs: CheckRunInfo[] = []
          let total = 0
          for (let page = 1; page <= MAX_PAGES; page++) {
            const wire = yield* text(repo, "GET", `${root}/commits/${sha}/check-runs?per_page=${PER_PAGE}&page=${page}`).pipe(
              Effect.flatMap(decodeBody(CheckRunsWire)),
            )
            total = wire.total_count
            runs.push(...wire.check_runs.map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, appId: r.app?.id ?? null })))
            if (wire.check_runs.length < PER_PAGE || runs.length >= total) break
          }
          return { runs, truncated: runs.length < total }
        }),
        listReviews: Effect.fn("jstack.github.listReviews")(function* (repo: string, pr: number) {
          const { items } = yield* paged(repo, `${yield* pullPath(repo, pr)}/reviews`, ReviewsWire, (page) => page.length)
          const latest = new Map<string, ReviewInfo>()
          for (const review of items) {
            const state = review.state.toLowerCase()
            const login = (review.user?.login ?? "reviewer").toLowerCase()
            if (state === "dismissed") latest.delete(login)
            else if (state === "approved" || state === "changes_requested") {
              latest.set(login, { login, state, commitId: review.commit_id ?? null })
            }
          }
          return [...latest.values()]
        }),
        listUnresolvedReviewThreads: Effect.fn("jstack.github.listThreads")(function* (repo: string, pr: number) {
          yield* pullPath(repo, pr)
          const [owner = "", name = ""] = repo.split("/")
          const query =
            "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved path line comments(first:1){nodes{body}}}}}}}"
          const open: ThreadInfo[] = []
          let after: string | null = null
          for (let page = 1; page <= MAX_PAGES; page++) {
            const wire: typeof ThreadsWire.Type = yield* text(repo, "POST", "/graphql", JSON.stringify({ query, variables: { owner, name, number: pr, after } })).pipe(
              Effect.flatMap(decodeBody(ThreadsWire)),
            )
            const threads = wire.data.repository.pullRequest.reviewThreads
            for (const node of threads.nodes) {
              if (!node.isResolved) open.push({ id: node.id, path: node.path, line: node.line, body: node.comments.nodes[0]?.body ?? "" })
            }
            if (!threads.pageInfo.hasNextPage) break
            after = threads.pageInfo.endCursor
          }
          return open
        }),
        updateBranch: Effect.fn("jstack.github.updateBranch")(function* (repo: string, pr: number, headSha: string) {
          yield* shaOk(headSha)
          yield* call(repo, "PUT", `${yield* pullPath(repo, pr)}/update-branch`, JSON.stringify({ expected_head_sha: headSha }))
        }),
        fetchPrAsset: Effect.fn("jstack.github.fetchPrAsset")(function* (repo: string, ref: string, path: string) {
          const root = yield* repoPath(repo)
          const data = yield* call(repo, "GET", `${root}/contents/${yield* assetPath(path)}?ref=${encodeURIComponent(yield* refOk(ref))}`, undefined, "application/vnd.github.raw+json")
          return concat(data)
        }),
        postPolicyCheck: Effect.fn("jstack.github.postPolicyCheck")(function* (repo: string, headSha: string, check: PolicyCheck) {
          yield* shaOk(headSha)
          const output = { title: check.title, summary: check.summary }
          const body =
            check.state === "in_progress"
              ? { name: POLICY_CHECK, head_sha: headSha, status: "in_progress", output }
              : { name: POLICY_CHECK, head_sha: headSha, status: "completed", conclusion: check.state, output }
          yield* call(repo, "POST", `${yield* repoPath(repo)}/check-runs`, JSON.stringify(body))
        }),
        squashMerge: Effect.fn("jstack.github.squashMerge")(function* (
          repo: string,
          pr: number,
          proof: VerifiedProof,
          _clearance: GateClearance | PolicyClearance,
          title?: string,
        ) {
          const path = yield* pullPath(repo, pr)
          const body = { sha: proof.headSha, merge_method: "squash", ...(title === undefined ? {} : { commit_title: title }) }
          const merged = yield* text(repo, "PUT", `${path}/merge`, JSON.stringify(body)).pipe(Effect.flatMap(decodeBody(MergeWire)))
          return { sha: merged.sha }
        }),
      }),
    )
  }

  /** In-memory gateway for tests. Mutate the state between calls to play out a PR's life. */
  static fake = (state: FakeGithub): Layer.Layer<GitHubGateway> => {
    const gate = <A>(value: () => A, repo: string, pr?: number): Effect.Effect<A, InvalidInputError> =>
      (pr === undefined ? repoPath(repo) : pullPath(repo, pr)).pipe(Effect.map(value))
    return Layer.succeed(
      GitHubGateway,
      GitHubGateway.of({
        pull: (repo, pr) => gate(() => ({ ...state.pull, headSha: state.headSha }), repo, pr),
        headSha: (repo, pr) => gate(() => state.headSha, repo, pr),
        listPullFiles: (repo, pr) => gate(() => ({ files: state.pullFiles, truncated: state.pullFilesTruncated === true }), repo, pr),
        compareCommits: (repo) => gate(() => ({ files: state.compareFiles ?? state.pullFiles, truncated: false }), repo),
        isAncestor: (repo, older, head) => gate(() => older === head || (state.ancestors ?? []).includes(older), repo),
        listCheckRuns: (repo) => gate(() => ({ runs: state.checkRuns, truncated: false }), repo),
        listReviews: (repo, pr) => gate(() => state.reviews, repo, pr),
        listUnresolvedReviewThreads: (repo, pr) => gate(() => state.threads, repo, pr),
        updateBranch: (repo, pr, headSha) =>
          gate(() => void state.updates.push({ repo, pr, headSha }), repo, pr),
        fetchPrAsset: (repo, ref, path) =>
          gate(() => state.assets[`${ref}:${path}`], repo).pipe(
            Effect.flatMap((data) =>
              data === undefined ? Effect.fail(new GitHubError({ status: 404, message: "github answered 404" })) : Effect.succeed(concat(data)),
            ),
          ),
        postPolicyCheck: (repo, headSha, check) => gate(() => void state.checks.push({ repo, headSha, state: check.state }), repo),
        squashMerge: (repo, pr, proof) =>
          state.mergeFailure === undefined
            ? gate(() => {
                state.merges.push({ repo, pr, sha: proof.headSha })
                return { sha: proof.headSha }
              }, repo, pr)
            : Effect.fail(state.mergeFailure),
      }),
    )
  }
}

/** The mutable world behind `GitHubGateway.fake`. */
export interface FakeGithub {
  headSha: string
  pull: Omit<PullInfo, "headSha">
  pullFiles: ReadonlyArray<ChangedFile>
  pullFilesTruncated?: boolean
  compareFiles?: ReadonlyArray<ChangedFile>
  checkRuns: ReadonlyArray<CheckRunInfo>
  reviews: ReadonlyArray<ReviewInfo>
  threads: ReadonlyArray<ThreadInfo>
  assets: Record<string, Uint8Array>
  merges: Array<{ repo: string; pr: number; sha: string }>
  checks: Array<{ repo: string; headSha: string; state: PolicyCheckState }>
  updates: Array<{ repo: string; pr: number; headSha: string }>
  mergeFailure?: GitHubError
  /** Commits that count as ancestors of the head. */
  ancestors?: ReadonlyArray<string>
}

export const makeFakeGithub = (headSha: string, overrides: Partial<FakeGithub> = {}): FakeGithub => ({
  headSha,
  pull: { baseRef: "main", defaultBranch: "main", body: "", mergeableState: "clean", state: "open", draft: false, merged: false },
  pullFiles: [{ filename: "src/app.ts", previousFilename: null }],
  checkRuns: [],
  reviews: [],
  threads: [],
  assets: {},
  merges: [],
  checks: [],
  updates: [],
  ...overrides,
})

// ---------------------------------------------------------------------------
// Webhook signature
// ---------------------------------------------------------------------------

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Verify `X-Hub-Signature-256` with Web Crypto. `subtle.verify` compares in constant time. */
export const verifyGithubSignature = Effect.fn("jstack.verifyGithubSignature")(function* (
  body: string,
  header: string | undefined,
  secret: string,
) {
  const match = header === undefined ? null : SIGNATURE.exec(header)
  if (match === null || match[1] === undefined) {
    return yield* new InvalidInputError({ message: "missing or malformed webhook signature" })
  }
  const signature = hexToBytes(match[1])
  const valid = yield* Effect.tryPromise({
    try: async () => {
      const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
      return crypto.subtle.verify("HMAC", key, signature, encoder.encode(body))
    },
    catch: () => new InvalidInputError({ message: "webhook signature check failed" }),
  })
  if (!valid) return yield* new InvalidInputError({ message: "webhook signature does not match" })
})
