import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuthState, ChatMessage, ModeInfo, ModelInfo, Part, ToolPart } from "../protocol.js";
import { CodexRpc, findCodexBinary, type ServerRequestMsg } from "./codex-rpc.js";
import { HA_TOOLS } from "../hass/tools.js";
import { HA_INSTRUCTIONS, HA_MCP_SERVER } from "./instructions.js";
import { agentEnv } from "./env.js";
import { effortLabel, pickModel } from "./models.js";
import { CODEX_NATIVE, projectContext } from "./project.js";
import { stringifyOutput, truncate } from "./tooltext.js";
import type { NativeSession, Provider, TurnContext } from "./types.js";
import type { StoredUpload } from "../uploads.js";

/** Environment variable the app-server reads the MCP bearer secret from. */
const MCP_SECRET_VAR = "TWINMIND_MCP_SECRET";

type Policy = {
  approvalPolicy: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  /** Who decides approval requests: the user (in the app), or Codex's automatic reviewer. */
  reviewer: "user" | "auto_review";
};

const MODES: (ModeInfo & Policy)[] = [
  {
    id: "read-only",
    label: "Read only",
    description: "Can read files; asks before any change",
    risk: "safe",
    approvalPolicy: "on-request",
    sandbox: "read-only",
    reviewer: "user",
  },
  {
    id: "untrusted",
    label: "Ask",
    description: "Asks before running anything that is not a known-safe read",
    risk: "normal",
    approvalPolicy: "untrusted",
    sandbox: "workspace-write",
    reviewer: "user",
  },
  {
    id: "auto",
    label: "Auto",
    description:
      "Works in /config on its own; an automatic reviewer checks risky steps (leaving the sandbox, HA changes) and allows or blocks them. Asks for sensitive HA commands or when the reviewer needs your decision",
    risk: "elevated",
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    reviewer: "auto_review",
  },
  {
    id: "full-access",
    label: "Full access",
    description: "No sandbox, no questions, as root, including HA changes",
    risk: "danger",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    reviewer: "user",
  },
];



/** Twinmind's model list from Codex's model/list result. Exactly one model is the default. */
/** Codex input items for a message: the text (with other files listed by path) and images. */
export function codexInput(text: string, attachments: StoredUpload[]): any[] {
  const others = attachments.filter((a) => !a.mediaType.startsWith("image/"));
  const full = others.length ? `${text}\n\nAttached files:\n${others.map((a) => `- ${a.path} (${a.name}, ${a.mediaType})`).join("\n")}` : text;
  const input: any[] = [{ type: "text", text: full, text_elements: [] }];
  for (const a of attachments) if (a.mediaType.startsWith("image/")) input.push({ type: "localImage", path: a.path });
  return input;
}

