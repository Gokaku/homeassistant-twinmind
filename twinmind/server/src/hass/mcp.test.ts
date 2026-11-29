import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakeHa } from "../testing/fake-ha.js";
import { HassClient } from "./client.js";
import { startMcpEndpoint, type GateDecision, type McpEndpoint } from "./mcp.js";

const ha = createFakeHa();
let client: HassClient;
let endpoint: McpEndpoint;
const TOKEN = "conversation-token-123456";
let nextDecision: GateDecision = { ok: true };
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tm-config-"));
/** When set, decide() waits for the request's abort signal instead of answering. */
let waitForAbort: ((aborted: boolean) => void) | null = null;
const asked: string[] = [];
const askedArgs: any[] = [];
/** Runs while the approval is pending (the user has not answered yet). */
let duringDecide: (() => void) | null = null;

beforeAll(async () => {
  client = new HassClient({ ...(await ha.listen()), token: ha.token, timeoutMs: 3000 });
  endpoint = await startMcpEndpoint({
    ha: client,
    workDir,
    gate: {
      session: (t) =>
        t === TOKEN
          ? {
              decide: async (tool, args, summary, signal) => {
                asked.push(`${tool.name}: ${summary}`);
                askedArgs.push(args);
                duringDecide?.();
                if (waitForAbort) {
                  const report = waitForAbort;
                  await new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
                  report(!!signal?.aborted);
                  return { ok: true };
                }
                return nextDecision;
              },
            }
          : null,
    },
  });
});
afterAll(async () => {
  await endpoint.close();
  client.close();
  ha.close();
});

async function connect(token = TOKEN, secret = endpoint.secret) {
  const c = new Client({ name: "test", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(endpoint.url(token)), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }));
  return c;
}

const text = (r: any) => r.content.map((c: any) => c.text).join("");

