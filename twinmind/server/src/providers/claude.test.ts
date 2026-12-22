import { query } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { ClaudeProvider, THINKING, modelsFromSdk, sessionOnly } from "./claude.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

describe("Claude turns", () => {
  it.each([false, true])("skips a cancelled turn (already aborted: %s)", async (already) => {
    const provider = new ClaudeProvider({ cwd: "/config", bin: "/nonexistent" });
    const controller = new AbortController();
    if (already) controller.abort();
    const models = vi.spyOn(provider, "models").mockImplementation(async () => {
      controller.abort();
      return [];
    });
    vi.mocked(query).mockClear();
    expect(await provider.run({ signal: controller.signal } as any)).toEqual({ status: "interrupted" });
    expect(models).toHaveBeenCalledTimes(already ? 0 : 1);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([false, true])("limits unchecked approvals and reports context (handoff: %s)", async (hasHandoff) => {
    const provider = new ClaudeProvider({ cwd: "/config", bin: "/nonexistent" });
    vi.spyOn(provider, "models").mockResolvedValue([]);
    const events: any[] = [];
    let steer: any;
    vi.mocked(query).mockImplementationOnce(({ prompt, options }: any) => ({
      close() {},
      getContextUsage: () => hasHandoff ? new Promise(() => {}) : Promise.resolve({ rawMaxTokens: 200000 }),
      async *[Symbol.asyncIterator]() {
        expect(options).toMatchObject({
          strictMcpConfig: true, askWhenAutoModeCannotCheck: true,
          env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "1" },
        });
        const first = (await prompt.next()).value;
        expect(first.origin).toEqual(hasHandoff ? undefined : { kind: "human" });
        yield { type: "stream_event", user_message_uuid: first.uuid, event: { type: "message_start", message: { id: "m", usage: { input_tokens: 10 } } } };
        expect(await steer({ text: "more", attachments: [] })).toBe(true);
        const next = (await prompt.next()).value;
        expect(next.origin).toEqual({ kind: "human" });
        const decision = await options.canUseTool("Bash", {}, { autoModeUnchecked: true, suggestions: [{ type: "addRules" }] });
        expect(decision.behavior).toBe("allow");
        expect(decision).not.toHaveProperty("updatedPermissions");
        yield {
          type: "result", subtype: "success", user_message_uuid: next.uuid,
          modelUsage: { other: { contextWindow: 1000000 } }, permission_denials: [{ auto_mode_unchecked: "no_verdict" }],
        };
      },
    }) as any);
    await provider.run({
      cwd: "/config", mode: "auto", prompt: "hello", hasHandoff, attachments: [], signal: new AbortController().signal,
      emit: (e) => events.push(e), setSteer: (s) => { steer = s; },
      requestInput: async () => null,
      requestApproval: async (req) => {
        expect(req.reason).toContain("safety check did not run");
        return "allow-session";
      },
    });
    expect(events.find((e) => e.type === "part").part.level).toBe("warning");
    expect(events.at(-1).usage.contextWindow).toBe(hasHandoff ? 1000000 : 200000);
  });
});

describe("sessionOnly", () => {
  it("keeps 'Always' approvals in the session instead of settings files", () => {
    const out = sessionOnly([
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls:*" }], behavior: "allow", destination: "localSettings" },
      { type: "addRules", rules: [{ toolName: "Edit" }], behavior: "allow", destination: "projectSettings" },
    ]);
    expect(out?.map((s) => s.destination)).toEqual(["session", "session"]);
  });
});

describe("THINKING", () => {
  it("asks for readable thinking summaries", () => {
    // Without display, claude 2.1.318 requests thinking without its text: empty "Thinking" blocks.
    expect(THINKING).toEqual({ type: "adaptive", display: "summarized" });
  });
});

describe("modelsFromSdk", () => {
  const all = ["low", "medium", "high", "xhigh", "max"] as const;
  it("defaults Opus and Sonnet 5.6 to medium, including aliases and the Default row", () => {
    const base = { displayName: "", description: "", supportsEffort: true, supportedEffortLevels: [...all] };
    const out = modelsFromSdk([
      { ...base, value: "default", resolvedModel: "claude-opus-5-6" },
      { ...base, value: "sonnet", resolvedModel: "claude-sonnet-5-6" },
    ]);
    expect(out.map((m) => m.defaultEffort)).toEqual(["medium", "medium"]);
  });

  it("lists exact models, marks the one behind Claude Code's Default row, no Default entry", () => {
    const out = modelsFromSdk([
      { value: "default", resolvedModel: "claude-fable-5-2", displayName: "Default (recommended)", description: "Fable 5.2", supportsEffort: true, supportedEffortLevels: [...all] },
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Everyday", supportsEffort: true, supportedEffortLevels: [...all] },
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "Hardest tasks", supportsEffort: true, supportedEffortLevels: [...all] },
      // The same model again under its full id: listed once.
      { value: "claude-fable-5-2", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "" },
      { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "Old" },
    ]);
    expect(out.map((m) => [m.id, m.label, !!m.isDefault])).toEqual([
      ["opus", "Opus 5.5", false],
      ["fable", "Fable 5.2", true],
      ["claude-haiku-4-5", "Haiku 4.5", false],
    ]);
    expect(out[0].efforts?.map((e) => e.id)).toEqual([...all]);
    expect(out[0].defaultEffort).toBe("high");
    // No effort support: no thinking picker for that model.
    expect(out[2].efforts).toBeUndefined();
  });

  it("keeps the default model when only the Default row names it", () => {
    const out = modelsFromSdk([
      { value: "default", resolvedModel: "claude-x-1", displayName: "Default", description: "X 1", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
      { value: "sonnet", resolvedModel: "claude-sonnet-9", displayName: "Sonnet 9", description: "" },
    ]);
    expect(out[0]).toMatchObject({ id: "claude-x-1", label: "X 1", isDefault: true, defaultEffort: "high" });
  });
});
