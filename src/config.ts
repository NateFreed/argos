// Settings come from the environment (the systemd unit reads ~/.config/argos/hub.env).
// Nothing personal is hard-wired: the box name and the public origin are settings.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateVapidKeys, type VapidKeys } from "./push/vapid";

export type Config = {
  host: "127.0.0.1";
  port: number;
  /** The name of the box, shown as the app name (HUB_BOX_NAME, default "Argos"). */
  boxName: string;
  /** Where the app is reached, e.g. https://argos.example.ts.net. Used as the VAPID contact. */
  origin: string | null;
  vapidSubject: string;
  configDir: string;
  dataDir: string;
};

type Env = Record<string, string | undefined>;

/** The hub's data folder: $XDG_DATA_HOME/argos (~/.local/share/argos). */
export function dataRoot(env: Env = process.env): string {
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "argos");
}

/** The folders the owner and the agents share. Each has its own HUB_* override; by default they all
    live in the data folder, so nothing is scattered in $HOME (except Builder's projects, ~/Projects). */
export function userFolders(env: Env = process.env) {
  const data = dataRoot(env);
  return {
    /** One working folder per sector lead (HUB_SECTORS_DIR). */
    sectors: env.HUB_SECTORS_DIR || join(data, "sectors"),
    /** The shared notebook (HUB_NOTEBOOK_DIR). */
    notebook: env.HUB_NOTEBOOK_DIR || join(data, "notebook"),
    /** Where the Study lead writes (HUB_STUDY_OUT_DIR). */
    studyOut: env.HUB_STUDY_OUT_DIR || join(data, "study-out"),
    /** Drop's files (HUB_DROP_DIR). */
    drop: env.HUB_DROP_DIR || join(data, "Drop"),
    /** Where Builder's "New project" folders go (HUB_PROJECTS_DIR). */
    projects: env.HUB_PROJECTS_DIR || join(env.HOME || homedir(), "Projects"),
  };
}

export function loadConfig(env: Env = process.env): Config {
  const home = env.HOME || homedir();
  const configDir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "argos");
  const dataDir = dataRoot(env);
  const port = Number(env.HUB_PORT || 11500);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("HUB_PORT must be a port number");
  const origin = env.HUB_ORIGIN?.replace(/\/+$/, "") || null;
  if (origin && !/^https:\/\/[a-z0-9.-]+$/i.test(origin)) throw new Error("HUB_ORIGIN must look like https://host");
  const vapidSubject = env.HUB_VAPID_SUBJECT || origin;
  if (!vapidSubject) throw new Error("Set HUB_ORIGIN (or HUB_VAPID_SUBJECT) in hub.env: push services need a contact URL");
  return {
    host: "127.0.0.1", // never 0.0.0.0: the tailnet reaches the hub only through `tailscale serve`
    port,
    boxName: (env.HUB_BOX_NAME || "Argos").slice(0, 30),
    origin,
    vapidSubject,
    configDir,
    dataDir,
  };
}

/** Reads the VAPID keys, creating them on first run. The file is 0600 in a 0700 folder,
    outside the repo. Changing the keys would cut off every subscribed device, so an existing
    file is never overwritten. */
export async function loadOrCreateVapidKeys(configDir: string, log: (m: string) => void = console.log): Promise<VapidKeys> {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, "vapid.json");
  if (!existsSync(file)) {
    const keys = await generateVapidKeys();
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...keys, createdAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
    log(`Created VAPID keys in ${file} (mode 0600).`);
  }
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) {
    chmodSync(file, 0o600);
    log(`Tightened ${file} from ${mode.toString(8)} to 600.`);
  }
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed.publicKey !== "string" || typeof parsed.privateKey !== "string") throw new Error(`${file} is missing publicKey or privateKey`);
  return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
}
