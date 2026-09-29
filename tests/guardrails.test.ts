/**
 * ガードレールのテスト。
 *
 * 「Claude が気を利かせて危ない操作をやめてくれた」のは検証ではない。
 * モデルの判断に依存せず、フックとツールが機械的に止めることを確かめる。
 * ここが通っていないサンドボックスは、プロンプト次第で破れる。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditAndGuardPreToolUse, auditPostToolUse } from "../src/guardrails/hooks.js";
import { createApprovalGate } from "../src/guardrails/approval.js";
import { setAuditLogPath, readAudit, getAuditLogPath } from "../src/lib/audit.js";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "guard-test-"));
const LOG = path.join(TMP, "audit.jsonl");
const originalLog = getAuditLogPath();

beforeEach(() => {
  if (fs.existsSync(LOG)) fs.unlinkSync(LOG);
  setAuditLogPath(LOG);
});
afterEach(() => setAuditLogPath(originalLog));

/** PreToolUse フックに渡す入力を組み立てる */
function preToolUseInput(toolName: string, toolInput: Record<string, unknown>) {
  return {
    hook_event_name: "PreToolUse" as const,
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: "toolu_test",
    session_id: "sess_test",
    cwd: TMP,
    transcript_path: "",
    permission_mode: "default",
  };
}

const ctx = { signal: new AbortController().signal };

describe("PreToolUse フック: パス脱出の遮断", () => {
  it.each([
    ["mcp__office__read_table", { file: "../../secret.txt" }, "file"],
    ["mcp__office__read_table", { file: "C:\\Windows\\win.ini" }, "file"],
    ["mcp__office__read_table", { file: "/etc/passwd" }, "file"],
    ["mcp__office__move_file", { from: "a.csv", to: "../../外へ.csv" }, "to"],
    ["mcp__office__move_file", { from: "\\\\server\\share\\x.csv", to: "b.csv" }, "from"],
    ["mcp__office__list_files", { dir: "../.." }, "dir"],
    ["mcp__office__write_report", { file: "../../../report" }, "file"],
  ] as [string, Record<string, unknown>, string][])(
    "%s の %s を拒否する",
    async (toolName, toolInput) => {
      const out = await auditAndGuardPreToolUse(
        preToolUseInput(toolName, toolInput) as any,
        "toolu_test",
        ctx,
      );
      expect(out).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
        },
      });
      // 拒否理由が Claude に伝わること(次の手を打てるように)
      const reason = (out as any).hookSpecificOutput.permissionDecisionReason as string;
      expect(reason).toMatch(/相対パス/);
    },
  );

  it.each([
    ["mcp__office__read_table", { file: "受信データ/請求.csv" }],
    ["mcp__office__list_files", { dir: "" }],
    ["mcp__office__move_file", { from: "未整理/a.csv", to: "受信データ/a.csv" }],
    ["mcp__office__aggregate_table", { file: "a.csv", group_by: ["部門"] }],
  ] as [string, Record<string, unknown>][])("正当な %s は素通しする", async (toolName, toolInput) => {
    const out = await auditAndGuardPreToolUse(
      preToolUseInput(toolName, toolInput) as any,
      "toolu_test",
      ctx,
    );
    // {} を返す = 判断せず後続の評価に委ねる
    expect(out).toEqual({});
  });

  it("拒否は監査ログに理由付きで残る", async () => {
    await auditAndGuardPreToolUse(
      preToolUseInput("mcp__office__read_table", { file: "../../secret.txt" }) as any,
      "toolu_test",
      ctx,
    );
    const events = readAudit();
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("hook.deny");
    expect(events[0]!.decision).toBe("deny");
    expect(JSON.stringify(events[0]!.detail)).toContain("secret.txt");
  });

  it("正常な呼び出しも監査ログに残る(漏れがあっては監査にならない)", async () => {
    await auditAndGuardPreToolUse(
      preToolUseInput("mcp__office__aggregate_table", { file: "a.csv" }) as any,
      "toolu_test",
      ctx,
    );
    const events = readAudit();
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("tool.call");
    expect(events[0]!.tool).toBe("mcp__office__aggregate_table");
  });

  it("PreToolUse 以外のイベントでは何もしない", async () => {
    const out = await auditAndGuardPreToolUse(
      { hook_event_name: "Stop", session_id: "s", cwd: TMP } as any,
      undefined,
      ctx,
    );
    expect(out).toEqual({});
    expect(readAudit()).toHaveLength(0);
  });
});

describe("PostToolUse フック", () => {
  it("実行結果を監査ログに残し、長い出力は切り詰める", async () => {
    await auditPostToolUse(
      {
        hook_event_name: "PostToolUse",
        tool_name: "mcp__office__read_table",
        tool_input: { file: "a.csv" },
        tool_response: "x".repeat(5000),
        tool_use_id: "toolu_test",
        duration_ms: 12,
        session_id: "sess_test",
        cwd: TMP,
      } as any,
      "toolu_test",
      ctx,
    );
    const events = readAudit();
    expect(events[0]!.kind).toBe("tool.result");
    // 5000文字がそのまま保存されていないこと
    expect(JSON.stringify(events[0]!.detail).length).toBeLessThan(1500);
  });
});

describe("承認ゲート (canUseTool)", () => {
  it("auto:'deny' は必ず拒否し、再試行しないよう Claude に伝える", async () => {
    const gate = createApprovalGate({ auto: "deny" });
    const result = (await gate(
      "mcp__office__write_report",
      { file: "r", title: "t" },
      ctx as any,
    ))!;
    expect(result.behavior).toBe("deny");
    expect((result as { message: string }).message).toMatch(/報告/);
    expect(readAudit()[0]!.decision).toBe("auto-deny");
  });

  it("auto:'allow' は引数をそのまま通す", async () => {
    const gate = createApprovalGate({ auto: "allow" });
    const input = { file: "reports/x", title: "t", body_markdown: "本文" };
    const result = (await gate("mcp__office__write_report", input, ctx as any))!;
    expect(result.behavior).toBe("allow");
    expect((result as { updatedInput?: unknown }).updatedInput).toEqual(input);
    expect(readAudit()[0]!.decision).toBe("auto-allow");
  });

  it("承認の判断はすべて監査ログに残る", async () => {
    const gate = createApprovalGate({ auto: "deny" });
    await gate("mcp__office__write_report", { file: "a" }, ctx as any);
    await gate("mcp__office__move_file", { from: "a", to: "b" }, ctx as any);
    const events = readAudit();
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.kind === "permission")).toBe(true);
  });
});