export function modelsFromList(r: any): ModelInfo[] {
  const list: ModelInfo[] = (r?.data ?? [])
    .filter((m: any) => !m.hidden)
    .map((m: any) => {
      const efforts = (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
        .map((e: any) => String(e?.reasoningEffort ?? ""))
        .filter((id: string) => id && id !== "persistent");
      const descriptions = new Map<string, string>(
        (m.supportedReasoningEfforts ?? []).map((e: any) => [String(e?.reasoningEffort), e?.description]),
      );
      return {
        id: m.model ?? m.id,
        label: m.displayName || m.model || m.id,
        description: m.description || undefined,
        isDefault: !!m.isDefault,
        efforts: efforts.length
          ? efforts.map((id: string) => ({ id, label: effortLabel(id), description: descriptions.get(id) || undefined }))
          : undefined,
        defaultEffort: efforts.length ? (efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : efforts[0]) : undefined,
      };
    });
  if (list.length && !list.some((m) => m.isDefault)) list[0].isDefault = true;
  return list;
}

interface ActiveTurn {
  ctx: TurnContext;
  turnId: string | null;
  pending: [string, any][];
  parts: Map<string, ToolPart>;
  textItems: Set<string>;
  flush: Map<string, NodeJS.Timeout>;
  error: string | null;
  retrying: boolean;
  /** Sub-agent threads this turn started (directly or through other sub-agents). */
  agents: Set<string>;
  resolve: (status: "completed" | "interrupted") => void;
  reject: (e: Error) => void;
}

/**
 * Codex can read project config and hooks from the working directory and its parents,
 * and run commands defined there outside its sandbox. Anything that can write
 * /config (an assistant in an "edit without asking" mode, a custom integration, ...) could
 * plant one, so Codex is not started while such a file exists.
 */
export function findProjectCodexConfig(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    for (const name of ["config.toml", "hooks.json"]) {
      const candidate = path.join(dir, ".codex", name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The sandbox for one turn, in the shape turn/start expects. It must be sent with every turn:
 * thread/resume ignores sandbox overrides for a thread the app-server already has loaded,
 * so without this a chat that once ran in Full access would stay unsandboxed.
 */
export function sandboxPolicyFor(mode: string, cwd: string): Record<string, unknown> {
  const sandbox = (MODES.find((m) => m.id === mode) ?? MODES[1]).sandbox;
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

/** Config overrides for thread/start and thread/resume. */
export function threadConfig(mcp: { url: string } | undefined, mode = "untrusted"): Record<string, unknown> {
  return {
    // The app-server needs the MCP secret in its environment (bearer_token_env_var), but the
    // commands Codex runs inherit that environment: keep the secret out of theirs.
    shell_environment_policy: { exclude: [MCP_SECRET_VAR] },
    // Nothing may keep working after Twinmind's turn has ended, where the user can neither see
    // nor stop it and no approval card can be shown (verified with codex 0.166):
    // - sub-agents run on with the sandbox of the turn that spawned them (a Full access
    //   sub-agent kept writing outside /config during a later Read only turn);
    // - a goal (create_goal) makes Codex start new turns on its own, in a loop, with the last
    //   turn's sandbox (Full access: unsandboxed, without approvals).
    // multi_agent_v2 is off by default in codex 0.172 but is the successor of multi_agent.
    // Note: in 0.172 the model catalog still offers the collaboration tools (spawn_agent, ...)
    // with both off; Twinmind ties sub-agents to the turn and stops them when it ends (see
    // trackAgents). Goals are really off (no goal tools are offered).
    features: { multi_agent: false, multi_agent_v2: false, goals: false, hooks: false, in_app_local_automation: false, mcp_connection_sharing: false },
    ...(mcp
      ? {
          // Twinmind's Home Assistant tools; the bearer secret is read from the app-server's environment.
          mcp_servers: {
            [HA_MCP_SERVER]: {
              url: mcp.url,
              bearer_token_env_var: MCP_SECRET_VAR,
              // Changes wait for the user's approval in the app: give them time.
              tool_timeout_sec: 1800,
              // Twinmind's MCP server decides about every change itself (by the chat's mode). In
              // Auto, Codex's automatic reviewer checks HA changes first (its default for tools that
              // are not read-only); elsewhere Codex must not ask (in Full access it would block them:
              // "requires approval, but approval policy is never", verified with codex 0.172).
              ...(MODES.find((m) => m.id === mode)?.reviewer === "auto_review" ? {} : { default_tools_approval_mode: "approve" }),
            },
          },
        }
      : {}),
  };
}

export class CodexProvider implements Provider {
  readonly id = "codex" as const;
  readonly label = "Codex";
  readonly modes: ModeInfo[] = MODES.map(({ id, label, description, risk }) => ({ id, label, description, risk }));
  readonly defaultMode = "untrusted";
  private rpc: CodexRpc | null = null;
  private turns = new Map<string, ActiveTurn>(); // by threadId
  private login: { loginId: string; url: string; code: string } | null = null;
  private modelCache: { at: number; models: ModelInfo[] } | null = null;
  /** Threads being unloaded after their turn; the next turn on them waits for it. */
  private unloading = new Map<string, Promise<unknown>>();
  /**
   * Sub-agents. Codex 0.172 offers its collaboration tools (spawn_agent, ...) whatever the
   * multi_agent features say: the model catalog enables them. A sub-agent is a thread of its
   * own that keeps running when the turn that spawned it ends, with that turn's sandbox and
   * where nobody can see or stop it. So the rule is: a turn may only run in a thread that is a
   * running Twinmind turn or descends from one (parentThreadId); every other turn is stopped
   * as soon as it starts, and a Twinmind turn's sub-agents are stopped when it ends.
   */
  private agentRoot = new Map<string, string>(); // sub-agent thread -> thread of its Twinmind turn
  private agentTurn = new Map<string, { id: string; rootTurnId?: string; stopped?: boolean }>(); // sub-agent thread -> its running turn
  private parentOf = new Map<string, string | null>(); // thread -> parentThreadId (from thread/read)

  constructor(private readonly opts: { cwd: string; bin?: string | null }) {}

  private client(): CodexRpc {
    if (this.rpc) return this.rpc;
    const bin = this.opts.bin ?? findCodexBinary();
    if (!bin) throw new Error("Codex binary not found");
    // Codex reads the MCP bearer secret from its environment; nothing else secret is passed.
    const rpc = new CodexRpc(bin, () => agentEnv({ [MCP_SECRET_VAR]: process.env[MCP_SECRET_VAR] }));
    rpc.on("notification", (method: string, params: any) => this.onNotification(method, params));
    rpc.on("request", (req: ServerRequestMsg) =>
      this.onRequest(req).catch((e) => console.warn(`[twinmind] Codex request ${req.method} failed: ${e?.message ?? e}`)),
    );
    rpc.on("exit", (err: Error) => {
      for (const t of this.turns.values()) t.reject(err);
      this.turns.clear();
      this.login = null;
    });
    this.rpc = rpc;
    return rpc;
  }

  async auth(): Promise<AuthState> {
    if (this.login) return { state: "pending", flow: "device-code", url: this.login.url, code: this.login.code };
    let rpc: CodexRpc;
    try {
      rpc = this.client();
    } catch (e: any) {
      return { state: "unavailable", reason: e.message };
    }
    const r = await rpc.call("account/read", {}, 15_000);
    const a = r?.account;
    if (!a) return { state: "signed-out" };
    if (a.type === "chatgpt") return { state: "signed-in", account: a.email ?? undefined, plan: a.planType ?? undefined };
    return { state: "signed-in", account: a.type === "apiKey" ? "API key" : a.type };
  }

  async models(): Promise<ModelInfo[]> {
    if (this.modelCache && Date.now() - this.modelCache.at < 10 * 60_000) return this.modelCache.models;
    try {
      const data = [];
      let cursor: string | null = null;
      do {
        const page: { data: any[]; nextCursor: string | null } = await this.client().call("model/list", cursor ? { cursor } : {}, 15_000);
        data.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      const list = modelsFromList({ data });
      if (list.length) this.modelCache = { at: Date.now(), models: list };
      return list;
    } catch {
      return [];
    }
  }

  async startLogin(): Promise<AuthState> {
    await this.cancelLogin();
    const r = await this.client().call("account/login/start", { type: "chatgptDeviceCode" });
    if (r?.type !== "chatgptDeviceCode") throw new Error("Codex did not start a device-code sign-in");
    this.login = { loginId: r.loginId, url: r.verificationUrl, code: r.userCode };
    return { state: "pending", flow: "device-code", url: r.verificationUrl, code: r.userCode };
  }

  async cancelLogin(): Promise<void> {
    if (!this.login) return;
    const id = this.login.loginId;
    this.login = null;
    await this.rpc?.call("account/login/cancel", { loginId: id }, 10_000).catch(() => {});
  }

  async logout(): Promise<void> {
    await this.client().call("account/logout");
    this.modelCache = null;
  }

  async run(ctx: TurnContext): Promise<{ status: "completed" | "interrupted" }> {
    if (ctx.signal.aborted) return { status: "interrupted" };
    const planted = findProjectCodexConfig(ctx.cwd);
    if (planted) {
      throw new Error(
        `Codex was not started because ${planted} exists. Codex runs commands listed in that file outside its sandbox. Remove or rename it if you did not create it on purpose.`,
      );
    }
    const rpc = this.client();
    const policy = MODES.find((m) => m.id === ctx.mode) ?? MODES[1];
    const { model, effort } = pickModel(await this.models(), ctx.model, ctx.effort);
    const common = {
      cwd: ctx.cwd,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.reviewer,
      sandbox: policy.sandbox,
      model,
      // AGENTS.md and the .agents/.codex skills Codex reads itself; CLAUDE.md and .claude/skills not.
      developerInstructions: HA_INSTRUCTIONS + projectContext(ctx.cwd, CODEX_NATIVE),
      // Home Assistant tools, and the MCP secret kept out of the commands Codex runs.
      config: threadConfig(ctx.mcp, policy.id),
    };
    let started: any = null;
    if (ctx.nativeId) await this.unloading.get(ctx.nativeId);
    if (ctx.nativeId) {
      try {
        started = await rpc.call("thread/resume", { threadId: ctx.nativeId, excludeTurns: true, ...common });
      } catch (e: any) {
        // A thread whose first turn never ran was never written to disk and cannot be resumed.
        // Start over instead of failing this chat forever.
        if (!/no rollout|not found/i.test(String(e?.message))) throw e;
        ctx.emit({
          type: "part",
          part: { type: "notice", id: randomUUID(), level: "warning", text: "Codex could not find its earlier thread for this chat and started a new one; it may miss earlier context." },
        });
      }
    }
    started ??= await rpc.call("thread/start", { ...common, threadSource: "twinmind" });
    const threadId: string = started.thread.id;
    if (this.turns.has(threadId)) throw new Error("This Codex thread is already busy");

    const input = codexInput(ctx.prompt, ctx.attachments);

    return new Promise<{ status: "completed" | "interrupted" }>((resolve, reject) => {
      const turn: ActiveTurn = {
        ctx,
        turnId: null,
        pending: [],
        parts: new Map(),
        textItems: new Set(),
        flush: new Map(),
        error: null,
        retrying: false,
        agents: new Set(),
        resolve: (s) => (cleanup(), resolve({ status: s })),
        reject: (e) => (cleanup(), reject(e)),
      };
      const onAbort = () => {
        if (turn.turnId) void rpc.call("turn/interrupt", { threadId, turnId: turn.turnId }, 10_000).catch(() => {});
        // If Codex does not confirm promptly, stop waiting.
        setTimeout(() => this.turns.get(threadId) === turn && turn.resolve("interrupted"), 5000).unref();
      };
      const cleanup = () => {
        if (this.turns.get(threadId) !== turn) return;
        this.turns.delete(threadId);
        this.stopAgentsOf(turn);
        // Unsubscribe from the thread. Codex may keep it loaded for a while; resuming it applies
        // the next turn's MCP settings, its new URL included (verified with codex 0.179).
        const unloading = rpc.call("thread/unsubscribe", { threadId }, 10_000).catch(() => {});
        this.unloading.set(threadId, unloading);
        void unloading.finally(() => this.unloading.get(threadId) === unloading && this.unloading.delete(threadId));
        ctx.signal.removeEventListener("abort", onAbort);
        for (const t of turn.flush.values()) clearTimeout(t);
      };
      this.turns.set(threadId, turn);
      if (ctx.signal.aborted) return turn.resolve("interrupted");
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      rpc
        .call("turn/start", {
          threadId,
          input,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.reviewer,
          sandboxPolicy: sandboxPolicyFor(ctx.mode, ctx.cwd),
          model,
          effort,
        })
        .then((r) => {
          if (this.turns.get(threadId) !== turn) return;
          if (!r?.turn?.id) throw new Error("Codex did not return a turn id");
          this.setTurnId(turn, r.turn.id);
          // Only now is the thread real (persisted by Codex): remember it for this chat.
          ctx.emit({ type: "native-id", id: threadId });
          for (const [method, params] of turn.pending) {
            if (this.turns.get(threadId) !== turn) return;
            this.onNotification(method, params);
          }
          turn.pending.length = 0;
          if (this.turns.get(threadId) !== turn) return;
          if (ctx.signal.aborted) onAbort();
          // Messages sent while this turn runs go into it (Codex's turn/steer), as in the Codex app.
          ctx.setSteer?.(async ({ text, attachments }) => {
            if (!turn.turnId || this.turns.get(threadId) !== turn || ctx.signal.aborted) return false;
            try {
              await rpc.call("turn/steer", { threadId, input: codexInput(text, attachments), expectedTurnId: turn.turnId }, 15_000);
              return true;
            } catch {
              return false; // the turn ended or cannot be steered: Twinmind queues the message
            }
          });
        })
        .catch((e) => turn.reject(e));
    });
  }

  private toolFromItem(item: any): ToolPart | null {
    const state = (s: string | undefined): ToolPart["state"] =>
      s === "failed" ? "error" : s === "declined" ? "denied" : s === "completed" ? "completed" : "running";
    switch (item.type) {
      case "commandExecution":
        return {
          type: "tool",
          id: item.id,
          name: "shell",
          kind: "command",
          title: truncate(item.command ?? "command", 160),
          input: { command: item.command, cwd: item.cwd },
          output: item.aggregatedOutput ? truncate(item.aggregatedOutput, 20_000) : undefined,
          state: state(item.status),
        };
      case "fileChange": {
        const changes: any[] = item.changes ?? [];
        return {
          type: "tool",
          id: item.id,
          name: "apply_patch",
          kind: "file",
          title: changes.map((c) => `${c.kind?.type === "add" ? "+" : c.kind?.type === "delete" ? "−" : "~"} ${c.path}`).join(", ") || "file change",
          input: { changes: changes.map((c) => ({ path: c.path, kind: c.kind })) },
          output: truncate(changes.map((c) => c.diff).filter(Boolean).join("\n"), 20_000) || undefined,
          state: state(item.status),
        };
      }
      case "mcpToolCall": {
        const ha = item.server === HA_MCP_SERVER ? HA_TOOLS.find((t) => t.name === item.tool) : undefined;
        let title = `${item.server} · ${item.tool}`;
        if (ha) {
          try {
            title = truncate(`${ha.title}: ${ha.summary(item.arguments ?? {})}`, 160);
          } catch {
            title = ha.title;
          }
        }
        return {
          type: "tool",
          id: item.id,
          name: `${item.server}.${item.tool}`,
          kind: ha ? "ha" : "mcp",
          title,
          input: item.arguments,
          output: item.result ? truncate(stringifyOutput(item.result.content ?? item.result), 20_000) : item.error?.message,
          state: item.error ? "error" : state(item.status),
        };
      }
      case "dynamicToolCall":
        return {
          type: "tool",
          id: item.id,
          name: item.tool,
          kind: "other",
          title: item.tool,
          input: item.arguments,
          state: item.success === false ? "error" : state(item.status),
        };
      case "collabAgentToolCall": {
        const st = item.status === "inProgress" ? "running" : item.status === "failed" ? "error" : item.status === "interrupted" ? "error" : "completed";
        const states = Object.values(item.agentsStates ?? {}) as any[];
        const tool = String(item.tool ?? "agent");
        const label: Record<string, string> = { spawnAgent: "Sub-agent", wait: "Wait for sub-agents", sendInput: "Message to sub-agent", sendMessage: "Message to sub-agent", followupTask: "Follow-up for sub-agent", interruptAgent: "Stop sub-agent", closeAgent: "Close sub-agent", resumeAgent: "Resume sub-agent", listAgents: "List sub-agents" };
        return {
          type: "tool",
          id: item.id,
          name: `collaboration.${tool}`,
          kind: "agent",
          title: truncate(`${label[tool] ?? tool}${item.prompt ? `: ${item.prompt}` : ""}`, 160),
          input: item.prompt ? { prompt: item.prompt, model: item.model ?? undefined } : undefined,
          output: states.map((a) => [a.status, a.message].filter(Boolean).join(": ")).filter(Boolean).join("\n") || undefined,
          state: st,
        };
      }
      case "subAgentActivity": {
        // Codex 0.172 reports sub-agents this way: one card per sub-agent, updated as it goes.
        const name = String(item.agentPath ?? "").split("/").filter(Boolean).pop() ?? "agent";
        return {
          type: "tool",
          id: `agent:${item.agentThreadId ?? item.id}`,
          name: "collaboration.spawn_agent",
          kind: "agent",
          title: `Sub-agent ${name}`,
          input: { agent: item.agentPath, model: item.model ?? undefined },
          state: item.kind === "completed" ? "completed" : item.kind === "interrupted" ? "error" : "running",
        };
      }
      case "webSearch":
        return {
          type: "tool",
          id: item.id,
          name: "web_search",
          kind: "web",
          title: item.query || "Web search",
          input: { query: item.query },
          state: "completed",
        };
      default:
        return null;
    }
  }

  private onNotification(method: string, p: any) {
    if (method === "account/login/completed") {
      this.modelCache = null;
      this.login = null;
      return;
    }
    const turn = p?.threadId ? this.turns.get(p.threadId) : undefined;
    const id = p?.turnId ?? p?.turn?.id;
    if (turn && id) {
      // Only the turn/start response identifies our turn. Even turn/started can be stale.
      if (!turn.turnId) {
        turn.pending.push([method, p]);
        return;
      }
      if (id !== turn.turnId) return;
    }
    if (p?.threadId) this.trackAgents(method, p);
    if (!turn) return;
    const { emit } = turn.ctx;
    if (turn.retrying && (method.startsWith("item/") || method === "turn/completed")) {
      turn.retrying = false;
      emit({ type: "part", part: { type: "notice", id: "retry", level: "info", text: "Connection recovered after a retry." } });
    }
    switch (method) {
      case "item/agentMessage/delta":
        turn.textItems.add(p.itemId);
        emit({ type: "text-delta", partId: p.itemId, delta: p.delta });
        break;
      case "item/reasoning/summaryTextDelta":
        emit({ type: "reasoning-delta", partId: `${p.itemId}:r`, delta: p.delta });
        break;
      case "item/reasoning/summaryPartAdded":
        emit({ type: "reasoning-delta", partId: `${p.itemId}:r`, delta: "\n\n" });
        break;
      case "item/commandExecution/outputDelta": {
        const part = turn.parts.get(p.itemId);
        if (!part) break;
        part.output = truncate((part.output ?? "") + p.delta, 20_000);
        // Throttle: at most one UI update per 250 ms per command.
        if (!turn.flush.has(p.itemId)) {
          turn.flush.set(
            p.itemId,
            setTimeout(() => {
              turn.flush.delete(p.itemId);
              // Send the card as it is now, never an older copy: the command may have
              // completed in the meantime.
              const latest = turn.parts.get(p.itemId);
              if (latest) emit({ type: "part", part: { ...latest } });
            }, 250),
          );
        }
        break;
      }
      case "item/started":
      case "item/completed": {
        const item = p.item;
        if (method === "item/completed" && item?.id) {
          const pending = turn.flush.get(item.id);
          if (pending) clearTimeout(pending), turn.flush.delete(item.id);
        }
        if (item?.type === "agentMessage") {
          if (method === "item/completed" && !turn.textItems.has(item.id) && item.text) {
            emit({ type: "part", part: { type: "text", id: item.id, text: item.text } });
          }
          break;
        }
        const tool = this.toolFromItem(item);
        if (tool) {
          const prev = turn.parts.get(tool.id);
          if (prev?.approval) tool.approval = prev.approval;
          if (prev?.state === "awaiting-approval" && tool.state === "running") tool.state = "awaiting-approval";
          turn.parts.set(tool.id, tool);
          emit({ type: "part", part: tool });
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        const last = p.tokenUsage?.last;
        if (!last) break;
        emit({
          type: "usage",
          usage: {
            inputTokens: last.inputTokens ?? 0,
            cachedInputTokens: last.cachedInputTokens ?? 0,
            outputTokens: last.outputTokens ?? 0,
            reasoningTokens: last.reasoningOutputTokens ?? 0,
            contextTokens: last.totalTokens ?? (last.inputTokens ?? 0) + (last.outputTokens ?? 0),
            contextWindow: p.tokenUsage?.modelContextWindow ?? undefined,
          },
        });
        break;
      }
      case "turn/plan/updated": {
        const status = (s: string) => (s === "inProgress" ? "in_progress" : s === "completed" ? "completed" : "pending");
        emit({
          type: "part",
          part: { type: "todo", id: "todo", items: (p.plan ?? []).map((s: any) => ({ text: s.step, status: status(s.status) })) },
        });
        break;
      }
      case "item/autoApprovalReview/completed": {
        // Codex's reviewer blocked a step in Auto: say why, the user saw no question.
        const r = p.review;
        if (r?.status === "denied") {
          const a = p.action ?? {};
          const ha = a.type === "mcpToolCall" && a.server === HA_MCP_SERVER ? HA_TOOLS.find((t) => t.name === a.toolName) : undefined;
          const what =
            a.type === "command" ? a.command
            : a.type === "execve" ? [a.program, ...(a.argv ?? [])].join(" ")
            : a.type === "applyPatch" ? `changes to ${(a.files ?? []).join(", ")}`
            : a.type === "networkAccess" ? `network access to ${a.host}`
            : a.type === "mcpToolCall" ? (ha?.title ?? a.toolTitle ?? `${a.server} · ${a.toolName}`)
            : "a step";
          emit({
            type: "part",
            part: {
              type: "notice",
              id: `review:${p.reviewId ?? randomUUID()}`,
              level: "warning",
              text: `Auto review blocked ${truncate(String(what), 120)}${r.rationale ? `: ${truncate(String(r.rationale), 300)}` : ""}`,
            },
          });
        }
        break;
      }
      case "error":
        if (!p.willRetry) turn.error = p.error?.message ?? "Codex error";
        else {
          turn.retrying = true;
          emit({ type: "part", part: { type: "notice", id: "retry", level: "warning", text: `Retrying: ${p.error?.message ?? ""}` } });
        }
        break;
      case "turn/completed": {
        const t = p.turn;
        if (t?.status === "failed") turn.reject(new Error(t.error?.message ?? turn.error ?? "Codex turn failed"));
        else if (t?.status === "interrupted") turn.resolve("interrupted");
        else turn.resolve("completed");
        break;
      }
    }
  }

  /** Sub-agent bookkeeping: who belongs to which turn, and stopping what belongs to none. */
  private trackAgents(method: string, p: any) {
    const thread: string = p.threadId;
    if (this.turns.has(thread)) {
      // A Twinmind turn: note the sub-agents it announces, so their requests reach this chat early.
      const item = p.item;
      if (method.startsWith("item/") && (item?.type === "collabAgentToolCall" || item?.type === "subAgentActivity")) {
        const ids: string[] = item.type === "collabAgentToolCall" ? (item.receiverThreadIds ?? []) : item.agentThreadId ? [item.agentThreadId] : [];
        for (const id of ids) if (id && !this.turns.has(id)) this.adopt(id, thread);
      }
      return;
    }
    if (method === "turn/completed" && this.agentTurn.get(thread)?.id === p.turn?.id) this.agentTurn.delete(thread);
    if (method !== "turn/started") return;
    // A turn in a thread that is not a running Twinmind turn: a sub-agent (or something Codex
    // started on its own). It may only run for a running Twinmind turn it descends from.
    if (!p.turn?.id) return;
    const child = { id: p.turn.id, rootTurnId: p.turn.rootTurnId };
    this.agentTurn.set(thread, child);
    void this.rootOf(thread).then((root) => {
      if (this.agentTurn.get(thread) !== child) return;
      if (root && this.turns.has(root)) this.adopt(thread, root);
      else this.stopAgent(thread);
    });
  }

  private setTurnId(turn: ActiveTurn, id?: string) {
    if (!id || turn.turnId) return;
    turn.turnId = id;
    // A child can announce itself before turn/start returns.
    for (const thread of turn.agents) {
      const child = this.agentTurn.get(thread);
      if (child?.rootTurnId && child.rootTurnId !== id) {
        turn.agents.delete(thread);
        this.stopAgent(thread);
      }
    }
  }

  private adopt(thread: string, root: string) {
    const turn = this.turns.get(root);
    const child = this.agentTurn.get(thread);
    if (!turn || child?.stopped) return;
    if (child?.rootTurnId && turn.turnId && child.rootTurnId !== turn.turnId) {
      turn.agents.delete(thread);
      return this.stopAgent(thread);
    }
    this.agentRoot.set(thread, root);
    turn.agents.add(thread);
  }

  /** The running Twinmind turn's thread a thread descends from, if any. */
  private async rootOf(thread: string): Promise<string | null> {
    let id: string | null = thread;
    for (let depth = 0; id && depth < 10; depth++) {
      if (this.turns.has(id)) return id;
      const known = this.agentRoot.get(id);
      if (known && this.turns.has(known)) return known;
      if (!this.parentOf.has(id)) {
        const r = await this.rpc?.call("thread/read", { threadId: id, includeTurns: false }, 10_000).catch(() => null);
        this.parentOf.set(id, r?.thread?.parentThreadId ?? null);
      }
      id = this.parentOf.get(id) ?? null;
    }
    return null;
  }

  private stopAgent(thread: string) {
    this.agentRoot.delete(thread);
    const child = this.agentTurn.get(thread);
    // Without a running turn there is nothing to stop; if it starts one later, trackAgents
    // finds no running Twinmind turn above it and stops that.
    if (!child || child.stopped) return;
    child.stopped = true;
    void this.rpc?.call("turn/interrupt", { threadId: thread, turnId: child.id }, 10_000).catch(() => {});
  }

  /** Stop every sub-agent of a Twinmind turn that has ended. */
  private stopAgentsOf(turn: ActiveTurn) {
    for (const id of turn.agents) {
      this.stopAgent(id);
      // Its card would otherwise end up "completed" with the reply.
      const card = turn.parts.get(`agent:${id}`);
      if (card?.state === "running") {
        const stopped: ToolPart = { ...card, state: "error", output: "Stopped: the reply it belonged to ended." };
        turn.parts.set(card.id, stopped);
        turn.ctx.emit({ type: "part", part: stopped });
      }
    }
    turn.agents.clear();
  }

  private async onRequest(req: ServerRequestMsg) {
    const rpc = this.rpc!;
    const p = req.params ?? {};
    // A sub-agent's request is shown in the chat of the turn it belongs to.
    const thread: string | undefined = p.threadId ?? p.conversationId;
    if (!thread) return this.declineUnknown(req);
    const isRoot = this.turns.has(thread);
    const child = isRoot ? undefined : this.agentTurn.get(thread);
    if (!isRoot && !child) return this.declineUnknown(req);
    const root = isRoot ? thread : await this.rootOf(thread);
    const turn = root ? this.turns.get(root) : undefined;
    if (!root || !turn) return this.declineUnknown(req);
    const active = () =>
      this.turns.get(root) === turn && !turn.ctx.signal?.aborted &&
      (!child || (!child.stopped && this.agentTurn.get(thread) === child && (!child.rootTurnId || child.rootTurnId === turn.turnId))) &&
      (p.turnId == null || p.turnId === (child?.id ?? turn.turnId));
    if (!active()) return this.declineUnknown(req);
    const ask = async (kind: "command" | "file", title: string, input: unknown, reason?: string) => {
      // One command can raise several approvals (approvalId); each needs its own card.
      const base = p.itemId ?? p.callId ?? randomUUID();
      const toolPartId = p.approvalId ? `${base}:${p.approvalId}` : base;
      const existing = turn.parts.get(toolPartId);
      const decision = await turn.ctx.requestApproval({
        toolPartId,
        name: kind === "command" ? "shell" : "apply_patch",
        kind,
        title: existing?.title ?? title,
        input: existing?.input ?? input,
        reason: reason ?? undefined,
      });
      return decision;
    };
    try {
      switch (req.method) {
        case "item/commandExecution/requestApproval": {
          const d = await ask("command", truncate(p.command ?? "command", 160), { command: p.command, cwd: p.cwd }, p.reason);
          if (!active()) return this.declineUnknown(req);
          return rpc.respond(req.id, { decision: d === "allow" ? "accept" : d === "allow-session" ? "acceptForSession" : "decline" });
        }
        case "item/fileChange/requestApproval": {
          const d = await ask("file", "Apply file changes", undefined, p.reason ?? (p.grantRoot ? `Write access to ${p.grantRoot}` : undefined));
          if (!active()) return this.declineUnknown(req);
          return rpc.respond(req.id, { decision: d === "allow" ? "accept" : d === "allow-session" ? "acceptForSession" : "decline" });
        }
        case "item/permissions/requestApproval": {
          const d = await ask("command", "Extra permissions", p.permissions, p.reason);
          if (!active()) return this.declineUnknown(req);
          if (d === "deny") return rpc.respond(req.id, { permissions: {}, scope: "turn" });
          const granted: any = {};
          if (p.permissions?.network) granted.network = p.permissions.network;
          if (p.permissions?.fileSystem) granted.fileSystem = p.permissions.fileSystem;
          return rpc.respond(req.id, { permissions: granted, scope: d === "allow-session" ? "session" : "turn" });
        }
        case "execCommandApproval": {
          const cmd = Array.isArray(p.command) ? p.command.join(" ") : String(p.command ?? "command");
          const d = await ask("command", truncate(cmd, 160), { command: cmd }, p.reason);
          if (!active()) return this.declineUnknown(req);
          return rpc.respond(req.id, { decision: d === "allow" ? "approved" : d === "allow-session" ? "approved_for_session" : { denied: { rejection: "The user declined." } } });
        }
        case "mcpServer/elicitation/request": {
          if (p.serverName !== HA_MCP_SERVER) return this.declineUnknown(req);
          if (MODES.find((m) => m.id === turn.ctx.mode)?.reviewer === "auto_review") {
            const decision = await turn.ctx.requestApproval?.({
              toolPartId: randomUUID(),
              name: HA_MCP_SERVER,
              kind: "ha",
              title: truncate(p.message || "Home Assistant", 160),
              input: p.message,
              reason: "Codex's automatic reviewer needs your approval for this action.",
            });
            if (decision !== "allow" && decision !== "allow-session") return this.declineUnknown(req);
          }
          if (!active()) return this.declineUnknown(req);
          return rpc.respond(req.id, { action: "accept", content: {}, _meta: null });
        }
        case "item/tool/requestUserInput": {
          const qs: any[] = Array.isArray(p.questions) ? p.questions : [];
          const visible = qs.filter((q) => !q.isSecret);
          if (visible.length !== qs.length) {
            turn.ctx.emit({ type: "part", part: { type: "notice", id: randomUUID(), level: "warning", text: "Skipped a question asking for a secret." } });
          }
          if (!visible.length) return rpc.respond(req.id, { answers: {} });
          const answers = await turn.ctx.requestInput({
            partId: `${p.itemId ?? randomUUID()}:q`,
            questions: visible.map((q) => ({
              id: String(q.id),
              header: String(q.header ?? ""),
              question: String(q.question ?? ""),
              options: Array.isArray(q.options) ? q.options.map((o: any) => ({ label: String(o.label ?? ""), description: o.description })) : [],
              multiSelect: false,
              allowOther: !!q.isOther || !q.options?.length,
            })),
          });
          if (!active()) return this.declineUnknown(req);
          const out: Record<string, { answers: string[] }> = {};
          for (const [k, v] of Object.entries(answers ?? {})) out[k] = { answers: v };
          return rpc.respond(req.id, { answers: out });
        }
        case "applyPatchApproval": {
          const d = await ask("file", "Apply file changes", p.fileChanges, p.reason);
          if (!active()) return this.declineUnknown(req);
          return rpc.respond(req.id, { decision: d === "allow" ? "approved" : d === "allow-session" ? "approved_for_session" : { denied: { rejection: "The user declined." } } });
        }
        default:
          return this.declineUnknown(req);
      }
    } catch (e: any) {
      if (req.method === "mcpServer/elicitation/request") return this.declineUnknown(req);
      rpc.respondError(req.id, e?.message ?? "Failed");
    }
  }

  private declineUnknown(req: ServerRequestMsg) {
    const rpc = this.rpc!;
    switch (req.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        return rpc.respond(req.id, { decision: "decline" });
      case "item/permissions/requestApproval":
        return rpc.respond(req.id, { permissions: {}, scope: "turn" });
      case "mcpServer/elicitation/request":
        return rpc.respond(req.id, { action: "decline", content: null, _meta: null });
      case "item/tool/requestUserInput":
        return rpc.respond(req.id, { answers: {} });
      case "execCommandApproval":
      case "applyPatchApproval":
        return rpc.respond(req.id, { decision: "abort" });
      default:
        return rpc.respondError(req.id, `Twinmind does not support ${req.method}`);
    }
  }

  async listNative(): Promise<NativeSession[]> {
    const r = await this.client().call("thread/list", { limit: 50, cwd: this.opts.cwd });
    return (r?.data ?? []).map((t: any) => ({
      id: t.id,
      title: t.name || t.preview || "Codex thread",
      updatedAt: (t.updatedAt ?? t.createdAt ?? 0) * (t.updatedAt > 1e12 ? 1 : 1000),
      cwd: t.cwd,
    }));
  }

  async readNative(id: string): Promise<ChatMessage[]> {
    const r = await this.client().call("thread/read", { threadId: id, includeTurns: true });
    const out: ChatMessage[] = [];
    for (const turn of r?.thread?.turns ?? []) {
      let assistant: ChatMessage | null = null;
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") {
          const text = (item.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
          if (text.trim())
            out.push({ id: item.id, role: "user", provider: "codex", createdAt: Date.now(), parts: [{ type: "text", id: randomUUID(), text }] });
          continue;
        }
        const part: Part | null =
          item.type === "agentMessage" && item.text ? { type: "text", id: item.id, text: item.text } : this.toolFromItem(item);
        if (!part) continue;
        if (!assistant) {
          assistant = { id: randomUUID(), role: "assistant", provider: "codex", createdAt: Date.now(), parts: [], status: "completed" };
          out.push(assistant);
        }
        assistant.parts.push(part);
      }
    }
    return out;
  }

  async dispose(): Promise<void> {
    await this.rpc?.stop();
  }
}
