/**
 * フック(hooks): エージェントの実行過程に割り込むコールバック。
 *
 * 権限の評価順は次のとおりで、フックは最初に呼ばれる:
 *   フック -> deny ルール -> ask ルール -> permissionMode -> allow ルール -> canUseTool
 *
 * つまり「allowedTools で自動承認したツールでも、フックだけは必ず通る」。
 * 例外なく全ツール呼び出しに効かせたい検査は、canUseTool ではなくフックに置く。
 * これは公式ドキュメントにも明記されている重要な性質。
 */
import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  PreToolUseHookInput,
  PostToolUseHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import { appendAudit, truncateForLog } from "../lib/audit.js";
import { isInsideWorkspace } from "../lib/workspace.js";
import { colors as C } from "../lib/stream-view.js";

/** ツール入力のうち、パスとして扱われる引数名 */
const PATH_ARG_NAMES = ["file", "from", "to", "dir", "path", "file_path"] as const;

/**
 * PreToolUse: すべてのツール呼び出しの直前に走る。
 *
 * ここでは2つのことをする:
 *   1. 監査ログに「何を呼ぼうとしたか」を残す
 *   2. パス引数がワークスペース外を指していたら deny する(多層防御)
 *
 * ツール側(office-tools.ts)でも同じ検証をしているが、
 * 検証を1か所に頼らないのがサンドボックス設計の基本。
 * フック側で止めれば、ツールの実装漏れがあっても手前で落ちる。
 */
export const auditAndGuardPreToolUse: HookCallback = async (input, toolUseID) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const pre = input as PreToolUseHookInput;
  const toolInput = (pre.tool_input ?? {}) as Record<string, unknown>;

  // --- 1. パス引数の検査 ---
  for (const key of PATH_ARG_NAMES) {
    const value = toolInput[key];
    if (typeof value !== "string" || value === "") continue;
    if (!isInsideWorkspace(value)) {
      const reason = `引数 ${key}="${value}" が作業フォルダの外を指しています`;
      appendAudit({
        sessionId: pre.session_id,
        kind: "hook.deny",
        tool: pre.tool_name,
        decision: "deny",
        detail: { reason, toolUseID },
      });
      console.log(`${C.red}  [フック] 拒否: ${pre.tool_name} — ${reason}${C.reset}`);
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            `${reason}。作業フォルダからの相対パスで指定し直してください。`,
        },
      };
    }
  }

  // --- 2. 監査ログ ---
  appendAudit({
    sessionId: pre.session_id,
    kind: "tool.call",
    tool: pre.tool_name,
    detail: { toolUseID, input: truncateForLog(toolInput) },
  });

  // 空オブジェクトを返す = 判断しない(後続の評価に委ねる)。
  // ここで permissionDecision: "allow" を返すと deny/ask ルールは飛ばせないが、
  // 「フックが許可した」という状態になってしまうので、素通しは {} が正しい。
  return {};
};

/** PostToolUse: ツールの実行結果を監査ログに残す */
export const auditPostToolUse: HookCallback = async (input, toolUseID) => {
  if (input.hook_event_name !== "PostToolUse") return {};
  const post = input as PostToolUseHookInput;

  appendAudit({
    sessionId: post.session_id,
    kind: "tool.result",
    tool: post.tool_name,
    detail: {
      toolUseID,
      durationMs: post.duration_ms,
      response: truncateForLog(post.tool_response, 400),
    },
  });
  return {};
};

/** セッションの開始・終了を記録する */
export const auditSessionStart: HookCallback = async (input) => {
  appendAudit({ sessionId: input.session_id, kind: "session.start", detail: { cwd: input.cwd } });
  return {};
};

export const auditSessionEnd: HookCallback = async (input) => {
  appendAudit({ sessionId: input.session_id, kind: "session.end" });
  return {};
};

/**
 * query() の options.hooks にそのまま渡せる形を組み立てる。
 *
 * matcher を省略すると、そのイベントの全発生で呼ばれる。
 * 特定ツールだけに効かせたいときは matcher: "mcp__office__move_file" のように書く。
 */
export function buildGuardrailHooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    // matcher なし = 全ツール。監査は漏れがあっては意味がないので全部拾う
    PreToolUse: [{ hooks: [auditAndGuardPreToolUse] }],
    PostToolUse: [{ hooks: [auditPostToolUse] }],
    SessionStart: [{ hooks: [auditSessionStart] }],
    SessionEnd: [{ hooks: [auditSessionEnd] }],
  };
}
