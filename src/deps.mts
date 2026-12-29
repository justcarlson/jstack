export const DEPS: Record<string, string[]> = {
  principles: [],
  "project-goals": ["principles"],
  investigate: ["principles", "project-goals"],
  ship: ["project-goals", "investigate", "orchestrate"],
  orchestrate: ["ship", "principles", "project-goals", "investigate", "evolve"],
  evolve: ["principles", "project-goals"],
  "omarchy-dev": [],
}
