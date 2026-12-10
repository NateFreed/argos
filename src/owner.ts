// The owner profile: who this hub works for. Prompts and screens use it instead of a hard-wired
// name. It comes from the environment (hub.env) first; the first-run setup screen saves it in
// the settings table, which wins once it exists (see setOwnerStore).

export type Owner = {
  /** What the agents call the owner, e.g. "Sam". */
  name: string;
  /** A few plain sentences about the owner that help triage and the agents (optional). */
  about: string;
};

type Store = { get(): Partial<Owner> | null };
let store: Store | null = null;

/** Called once by the settings module so a saved profile overrides the environment. */
export function setOwnerStore(s: Store | null): void { store = s; }

export function owner(env: Record<string, string | undefined> = process.env): Owner {
  const saved = store?.get() ?? null;
  const name = (saved?.name || env.HUB_OWNER_NAME || "").trim().slice(0, 40) || "the owner";
  const about = (saved?.about ?? env.HUB_OWNER_ABOUT ?? "").trim().slice(0, 2000);
  return { name, about };
}

/** True once a name has been given (by the setup screen or HUB_OWNER_NAME). */
export function ownerConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!((store?.get()?.name ?? "").trim() || (env.HUB_OWNER_NAME ?? "").trim());
}

/** The owner's name, for prompts: "Sam" (or "the owner" before setup). */
export const ownerName = (): string => owner().name;