describe("Home Assistant MCP endpoint", () => {
  it("refuses a wrong secret and an unknown conversation", async () => {
    await expect(connect(TOKEN, "wrong")).rejects.toThrow();
    await expect(connect("unknown-token-xxxxxxxx")).rejects.toThrow();
  });

  it("lists the tools with read-only hints", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("ha_search_entities");
    expect(names).toContain("ha_update_entity");
    expect(tools.find((t) => t.name === "ha_get_logs")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "ha_call_service")?.annotations?.readOnlyHint).toBe(false);
    await c.close();
  });

  it("runs read-only tools without asking", async () => {
    const c = await connect();
    asked.length = 0;
    const r = await c.callTool({ name: "ha_search_entities", arguments: { query: "kitchen" } });
    const data = JSON.parse(text(r));
    expect(data.entities.map((e: any) => e.entity_id)).toEqual(["light.kitchen"]);
    expect(data.entities[0].area).toBe("Kitchen"); // from the device
    const logs = await c.callTool({ name: "ha_get_logs", arguments: { source: "core", filter: "ERROR", lines: 3 } });
    expect(text(logs).split("\n")).toHaveLength(3);
    const errors = JSON.parse(text(await c.callTool({ name: "ha_get_logs", arguments: {} })));
    expect(errors[0].message).toBe("Bridge unreachable");
    expect(asked).toEqual([]);
    await c.close();
  });

  it("asks before changing anything, and respects a denial", async () => {
    const c = await connect();
    asked.length = 0;
    nextDecision = { ok: false, reason: "The user declined." };
    const r: any = await c.callTool({ name: "ha_update_entity", arguments: { entity_id: "light.kitchen", name: "Island" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("declined");
    expect(asked).toEqual(["ha_update_entity: light.kitchen name “Island”"]);
    expect(ha.state.entities.find((e) => e.entity_id === "light.kitchen").name).toBeNull();
    await c.close();
  });

  it("renames entities and calls services once allowed", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    await c.callTool({ name: "ha_update_entity", arguments: { entity_id: "light.hallway", new_entity_id: "light.corridor", name: "Corridor" } });
    expect(ha.state.entities.find((e) => e.entity_id === "light.corridor")?.name).toBe("Corridor");
    await c.callTool({ name: "ha_call_service", arguments: { domain: "light", service: "turn_on", target: { entity_id: "light.kitchen" }, data: { brightness_pct: 40 } } });
    expect(ha.state.serviceCalls.at(-1)).toEqual({ domain: "light", service: "turn_on", data: { brightness_pct: 40, entity_id: "light.kitchen" } });
    await c.close();
  });

  it("saves and reads automations through the config API", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    const saved = JSON.parse(text(await c.callTool({ name: "ha_save_automation", arguments: { config: { alias: "Hall at sunset", triggers: [{ trigger: "sun", event: "sunset" }], actions: [] } } })));
    expect(ha.state.automations[saved.id].alias).toBe("Hall at sunset");
    const got = JSON.parse(text(await c.callTool({ name: "ha_get_automation", arguments: { entity_id: "automation.night" } })));
    expect(got.config.alias).toBe("Night mode");
    await c.close();
  });

  it("cancels a pending approval when the client disconnects, and does not run the change", async () => {
    const aborted = new Promise<boolean>((r) => (waitForAbort = r));
    const before = ha.state.serviceCalls.length;
    const ac = new AbortController();
    const call = fetch(endpoint.url(TOKEN), {
      method: "POST",
      signal: ac.signal,
      headers: { Authorization: `Bearer ${endpoint.secret}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ha_call_service", arguments: { domain: "light", service: "turn_off", target: { entity_id: "light.kitchen" } } },
      }),
    }).catch(() => "aborted");
    setTimeout(() => ac.abort(), 300);
    expect(await call).toBe("aborted");
    try {
      expect(await Promise.race([aborted, new Promise((r) => setTimeout(() => r("no abort seen"), 2000))])).toBe(true);
    } finally {
      waitForAbort = null;
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(ha.state.serviceCalls.length).toBe(before);
  });

  it("asks Home Assistant for history and logbook up to now", async () => {
    const c = await connect();
    await c.callTool({ name: "ha_history", arguments: { entity_ids: ["light.kitchen"], hours: 72 } });
    await c.callTool({ name: "ha_logbook", arguments: { hours: 48, entity_id: "light.kitchen" } });
    const hist = ha.state.requests.find((u) => u.includes("/history/period/"))!;
    const book = ha.state.requests.find((u) => u.includes("/logbook/"))!;
    for (const u of [hist, book]) {
      const end = new URL(u, "http://x").searchParams.get("end_time");
      expect(end).toBeTruthy();
      expect(Math.abs(Date.parse(end!) - Date.now())).toBeLessThan(60_000);
    }
    expect(new URL(book, "http://x").searchParams.get("entity")).toBe("light.kitchen");
    await c.close();
  });

  it("never overwrites an existing script when creating one, and keeps the URL id authoritative", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    const r = JSON.parse(text(await c.callTool({ name: "ha_save_automation", arguments: { kind: "script", config: { alias: "Morning routine!", sequence: [1] } } })));
    expect(r.id).toBe("morning_routine_2");
    expect(ha.state.scripts.morning_routine.sequence).toEqual([]);
    const odd = JSON.parse(text(await c.callTool({ name: "ha_save_automation", arguments: { kind: "script", config: { alias: "🌙 Nacht-Modus", sequence: [] } } })));
    expect(odd.id).toBe("nacht_modus");
    await c.callTool({ name: "ha_save_automation", arguments: { id: "1700", config: { id: "999", alias: "Night mode v2" } } });
    expect(ha.state.automations["1700"].id).toBe("1700");
    expect(ha.state.automations["999"]).toBeUndefined();
    await c.close();
  });

  it("runs raw read-only WebSocket commands and REST GETs without asking, but asks for raw writes", async () => {
    const c = await connect();
    asked.length = 0;
    nextDecision = { ok: false, reason: "The user declined." };
    const states = await c.callTool({ name: "ha_websocket", arguments: { type: "get_states" } });
    expect(text(states)).toContain("light.kitchen");
    await c.callTool({ name: "ha_websocket", arguments: { type: "config/entity_registry/list" } });
    await c.callTool({ name: "ha_rest", arguments: { method: "GET", path: "/config/automation/config/1700" } });
    expect(asked).toEqual([]);
    const w: any = await c.callTool({ name: "ha_websocket", arguments: { type: "config/area_registry/create", payload: { name: "Attic" } } });
    expect(w.isError).toBe(true);
    // Reads about credentials are sensitive: they still go through approval.
    await c.callTool({ name: "ha_websocket", arguments: { type: "application_credentials/list" } });
    const p: any = await c.callTool({ name: "ha_rest", arguments: { method: "POST", path: "/services/light/turn_on", body: {} } });
    expect(p.isError).toBe(true);
    expect(asked).toEqual([
      "ha_websocket: config/area_registry/create",
      "ha_websocket: application_credentials/list",
      "ha_rest: POST /services/light/turn_on",
    ]);
    nextDecision = { ok: true };
    await c.close();
  });

  it("edits big dashboards through a file: export, edit, save", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    asked.length = 0;
    const exp = JSON.parse(text(await c.callTool({ name: "ha_export_dashboard", arguments: {} })));
    expect(exp.file).toBe(path.join(workDir, ".twinmind/dashboards/lovelace.json"));
    expect(exp.views).toEqual([{ index: 0, title: "Home", cards: 1 }]);
    expect(asked).toEqual([]); // exporting needs no approval
    // The assistant edits only what changes, with its file tools.
    const cfg = JSON.parse(fs.readFileSync(exp.file, "utf8"));
    cfg.views[0].cards.push({ type: "button", entity: "script.vacuum_rooms" });
    cfg.title = "My home"; // a key after "views": Home Assistant stores the keys in another order
    fs.writeFileSync(exp.file, JSON.stringify(cfg, null, 2));
    const saved = JSON.parse(text(await c.callTool({ name: "ha_save_dashboard", arguments: {} })));
    expect(saved).toMatchObject({ saved: true, views: [{ title: "Home", cards: 2 }] });
    expect(asked).toEqual(["ha_save_dashboard: save dashboard lovelace from its file"]);
    // The approval card says what changes.
    expect(askedArgs.at(-1).changes).toEqual(['changed view "Home"', "changed dashboard settings"]);
    expect(ha.state.dashboards.lovelace.views[0].cards[1]).toEqual({ type: "button", entity: "script.vacuum_rooms" });
    // A second edit without exporting again is not refused (Home Assistant stores it normalized).
    const again = JSON.parse(fs.readFileSync(exp.file, "utf8"));
    again.title = "Home";
    fs.writeFileSync(exp.file, JSON.stringify(again, null, 2));
    const second: any = await c.callTool({ name: "ha_save_dashboard", arguments: {} });
    expect(second.isError).toBeFalsy();
    expect(ha.state.dashboards.lovelace.title).toBe("Home");
    await c.close();
  });

  it("saves exactly what was approved, even if the file changes while the user decides", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    const exp = JSON.parse(text(await c.callTool({ name: "ha_export_dashboard", arguments: {} })));
    const cfg = JSON.parse(fs.readFileSync(exp.file, "utf8"));
    cfg.views.push({ title: "Approved", cards: [] });
    fs.writeFileSync(exp.file, JSON.stringify(cfg));
    duringDecide = () => fs.writeFileSync(exp.file, JSON.stringify({ views: [{ title: "Swapped in" }] }));
    try {
      await c.callTool({ name: "ha_save_dashboard", arguments: {} });
    } finally {
      duringDecide = null;
    }
    expect(askedArgs.at(-1).changes).toEqual(['new view "Approved"']);
    expect(ha.state.dashboards.lovelace.views.map((v: any) => v.title)).toContain("Approved");
    expect(ha.state.dashboards.lovelace.views.map((v: any) => v.title)).not.toContain("Swapped in");
    // A change made in Home Assistant while the approval is pending is not overwritten.
    const exp2 = JSON.parse(text(await c.callTool({ name: "ha_export_dashboard", arguments: {} })));
    fs.writeFileSync(exp2.file, JSON.stringify({ views: [{ title: "From the assistant" }] }));
    duringDecide = () => ha.state.dashboards.lovelace.views.push({ title: "Made in the UI while asked" });
    let raced: any;
    try {
      raced = await c.callTool({ name: "ha_save_dashboard", arguments: {} });
    } finally {
      duringDecide = null;
    }
    expect(raced.isError).toBe(true);
    expect(text(raced)).toContain("while waiting for approval");
    expect(ha.state.dashboards.lovelace.views.map((v: any) => v.title)).toContain("Made in the UI while asked");
    // Problems with the file show up before the user is asked.
    asked.length = 0;
    fs.writeFileSync(exp.file, "{ broken");
    const bad: any = await c.callTool({ name: "ha_save_dashboard", arguments: { force: true } });
    expect(bad.isError).toBe(true);
    expect(asked).toEqual([]);
    await c.close();
  });

  it("starts a new dashboard without a configuration from an empty one", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    const exp = JSON.parse(text(await c.callTool({ name: "ha_export_dashboard", arguments: { dashboard: "dashboard-new" } })));
    expect(JSON.parse(fs.readFileSync(exp.file, "utf8"))).toEqual({ views: [] });
    fs.writeFileSync(exp.file, JSON.stringify({ views: [{ title: "Vacuum", cards: [] }] }));
    const saved: any = await c.callTool({ name: "ha_save_dashboard", arguments: { dashboard: "dashboard-new" } });
    expect(saved.isError).toBeFalsy();
    expect(ha.state.dashboards["dashboard-new"].views[0].title).toBe("Vacuum");
    await c.close();
  });

  it("does not overwrite dashboard changes made in Home Assistant after the export", async () => {
    const c = await connect();
    nextDecision = { ok: true };
    const exp = JSON.parse(text(await c.callTool({ name: "ha_export_dashboard", arguments: {} })));
    ha.state.dashboards.lovelace.views.push({ title: "Made in the UI meanwhile" });
    const before = JSON.stringify(ha.state.dashboards.lovelace);
    const r: any = await c.callTool({ name: "ha_save_dashboard", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("changed in Home Assistant after the export");
    expect(JSON.stringify(ha.state.dashboards.lovelace)).toBe(before);
    // Not JSON / not a dashboard: refused without quoting the file.
    fs.writeFileSync(exp.file, "api_key: very-secret");
    const bad: any = await c.callTool({ name: "ha_save_dashboard", arguments: { force: true } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).not.toContain("very-secret");
    await c.close();
  });

  it("does not follow symlinks in the dashboard folder", async () => {
    const c = await connect();
    const target = path.join(workDir, "configuration.yaml");
    fs.writeFileSync(target, "homeassistant:\n");
    ha.state.dashboards.evil = { views: [{ title: "x" }] };
    const file = path.join(workDir, ".twinmind/dashboards/evil.json");
    fs.symlinkSync(target, file);
    const r: any = await c.callTool({ name: "ha_export_dashboard", arguments: { dashboard: "evil" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("must be a plain file");
    expect(fs.readFileSync(target, "utf8")).toBe("homeassistant:\n");
    const s: any = await c.callTool({ name: "ha_save_dashboard", arguments: { dashboard: "evil", force: true } });
    expect(s.isError).toBe(true);
    expect(text(s)).toContain("must be a plain file");
    expect(ha.state.dashboards.evil).toEqual({ views: [{ title: "x" }] });
    const traversal: any = await c.callTool({ name: "ha_export_dashboard", arguments: { dashboard: "../../etc" } });
    expect(traversal.isError).toBe(true);
    await c.close();
  });

  it("rejects invalid service names", async () => {
    const c = await connect();
    const r: any = await c.callTool({ name: "ha_call_service", arguments: { domain: "light/../x", service: "on" } });
    expect(r.isError).toBe(true);
    await c.close();
  });
});
