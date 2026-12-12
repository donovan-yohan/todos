/** Project lookup without the database, so quick-add, the AI mapping, and the UI share it. projects.ts keeps the list fresh. */

export type ProjectRef = { id: string; name: string };

/** Hyphens, spaces, and case do not count, so @oncall finds on-call. */
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** By slug, then name (any case), then either one ignoring hyphens and spaces. */
export function matchProject<P extends ProjectRef>(list: P[], ref: string): P | null {
  const want = ref.trim().toLowerCase();
  if (!bare(want)) return null;
  return list.find((p) => p.id === want) ?? list.find((p) => p.name.toLowerCase() === want)
    ?? list.find((p) => bare(p.id) === bare(want) || bare(p.name) === bare(want)) ?? null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The project whose slug or name appears in the text as a whole word or phrase; hyphens and spaces match each other. Longest match wins; general never matches. */
export function projectInText<P extends ProjectRef>(list: P[], text: string): P | null {
  let best: { p: P; len: number } | null = null;
  for (const p of list) {
    if (p.id === "general") continue;
    for (const ref of [p.id, p.name]) {
      const parts = ref.toLowerCase().split(/[\s-]+/).filter(Boolean);
      if (!parts.length) continue;
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${parts.map(escapeRe).join("[\\s-]+")}(?![\\p{L}\\p{N}])`, "iu");
      const m = re.exec(text);
      if (m && (!best || m[0].length > best.len)) best = { p, len: m[0].length };
    }
  }
  return best?.p ?? null;
}

let known: ProjectRef[] = [{ id: "general", name: "General" }, { id: "on-call", name: "On-call" }];
export const knownProjects = () => known;
export const setKnownProjects = (list: ProjectRef[]) => { known = list; };
