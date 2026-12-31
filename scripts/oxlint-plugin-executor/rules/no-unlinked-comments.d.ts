export const message: string
export type Comment = {
  type: "Line" | "Block" | "Shebang"
  value: string
  range: [number, number]
}
export function unlinkedComments<T extends Comment>(source: string, comments: T[], lang?: string): T[]
