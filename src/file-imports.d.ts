/** Bun `with { type: "file" }` imports resolve to an embedded file path. */
declare module "*.png" {
  const path: string;
  export default path;
}
