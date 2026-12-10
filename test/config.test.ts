import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadOrCreateVapidKeys } from "../src/config";

describe("config", () => {
  test("always listens on 127.0.0.1; needs a contact URL for VAPID", () => {
    const c = loadConfig({ HOME: "/home/x", HUB_ORIGIN: "https://argos.example.ts.net/", HUB_BOX_NAME: "Argos" });
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(11500);
    expect(c.origin).toBe("https://argos.example.ts.net");
    expect(c.vapidSubject).toBe("https://argos.example.ts.net");
    expect(c.configDir).toBe("/home/x/.config/argos");
    expect(c.dataDir).toBe("/home/x/.local/share/argos");
    expect(() => loadConfig({ HOME: "/home/x" })).toThrow("HUB_ORIGIN");
    expect(() => loadConfig({ HOME: "/home/x", HUB_ORIGIN: "http://nuc" })).toThrow();
    expect(() => loadConfig({ HOME: "/home/x", HUB_ORIGIN: "https://a.example", HUB_PORT: "99999" })).toThrow();
  });

  test("VAPID keys: created once, 0600 in a 0700 folder, never replaced; loose permissions get tightened", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "hub-")), "argos");
    const quiet = () => {};
    const a = await loadOrCreateVapidKeys(dir, quiet);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
    const b = await loadOrCreateVapidKeys(dir, quiet);
    expect(b).toEqual(a);
    chmodSync(join(dir, "vapid.json"), 0o644);
    await loadOrCreateVapidKeys(dir, quiet);
    expect(statSync(join(dir, "vapid.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, "vapid.json"), "utf8")).privateKey).toBe(a.privateKey);
  });
});
