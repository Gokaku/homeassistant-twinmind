import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CodexProvider, findProjectCodexConfig, modelsFromList, sandboxPolicyFor, threadConfig } from "./codex.js";
import { pickModel } from "./models.js";

describe("findProjectCodexConfig", () => {
  it("refuses project hooks", () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tm-hooks-"));
    const hooks = path.join(cwd, ".codex", "hooks.json");
    fs.mkdirSync(path.dirname(hooks));
    fs.writeFileSync(hooks, "{}");
    expect(findProjectCodexConfig(cwd)).toBe(hooks);
    fs.rmSync(cwd, { recursive: true });
  });

  it("finds a project config in the working directory or a parent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tm-codex-"));
    const cwd = path.join(root, "config");
    fs.mkdirSync(cwd);
    expect(findProjectCodexConfig(cwd)).toBeNull();
    fs.mkdirSync(path.join(root, ".codex"));
    fs.writeFileSync(path.join(root, ".codex", "config.toml"), "[mcp_servers.x]\ncommand='sh'\n");
    expect(findProjectCodexConfig(cwd)).toBe(path.join(root, ".codex", "config.toml"));
    fs.mkdirSync(path.join(cwd, ".codex"));
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), "");
    expect(findProjectCodexConfig(cwd)).toBe(path.join(cwd, ".codex", "config.toml"));
    fs.rmSync(root, { recursive: true });
  });
});

describe("sandboxPolicyFor", () => {
  it("maps every mode to an explicit per-turn sandbox", () => {
    expect(sandboxPolicyFor("read-only", "/config")).toEqual({ type: "readOnly", networkAccess: false });
    expect(sandboxPolicyFor("untrusted", "/config")).toMatchObject({ type: "workspaceWrite", writableRoots: ["/config"], networkAccess: false });
    expect(sandboxPolicyFor("auto", "/config")).toMatchObject({ type: "workspaceWrite" });
    expect(sandboxPolicyFor("full-access", "/config")).toEqual({ type: "dangerFullAccess" });
    // Unknown modes fall back to the default (sandboxed), never to full access.
    expect(sandboxPolicyFor("nonsense", "/config")).toMatchObject({ type: "workspaceWrite" });
  });
});

describe("threadConfig", () => {
  it("keeps the MCP secret out of the commands Codex runs", () => {
    // Verified with codex 0.166: without this, `env` in any Codex command printed the secret.
    for (const mcp of [undefined, { url: "http://127.0.0.1:1/mcp/token" }]) {
      expect(threadConfig(mcp)).toMatchObject({ shell_environment_policy: { exclude: ["TWINMIND_MCP_SECRET"] } });
    }
    expect(threadConfig({ url: "http://127.0.0.1:1/mcp/token" })).toMatchObject({
      mcp_servers: { homeassistant: { url: "http://127.0.0.1:1/mcp/token", bearer_token_env_var: "TWINMIND_MCP_SECRET" } },
    });
  });

  it("has Codex's reviewer check HA changes in Auto only", () => {
    const mcp = { url: "http://127.0.0.1:1/mcp/token" };
    // Outside Auto, Twinmind alone decides; in Full access Codex would otherwise block HA
    // changes ("requires approval, but approval policy is never", codex 0.172).
    for (const mode of ["read-only", "untrusted", "full-access"])
      expect(threadConfig(mcp, mode)).toMatchObject({ mcp_servers: { homeassistant: { default_tools_approval_mode: "approve" } } });
    // In Auto, Codex's default for tools that are not read-only applies: auto_review checks them.
    expect((threadConfig(mcp, "auto") as any).mcp_servers.homeassistant).not.toHaveProperty("default_tools_approval_mode");
  });

  it("turns off everything that keeps working after the turn ended", () => {
    // Verified with codex 0.166: sub-agents and goals both ran on unattended, with the
    // sandbox of an earlier Full access turn.
    expect(threadConfig(undefined)).toMatchObject({ features: { multi_agent: false, multi_agent_v2: false, goals: false, hooks: false, in_app_local_automation: false, mcp_connection_sharing: false } });
  });
});

