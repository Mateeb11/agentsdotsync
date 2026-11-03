// Claude names each project folder after its path with every non-alphanumeric character replaced by "-":
//   /Users/alex/Documents/AI & ML/foo  →  -Users-alex-Documents-AI---ML-foo
// That is lossy (spaces, "&", "." and "/" all become "-"), so the real path comes from the `cwd` recorded in
// the transcripts; decoding the folder name is only a fallback guess.

export function encodeProjectPath(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, '-')
}

export function guessProjectPath(dir: string): string {
  return dir.replace(/-/g, '/')
}

/** True when `cwd` could have produced this folder name. */
export function matchesDir(cwd: string, dir: string): boolean {
  return encodeProjectPath(cwd) === dir
}
