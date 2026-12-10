// File names and types for Drop. A name is untrusted text from a phone: it never becomes a path.

const MAX_NAME = 120;
// Characters that are control codes, path separators or awkward on other systems.
const BAD = /[\u0000-\u001f\u007f<>:"|?*\\/‪-‮⁦-⁩]/g;

/** A safe single path segment: no directories, no dot files, no control or bidi characters,
    at most 120 characters with the extension kept. */
export function sanitizeName(raw: string | null | undefined): string {
  let s = String(raw ?? "");
  try { s = s.normalize("NFC"); } catch { /* keep as is */ }
  s = s.split(/[\\/]/).pop() ?? "";            // no directories, whichever slash the sender used
  s = s.replace(BAD, "_").replace(/\s+/g, " ").trim();
  s = s.replace(/^[.\s]+/, "");                // no dot files
  s = s.replace(/[. ]+$/, "");                 // no trailing dots or spaces
  if (!s) return "file";
  if ([...s].length > MAX_NAME) {
    const dot = s.lastIndexOf(".");
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : "";
    const stem = s.slice(0, ext ? dot : s.length);
    s = [...stem].slice(0, MAX_NAME - [...ext].length).join("").replace(/[. ]+$/, "") + ext;
  }
  return s || "file";
}

/** "name.ext" -> "name (2).ext" */
export function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif", svg: "image/svg+xml",
  pdf: "application/pdf", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", aac: "audio/aac", flac: "audio/flac",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", html: "text/html", ics: "text/calendar",
  stl: "model/stl", step: "model/step", stp: "model/step", "3mf": "model/3mf", obj: "model/obj",
  zip: "application/zip", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** What the file is: from its extension when known, else the sender's type if it looks like one. */
export function fileType(name: string, claimed?: string | null): string {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (TYPES[ext]) return TYPES[ext]!;
  const c = (claimed || "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(c) && c.length <= 100 ? c : "application/octet-stream";
}

// Types a browser can show without running anything. SVG and HTML are not on the list.
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif", "application/pdf",
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg", "audio/aac", "audio/flac", "video/mp4", "video/quicktime", "video/webm"]);
export const isInline = (type: string) => INLINE.has(type);