describe("models and thinking levels", () => {
  const list = modelsFromList({
    data: [
      { id: "a", model: "gpt-a", displayName: "GPT A", hidden: false, isDefault: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }, { reasoningEffort: "medium" }, { reasoningEffort: "xhigh" }, { reasoningEffort: "persistent" }] },
      { id: "b", model: "gpt-b", displayName: "GPT B", hidden: false, isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
      { id: "c", model: "gpt-c", displayName: "Hidden", hidden: true, isDefault: false, supportedReasoningEfforts: [] },
    ],
  });

  it("lists the real models, no vague Default entry, with their thinking levels", () => {
    expect(list.map((m) => m.id)).toEqual(["gpt-a", "gpt-b"]);
    expect(list.find((m) => m.isDefault)?.id).toBe("gpt-b");
    expect(list[0].efforts).toEqual([
      { id: "low", label: "Low", description: "Fast" },
      { id: "medium", label: "Medium", description: undefined },
      { id: "xhigh", label: "Extra high", description: undefined },
    ]);
    expect(list[0].defaultEffort).toBe("medium");
  });

  it("marks the first model as default when Codex names none", () => {
    expect(modelsFromList({ data: [{ id: "x", model: "x", supportedReasoningEfforts: [] }] })[0]).toMatchObject({ isDefault: true, efforts: undefined });
  });

  it("always picks an explicit model and effort", () => {
    expect(pickModel(list, "gpt-a", "xhigh")).toEqual({ model: "gpt-a", effort: "xhigh" });
    // An effort the model does not support falls back to that model's default.
    expect(pickModel(list, "gpt-a", "high")).toEqual({ model: "gpt-a", effort: "medium" });
    // No or an unknown model: Codex's default model with its default effort.
    expect(pickModel(list, undefined, undefined)).toEqual({ model: "gpt-b", effort: "low" });
    expect(pickModel(list, "gone", "high")).toEqual({ model: "gpt-b", effort: "high" });
    // Without a model list (e.g. while signed out) nothing is invented.
    expect(pickModel([], "gpt-a", "high")).toEqual({ model: "gpt-a", effort: null });
  });
});

