// Shipping a change to this app itself. Agents never do this: they propose it, the owner taps
// Approve, and the hub does it here: merge the branch into main, run the tests, and only if they
// pass restart the hub. A failed merge or failed tests put main back exactly as it was.
//
// Settings (all optional):
//   HUB_REPO_DIR      the hub's own git checkout. Default: the repo this server runs from.
//   HUB_WORKTREE_DIR  where agents make their worktrees. Default: <repo>-wt next to it.
//   HUB_RESTART_CMD   a shell command that restarts the hub. Default: under systemd (INVOCATION_ID
//                     is set) `systemctl --user restart argos`; otherwise the hub exits and its
//                     supervisor (Docker's restart policy, a process manager) starts it again.

import { resolve } from "node:path";

export type Exec = (cmd: string[], cwd: string, timeoutMs?: number) => Promise<{ code: number; out: string }>;

export const execCmd: Exec = async (cmd, cwd, timeoutMs = 10 * 60_000) => {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, CI: "1" } });
  const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, timeoutMs);
  const [o, e] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out: o + e };
};

export type MergeResult = { ok: boolean; stage: "check" | "merge" | "tests" | "done"; detail: string; commit?: string };

export type MergeDeps = {
  repo: string;
  exec: Exec;
  /** The test command, run in the repo after the merge. */
  testCmd: string[];
  mainBranch?: string;
  log?: (m: string) => void;
};

const KNOWN_FLAKY = "priority mail notifies";
const tail = (s: string, n = 1500) => (s.length > n ? "…" + s.slice(-n) : s).trim();

let busy = false;

export async function mergeBranch(d: MergeDeps, branch: string): Promise<MergeResult> {
  const main = d.mainBranch ?? "main";
  const g = (...a: string[]) => d.exec(["git", ...a], d.repo, 120_000);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/.test(branch) || branch.includes("..") || branch === main)
    return { ok: false, stage: "check", detail: `"${branch}" isn't a branch I can merge.` };
  if (busy) return { ok: false, stage: "check", detail: "Another merge is already running." };
  busy = true;
  try {
    if ((await g("rev-parse", "--verify", `refs/heads/${branch}`)).code !== 0) return { ok: false, stage: "check", detail: `There's no branch named ${branch}.` };
    const cur = (await g("rev-parse", "--abbrev-ref", "HEAD")).out.trim();
    if (cur !== main) return { ok: false, stage: "check", detail: `The hub's folder is on ${cur}, not ${main}. Nothing was merged.` };
    if ((await g("status", "--porcelain", "-uno")).out.trim()) return { ok: false, stage: "check", detail: `${main} has uncommitted changes. Nothing was merged.` };
    if ((await g("merge-base", "--is-ancestor", branch, "HEAD")).code === 0) return { ok: false, stage: "check", detail: `${branch} is already merged into ${main}.` };
    const prev = (await g("rev-parse", "HEAD")).out.trim();

    const m = await g("merge", "--no-ff", "-m", `Merge ${branch}`, branch);
    if (m.code !== 0) {
      await g("merge", "--abort");
      return { ok: false, stage: "merge", detail: `The merge has conflicts, so nothing changed. ${tail(m.out, 600)}` };
    }
    const merged = (await g("rev-parse", "HEAD")).out.trim();

    let t = await d.exec(d.testCmd, d.repo);
    if (t.code !== 0) {
      const fails = t.out.split("\n").filter(l => l.startsWith("(fail)"));
      if (fails.length && fails.every(l => l.includes(KNOWN_FLAKY))) t = await d.exec(d.testCmd, d.repo); // the known load-sensitive one
    }
    if (t.code !== 0) {
      // Put main back, but only if nothing else moved it since the merge.
      if ((await g("rev-parse", "HEAD")).out.trim() === merged) await g("reset", "--hard", prev);
      return { ok: false, stage: "tests", detail: `The tests failed after the merge, so ${main} was put back. ${tail(t.out)}` };
    }
    const summary = /(\d+) pass/.exec(t.out)?.[0] ?? "tests passed";
    return { ok: true, stage: "done", detail: `Merged ${branch}; ${summary}.${await pushMain(g, main, d.log)}`, commit: merged.slice(0, 7) };
  } catch (e) {
    return { ok: false, stage: "check", detail: String((e as Error)?.message ?? e) };
  } finally {
    busy = false;
  }
}

/** The off-box copy: with an `origin` remote (e.g. a private GitHub repo), push main after a merge
    that passed. A failed push never undoes the merge; it is only reported, and the next merge pushes
    everything that is still missing. Returns a sentence to add to the merge's detail ("" without origin). */
async function pushMain(g: (...a: string[]) => ReturnType<Exec>, main: string, log?: (m: string) => void): Promise<string> {
  if ((await g("remote", "get-url", "origin")).code !== 0) return "";
  const r = await g("push", "origin", main);
  if (r.code === 0) return " Pushed to GitHub.";
  log?.(`builder merge: push failed: ${tail(r.out, 400)}`);
  return " It wasn't pushed to GitHub (it will go with the next merge).";
}

/** The hub's own checkout and the folder for its worktrees (see the settings above). */
export function hubRepo(env: Record<string, string | undefined> = process.env): { dir: string; worktrees: string } {
  const dir = resolve(env.HUB_REPO_DIR?.trim() || resolve(import.meta.dir, "..", ".."));
  return { dir, worktrees: resolve(env.HUB_WORKTREE_DIR?.trim() || `${dir}-wt`) };
}

/** How the hub restarts after a merge: a shell command, or null to exit and let the supervisor restart it. */
export function restartCommand(env: Record<string, string | undefined> = process.env): string | null {
  if (env.HUB_RESTART_CMD?.trim()) return env.HUB_RESTART_CMD.trim();
  if (env.INVOCATION_ID) return "systemctl --user restart argos";
  return null;
}

/** Restarts the hub a moment later, so the reply to the owner's tap gets out first. */
export function restartHubSoon(
  spawn: (cmd: string[]) => void = cmd => { Bun.spawn(cmd, { stdio: ["ignore", "ignore", "ignore"] }).unref(); },
  env: Record<string, string | undefined> = process.env,
  exit: () => void = () => process.exit(0),
) {
  const cmd = restartCommand(env);
  if (cmd) spawn(["sh", "-c", `sleep 2; ${cmd}`]);
  else setTimeout(exit, 2000);
}
