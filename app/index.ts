import { createJstackApp } from "./factory"

// `models.invalid` never resolves: until a real gateway replaces it, `ModelClient.http` fails fast.
export default createJstackApp({
  githubApi: "https://api.github.com",
  modelBase: "https://models.invalid/v1",
})
