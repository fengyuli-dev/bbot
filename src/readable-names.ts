// Reject internal IDs (O-n, T-n, A-n, C-n, B-n, P-n, thr_…, auto_…) in user-facing
// names, titles, --for-user/--outcome-for-user text, and plugin-set thread titles.
// Pure module (no server or SDK imports) so server, board, team and tests can share it.

const HYPHEN = "[-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]";

const LETTER_ID_RE = new RegExp(`(?<![a-z0-9])([OTACBP])${HYPHEN}(\\d+)(?![a-z0-9])`, "gi");
const BB_ID_RE = /(?<![A-Za-z0-9_])((?:[Tt][Hh][Rr]|[Aa][Uu][Tt][Oo])_(?=[a-z0-9-]*\d)[a-z0-9][a-z0-9-]{6,}[a-z0-9])(?![A-Za-z0-9_-])/g;
const BB_ID_CANDIDATE_RE = /(?<![A-Za-z0-9_])((?:[Tt][Hh][Rr]|[Aa][Uu][Tt][Oo])_[a-z0-9][a-z0-9-]{6,}[a-z0-9])(?![A-Za-z0-9_-])/g;

export type InternalIdKind = "O" | "T" | "A" | "C" | "B" | "P" | "thr" | "auto";

export interface InternalIdMatch {
  raw: string;
  kind: InternalIdKind;
  num: number | null;
}

export interface ReadableLookup {
  /** Readable slug/title for goal O-<id>, e.g. "search-v2.1". */
  goalSlug?: (id: number) => string | null;
  /** Readable name or title for legacy task T-<id>. */
  taskLabel?: (id: number) => string | null;
  /** Return true when a candidate thr_.../auto_... token exists in BB/board state. */
  hasId?: (id: string) => boolean;
}

function normalizeForScan(text: string): string {
  return text.normalize("NFKC").replace(/[\u00AD\u180E\u200B-\u200D\u2060\uFEFF]/g, "");
}

/** Find all internal IDs (O-n, T-n, A-n, C-n, B-n, P-n, thr_…, auto_…) in text. */
export function findInternalIds(text: string, lookup?: ReadableLookup): InternalIdMatch[] {
  const folded = normalizeForScan(text);
  const indexed: Array<{ index: number; hit: InternalIdMatch }> = [];
  for (const m of folded.matchAll(LETTER_ID_RE)) {
    if (m[1] && m[2]) {
      indexed.push({
        index: m.index ?? 0,
        hit: { raw: m[0], kind: m[1].toUpperCase() as "O" | "T" | "A" | "C" | "B" | "P", num: Number(m[2]) },
      });
    }
  }
  const bbPositions = new Set<number>();
  for (const m of folded.matchAll(BB_ID_RE)) {
    if (m[1]) {
      const idx = m.index ?? 0;
      bbPositions.add(idx);
      const lower = m[1].toLowerCase();
      indexed.push({
        index: idx,
        hit: { raw: m[1], kind: lower.startsWith("thr_") ? "thr" : "auto", num: null },
      });
    }
  }
  if (lookup?.hasId) {
    for (const m of folded.matchAll(BB_ID_CANDIDATE_RE)) {
      const idx = m.index ?? 0;
      if (!m[1] || bbPositions.has(idx)) continue;
      const lower = m[1].toLowerCase();
      if (lookup.hasId(lower)) {
        indexed.push({
          index: idx,
          hit: { raw: m[1], kind: lower.startsWith("thr_") ? "thr" : "auto", num: null },
        });
      }
    }
  }
  indexed.sort((a, b) => a.index - b.index);
  return indexed.map((entry) => entry.hit);
}

function alternativeFor(hit: InternalIdMatch, lookup: ReadableLookup, slugStyle: boolean): string {
  if (hit.kind === "O" && hit.num !== null) {
    const slug = lookup.goalSlug?.(hit.num)?.trim();
    if (slug && findInternalIds(slug).length === 0) return `the goal slug "${slug}"`;
    const example = /* @site example */ "search-v2.1";
    return slugStyle ? `the goal slug (e.g. "${example}")` : `the goal slug (e.g. "${example}") or plain words`;
  }
  if (hit.kind === "T" && hit.num !== null) {
    const label = lookup.taskLabel?.(hit.num)?.trim();
    if (label && findInternalIds(label).length === 0) return `the task's readable name "${label}"`;
    return slugStyle ? `a readable task slug (e.g. "watch-openrouter")` : `a readable task name or plain words`;
  }
  if (hit.kind === "A") return slugStyle ? `a short readable slug naming the action` : `plain words naming the approval action`;
  if (hit.kind === "C") return slugStyle ? `a short readable slug naming the issue` : `plain words describing the issue`;
  if (hit.kind === "B") return slugStyle ? `a short readable slug naming the rule` : `plain words naming the rule`;
  if (hit.kind === "P") return slugStyle ? `a short readable slug naming the question` : `plain words describing the question`;
  if (hit.kind === "thr") return slugStyle ? `a readable task or goal slug` : `the conversation or task's readable name`;
  return slugStyle ? `a readable automation or goal slug` : `the automation's readable name or goal slug`;
}

/** Return a clear error naming the readable alternative when text contains an internal ID, or null if clean. */
export function internalIdError(
  text: string,
  field: string,
  lookup: ReadableLookup = {},
  opts: { slugStyle?: boolean } = {},
): string | null {
  const hits = findInternalIds(text, lookup);
  if (!hits.length) return null;
  const unique: InternalIdMatch[] = [];
  const seen = new Set<string>();
  for (const h of hits) {
    const key = h.raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(h);
  }
  const slugStyle = !!opts.slugStyle;
  if (unique.length === 1) {
    const hit = unique[0] as InternalIdMatch;
    return `${field} cannot contain internal ID "${hit.raw}". Use ${alternativeFor(hit, lookup, slugStyle)} instead.`;
  }
  const listed = unique.map((h) => `"${h.raw}"`).join(", ");
  const suggestions = [...new Set(unique.map((h) => alternativeFor(h, lookup, slugStyle)))].join(" or ");
  return `${field} cannot contain internal IDs (${listed}). Use ${suggestions} instead.`;
}

/** Throw an Error with a readable alternative if text contains an internal ID. */
export function assertReadableText(
  text: string,
  field: string,
  lookup: ReadableLookup = {},
  opts: { slugStyle?: boolean } = {},
): void {
  const msg = internalIdError(text, field, lookup, opts);
  if (msg) throw new Error(msg);
}

/** Fuse any synthesized letter-number internal ID (e.g. "o-n") in an auto-derived slug so it stays readable. */
export function sanitizeDerivedSlug(slug: string): string {
  return slug.replace(/(?<![a-z0-9])([otacbp])-(\d+)(?![a-z0-9])/gi, "$1$2");
}
