// Which tracked files get a row in the cache-zip frontmatter sidecar: MDX entries and
// plain Markdown (R3-1386).
//
// Two copies of one rule: the sandbox's `src/bundler/frontmatterSource.ts` decides the same
// set for the live scan and for keeping a seeded row (R3-1368). The two must agree, or a
// cached boot shows different metadata from a live one.
//
// Case-sensitive on purpose, as there: transpile coverage (`isTransformable`,
// case-insensitive) is a different question from which files the store indexes.
const FRONTMATTER_SOURCE_EXTENSIONS = ['.mdx', '.md'] as const;

/** True when the sidecar carries this path's frontmatter. */
export const isFrontmatterSource = (path: string): boolean =>
  FRONTMATTER_SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext));
