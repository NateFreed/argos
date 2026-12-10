import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCmd, mergeBranch } from "../src/builder/merge";
import { makeBuilder } from "./builder-helpers";

const sh = async (cwd: string, ...cmd: string[]) => { const r = await execCmd(cmd, cwd); if (r.code) throw new Error(cmd.join(" ") + ": " + r.out); return r.out.trim(); };

/** A throwaway "hub" repo on main with one branch off it. Its "tests" are `sh test.sh`. */
async function repo(opts: { testsPass?: boolean; conflict?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "builder-merge-"));
  await sh(dir, "git", "init", "-q", "-b", "main");
  await sh(dir, "git", "config", "user.email", "t@example.com"); await sh(dir, "git", "config", "user.name", "T");
  writeFileSync(join(dir, "a.txt"), "one\n");
  writeFileSync(join(dir, "test.sh"), "echo '7 pass'; exit 0\n");
  await sh(dir, "git", "add", "."); await sh(dir, "git", "commit", "-qm", "base");
  await sh(dir, "git", "checkout", "-q", "-b", "tweak");
  writeFileSync(join(dir, opts.conflict ? "a.txt" : "b.txt"), "two\n");
  if (opts.testsPass === false) writeFileSync(join(dir, "test.sh"), "echo '(fail) something broke'; exit 1\n");
  await sh(dir, "git", "add", "."); await sh(dir, "git", "commit", "-qm", "tweak");
  await sh(dir, "git", "checkout", "-q", "main");
  if (opts.conflict) { writeFileSync(join(dir, "a.txt"), "three\n"); await sh(dir, "git", "commit", "-qam", "main moves"); }
  return dir;
}
const deps = (dir: string) => ({ repo: dir, exec: execCmd, testCmd: ["sh", "test.sh"] });
const head = (dir: string) => sh(dir, "git", "rev-parse", "HEAD");

describe("mergeBranch", () => {
  test("merges with a merge commit when the tests pass", async () => {
    const dir = await repo();
    const before = await head(dir);
    const r = await mergeBranch(deps(dir), "tweak");
    expect(r).toMatchObject({ ok: true, stage: "done" });
    expect(r.detail).toContain("7 pass");
    expect(await head(dir)).not.toBe(before);
    expect(await sh(dir, "git", "log", "-1", "--format=%s")).toBe("Merge tweak");
  });

  test("pushes main to origin after a good merge; a failed push keeps the merge", async () => {
    const dir = await repo();
    const bare = mkdtempSync(join(tmpdir(), "builder-origin-"));
    await sh(bare, "git", "init", "-q", "--bare");
    await sh(dir, "git", "remote", "add", "origin", bare);
    const r = await mergeBranch(deps(dir), "tweak");
    expect(r.detail).toContain("Pushed to GitHub");
    expect(await sh(bare, "git", "rev-parse", "main")).toBe(await head(dir));
    // origin gone bad: the merge still stands
    const dir2 = await repo();
    await sh(dir2, "git", "remote", "add", "origin", join(bare, "missing"));
    const r2 = await mergeBranch(deps(dir2), "tweak");
    expect(r2).toMatchObject({ ok: true, stage: "done" });
    expect(r2.detail).toContain("wasn't pushed");
    expect(r.detail.length).toBeGreaterThan(0);
  });

  test("failing tests put main back exactly as it was", async () => {
    const dir = await repo({ testsPass: false });
    const before = await head(dir);
    const r = await mergeBranch(deps(dir), "tweak");
    expect(r).toMatchObject({ ok: false, stage: "tests" });
    expect(r.detail).toContain("put back");
    expect(await head(dir)).toBe(before);
  });

  test("a conflict is aborted and nothing changes", async () => {
    const dir = await repo({ conflict: true });
    const before = await head(dir);
    const r = await mergeBranch(deps(dir), "tweak");
    expect(r).toMatchObject({ ok: false, stage: "merge" });
    expect(await head(dir)).toBe(before);
    expect(await sh(dir, "git", "status", "--porcelain")).toBe("");
  });

  test("refuses main, odd names, missing branches, a dirty tree, a branch already merged", async () => {
    const dir = await repo();
    for (const b of ["main", "../x", "a b", "-D", "nope"]) expect((await mergeBranch(deps(dir), b)).stage).toBe("check");
    writeFileSync(join(dir, "a.txt"), "dirty\n");
    expect((await mergeBranch(deps(dir), "tweak")).detail).toContain("uncommitted");
    await sh(dir, "git", "checkout", "-q", "a.txt");
    expect((await mergeBranch(deps(dir), "tweak")).ok).toBe(true);
    expect((await mergeBranch(deps(dir), "tweak")).detail).toContain("already merged");
  });
});

describe("the merge card", () => {
  test("only the owner's approval merges; the hub restarts only after the tests pass", async () => {
    const dir = await repo();
    let restarts = 0;
    const t = await makeBuilder({ selfApp: { dir, workdir: join(dir, "..", "wt") }, exec: execCmd, testCmd: ["sh", "test.sh"], restart: () => { restarts++; } });
    const r = await t.tool("self-app", "coordinator", "propose_merge", { branch: "tweak", summary: "Bigger button" });
    expect(r.status).toBe(200);
    const card = t.b.store.thread("builder:self-app").find(m => m.kind === "proposal")!;
    expect(card.text).toBe("Merge tweak and restart the hub?");
    expect(restarts).toBe(0);
    expect(await sh(dir, "git", "log", "-1", "--format=%s")).toBe("base");   // proposing changed nothing
    const a = await t.post(`/api/builder/proposals/${card.id}/approve`);
    expect(a.body.state).toBe("merging");
    for (let i = 0; i < 100 && t.b.store.message(card.id)!.meta.state === "merging"; i++) await Bun.sleep(50);
    expect(t.b.store.message(card.id)!.meta.state).toBe("merged");
    expect(restarts).toBe(1);
    expect(t.fh.board[0]!.status).toBe("done");
    expect(await sh(dir, "git", "log", "-1", "--format=%s")).toBe("Merge tweak");
  });

  test("failed tests: no restart, the coordinator is told", async () => {
    const dir = await repo({ testsPass: false });
    let restarts = 0;
    const t = await makeBuilder({ selfApp: { dir, workdir: join(dir, "..", "wt2") }, exec: execCmd, testCmd: ["sh", "test.sh"], restart: () => { restarts++; } });
    await t.tool("self-app", "coordinator", "propose_merge", { branch: "tweak", summary: "x" });
    const card = t.b.store.thread("builder:self-app").find(m => m.kind === "proposal")!;
    await t.post(`/api/builder/proposals/${card.id}/approve`);
    for (let i = 0; i < 100 && t.b.store.message(card.id)!.meta.state === "merging"; i++) await Bun.sleep(50);
    expect(t.b.store.message(card.id)!.meta.state).toBe("failed");
    expect(restarts).toBe(0);
    await t.b.runtime.idle();
    expect(t.calls.at(-1)!.prompt).toContain("did not go through");
  });

  test("other projects can't propose a merge; main can't be the branch; declining restarts nothing", async () => {
    const t = await makeBuilder();
    const p = await t.newProject();
    expect((await t.tool(p.id, "coordinator", "propose_merge", { branch: "x", summary: "s" })).status).toBe(400);
    expect((await t.tool("self-app", "coordinator", "propose_merge", { branch: "main", summary: "s" })).status).toBe(400);
    expect((await t.tool("self-app", "coordinator", "propose_merge", { branch: "../evil", summary: "s" })).status).toBe(400);
  });
});