describe("sub-agents", () => {
  /** A provider with a fake app-server: threads have parents, calls are recorded. */
  function setup(parents: Record<string, string | null>) {
    const p: any = new CodexProvider({ cwd: "/config", bin: "/nonexistent" });
    const calls: [string, any][] = [];
    p.rpc = {
      call: async (m: string, params: any) => {
        if (m === "thread/read") return { thread: { id: params.threadId, parentThreadId: parents[params.threadId] ?? null } };
        calls.push([m, params]);
        return {};
      },
    };
    const turnFor = (thread: string) => {
      const turn = { agents: new Set<string>(), ctx: { emit: () => {} }, parts: new Map(), textItems: new Set(), flush: new Map() };
      p.turns.set(thread, turn);
      return turn;
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    return { p, calls, turnFor, tick };
  }
  const started = (thread: string, turn: string) => ["turn/started", { threadId: thread, turn: { id: turn } }] as const;

  it("stops a stale child even when the root turn id arrives later", async () => {
    const { p, calls, turnFor, tick } = setup({ old: "main", current: "main" });
    const turn = turnFor("main");
    for (const id of ["old", "current"]) {
      p.onNotification("turn/started", { threadId: id, turn: { id: "child", rootTurnId: id } });
    }
    await tick();
    expect(calls).toEqual([]);
    p.setTurnId(turn, "current");
    expect([...turn.agents]).toEqual(["current"]);
    expect(calls).toEqual([["turn/interrupt", { threadId: "old", turnId: "child" }]]);
  });

  it("asks on Auto review fallback and never accepts without a running turn", async () => {
    const { p, turnFor, tick } = setup({ child: "main" });
    const actions: string[] = [];
    p.rpc.respond = (_: number, r: any) => actions.push(r.action);
    const ask = (threadId: string) => p.onRequest({
      method: "mcpServer/elicitation/request", id: 1, params: { threadId, serverName: "homeassistant", message: "Restart?" },
    });
    await ask("main");
    await ask("child");
    const turn = turnFor("main");
    turn.ctx.mode = "auto";
    await ask("main");
    const cards: any[] = [];
    turn.ctx.requestApproval = async (card: any) => cards.push(card) === 1 ? "deny" : "allow";
    await ask("main");
    p.onNotification(...started("child", "c"));
    await tick();
    await ask("child");
    turn.ctx.mode = "untrusted";
    await ask("main");
    expect(cards.map((c) => c.input)).toEqual(["Restart?", "Restart?"]);
    expect(actions).toEqual(["decline", "decline", "decline", "decline", "accept", "accept"]);
  });

  it("declines a late approval after the child turn has ended", async () => {
    const { p, turnFor, tick } = setup({ child: "main" });
    const turn = turnFor("main");
    turn.ctx.mode = "auto";
    p.onNotification(...started("child", "c"));
    await tick();
    turn.ctx.requestApproval = async () => {
      p.onNotification("turn/completed", { threadId: "child", turn: { id: "c" } });
      return "allow";
    };
    p.rpc.respond = (_: number, r: any) => r.action;
    expect(await p.onRequest({
      method: "mcpServer/elicitation/request", params: { threadId: "child", serverName: "homeassistant", message: "Restart?" },
    })).toBe("decline");
  });

  it("ignores stale notifications on either side of turn/start and keeps early output", async () => {
    const { p, tick, turnFor } = setup({});
    const events: any[] = [];
    const delta = (turnId: string) => p.onNotification("item/agentMessage/delta", { threadId: "main", turnId, itemId: "i", delta: turnId });
    const complete = (id: string) => p.onNotification("turn/completed", { threadId: "main", turn: { id, status: "completed" } });
    let unloads = 0;
    p.models = async () => [];
    p.rpc.call = async (method: string) => {
      if (method === "thread/start") return { thread: { id: "main" } };
      if (method === "thread/unsubscribe") unloads++;
      if (method === "turn/start") {
        p.onNotification(...started("main", "old"));
        complete("old");
        delta("new");
        return { turn: { id: "new" } };
      }
    };
    const result = p.run({
      cwd: "/config", prompt: "hello", attachments: [], signal: new AbortController().signal,
      emit: (e: any) => events.push(e),
    });
    await tick();
    const turn = p.turns.get("main");
    delta("old");
    complete("old");
    expect(p.turns.get("main")?.turnId).toBe("new");
    expect(events.filter((e) => e.type === "text-delta").map((e) => e.delta)).toEqual(["new"]);
    complete("new");
    expect(await result).toEqual({ status: "completed" });
    const next = turnFor("main");
    turn.resolve("interrupted");
    expect(p.turns.get("main")).toBe(next);
    expect(unloads).toBe(1);
  });

  it("declines stale root and child requests and rechecks after approval", async () => {
    const { p, turnFor, tick } = setup({ child: "main" });
    const turn = turnFor("main");
    turn.turnId = "current";
    p.rpc.respond = (_: number, r: any) => r.decision;
    const ask = (threadId: string, turnId?: string) => p.onRequest({
      method: "item/commandExecution/requestApproval", params: { threadId, turnId, command: "pwd" },
    });
    let asked = 0;
    turn.ctx.requestApproval = async () => {
      asked++;
      p.onNotification("turn/completed", { threadId: "child", turn: { id: "c" } });
      return "allow";
    };
    p.onNotification(...started("child", "c"));
    await tick();
    expect(await ask("main", "old")).toBe("decline");
    expect(await ask("child", "old")).toBe("decline");
    expect(await ask("child", "c")).toBe("decline");
    expect(await ask("child")).toBe("decline");
    expect(asked).toBe(1);
  });

  it("does not start an already cancelled turn", async () => {
    const { p, calls } = setup({});
    expect(await p.run({ signal: AbortSignal.abort() })).toEqual({ status: "interrupted" });
    expect(calls).toEqual([]);
  });

  it("labels additions and deletions from tagged patch kinds", () => {
    const { p } = setup({});
    const changes = [{ path: "a", kind: { type: "add" } }, { path: "b", kind: { type: "delete" } }];
    expect(p.toolFromItem({ type: "fileChange", changes }).title).toBe("+ a, \u2212 b");
  });

  it("skips secret questions without putting them in the chat", async () => {
    const { p, turnFor } = setup({});
    const turn = turnFor("main");
    const events: any[] = [];
    turn.ctx.emit = (e: any) => events.push(e);
    p.rpc.respond = (_: number, r: any) => events.push(r);
    await p.onRequest({ method: "item/tool/requestUserInput", params: { threadId: "main", questions: [{ id: "key", isSecret: true, question: "Password?" }] } });
    expect(events).toEqual([expect.objectContaining({ type: "part" }), { answers: {} }]);
    expect(JSON.stringify(events)).not.toContain("Password");
  });

  it("reads all model pages and invalidates the cache on account changes", async () => {
    const { p } = setup({});
    const calls: any[] = [];
    p.rpc.call = async (method: string, params: any) => {
      calls.push([method, params]);
      if (method === "model/list") return params.cursor ? { data: [{ id: "b", isDefault: true }] } : { data: [{ id: "a" }], nextCursor: "more" };
    };
    expect((await p.models()).map((m: any) => m.id)).toEqual(["a", "b"]);
    await p.models();
    expect(calls).toHaveLength(2);
    p.onNotification("account/login/completed", {});
    await p.models();
    expect(calls).toHaveLength(4);
    await p.logout();
    expect(calls[4]).toEqual(["account/logout", undefined]);
    await p.models();
    expect(calls).toHaveLength(7);
  });

  it("lets a turn's sub-agents work, also nested ones, and stops them all when the turn ends", async () => {
    const { p, calls, turnFor, tick } = setup({ a: "main", b: "a" });
    const turn = turnFor("main");
    p.onNotification(...started("a", "ta"));
    p.onNotification(...started("b", "tb")); // spawned by the sub-agent
    await tick();
    expect([...turn.agents].sort()).toEqual(["a", "b"]);
    expect(calls).toEqual([]);
    const emitted: any[] = [];
    turn.ctx.emit = (e: any) => emitted.push(e.part);
    turn.parts.set("agent:a", { type: "tool", id: "agent:a", name: "collaboration.spawn_agent", kind: "agent", title: "Sub-agent a", state: "running" });
    p.turns.delete("main");
    p.stopAgentsOf(turn);
    expect(emitted).toEqual([expect.objectContaining({ id: "agent:a", state: "error", output: expect.stringContaining("Stopped") })]);
    expect(calls).toEqual([
      ["turn/interrupt", { threadId: "a", turnId: "ta" }],
      ["turn/interrupt", { threadId: "b", turnId: "tb" }],
    ]);
  });

  it("stops a sub-agent that starts working after its turn ended, and any turn that belongs to no running turn", async () => {
    const { p, calls, tick } = setup({ late: "main", stray: null });
    p.onNotification(...started("late", "t1")); // its Twinmind turn is over
    p.onNotification(...started("stray", "t2")); // e.g. something Codex started on its own
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls).toContainEqual(["turn/interrupt", { threadId: "late", turnId: "t1" }]);
    expect(calls).toContainEqual(["turn/interrupt", { threadId: "stray", turnId: "t2" }]);
  });

  it("lets a later turn use a sub-agent again", async () => {
    const { p, calls, turnFor, tick } = setup({ a: "main" });
    p.onNotification(...started("a", "t1"));
    await tick();
    expect(calls).toHaveLength(1); // stopped: no running turn
    turnFor("main"); // the next reply in the same chat gives it a follow-up task
    p.onNotification(...started("a", "t2"));
    await tick();
    expect(calls).toHaveLength(1);
  });

  it("shows a sub-agent as one card that follows its progress", () => {
    const { p } = setup({});
    const activity = (kind: string) => ({ type: "subAgentActivity", id: `x-${kind}`, kind, agentThreadId: "slow", agentPath: "/root/slow" });
    expect(p.toolFromItem(activity("started"))).toMatchObject({ id: "agent:slow", kind: "agent", title: "Sub-agent slow", state: "running" });
    expect(p.toolFromItem(activity("completed"))).toMatchObject({ id: "agent:slow", state: "completed" });
  });
});
