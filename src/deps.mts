export const DEPS: Record<string, string[]> = {
  "design-principles": [],
  "project-goals": ["design-principles"],
  "empirical-research": ["project-goals"],
  "code-review": ["project-goals", "empirical-research"],
  "perf-analysis": ["project-goals", "empirical-research"],
  "create-skill": ["project-goals", "design-principles"],
  "omarchy-dev": [],
}
