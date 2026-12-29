import type { Cartridges, Receipt } from "./ports.mts"
export const captain = {
  submit: ({ schema, capability, action, ok, exit_code }: Receipt) => ({
    output: { schema, capability, action, ok, exit_code },
  }),
  wait: (pr, env) => ({
    pr,
    tool:
      env.T3CODE_THREAD_ID && !/^thread:(delegated-task|subagent):/.test(env.T3CODE_THREAD_ID)
        ? "watch_pull_request"
        : "pr-wait",
  }),
} satisfies Cartridges
