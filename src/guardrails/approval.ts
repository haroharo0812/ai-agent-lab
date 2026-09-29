/**
 * 承認ゲート(human-in-the-loop)。
 *
 * canUseTool は「どの評価段階でも決着がつかなかった呼び出し」の最後に呼ばれる。
 * 逆に言うと、allowedTools で自動承認したツールはここに来ない。
 * だから「読み取りは allowedTools で自動承認、書き込みは allowedTools に載せない」
 * という置き方をすると、書き込みだけが人間に回ってくる形になる。
 *
 * 返す値は2種類だけ:
 *   { behavior: "allow", updatedInput? }  … 実行する(引数の書き換えも可能)
 *   { behavior: "deny", message }          … 実行しない。message は Claude が読む
 */
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { appendAudit, truncateForLog } from "../lib/audit.js";
import { colors as C } from "../lib/stream-view.js";

export interface ApprovalOptions {
  /**
   * 対話せずに自動で決める。CI や無人実行向け。
   * "allow" は全部通す(危険)、"deny" は全部止める。
   */
  auto?: "allow" | "deny";
  /** 承認内容を表示するときの説明文を差し替える */
  describe?: (toolName: string, input: Record<string, unknown>) => string;
}

/** ツールごとの、人間向けの説明 */
function defaultDescribe(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case "mcp__office__write_report":
      return `レポートを書き出します\n    ファイル : ${input["file"]}.md / .html\n    タイトル : ${input["title"]}\n    本文     : ${String(
        input["body_markdown"] ?? "",
      ).slice(0, 200)}${String(input["body_markdown"] ?? "").length > 200 ? "…" : ""}`;
    case "mcp__office__move_file":
      return `ファイルを移動します\n    移動元 : ${input["from"]}\n    移動先 : ${input["to"]}`;
    default:
      return `${toolName} を実行します\n    引数 : ${JSON.stringify(truncateForLog(input, 200))}`;
  }
}

/**
 * ターミナルで y/n を尋ねる canUseTool を作る。
 *
 * 注意: query() の実行中は標準入力を SDK と取り合わない。
 * SDK は文字列プロンプト形式では stdin を使わないので、ここで readline を開いてよい。
 */
export function createApprovalGate(options: ApprovalOptions = {}): CanUseTool {
  const describe = options.describe ?? defaultDescribe;

  return async (toolName, input, { signal }): Promise<PermissionResult> => {
    // --- 無人モード ---
    if (options.auto) {
      const allowed = options.auto === "allow";
      appendAudit({
        kind: "permission",
        tool: toolName,
        decision: allowed ? "auto-allow" : "auto-deny",
        detail: truncateForLog(input),
      });
      return allowed
        ? { behavior: "allow", updatedInput: input }
        : {
            behavior: "deny",
            message:
              "無人モードのため、副作用のある操作は実行できません。実行内容を報告するだけにしてください。",
          };
    }

    // --- 対話モード ---
    // 標準入力が端末でない(パイプ実行・CI・バックグラウンド起動)場合は、
    // 質問しても答えが返らない。ここで例外を投げると SDK 側が原因不明の
    // 拒否として処理してしまい、ログから理由が追えなくなる。
    // 「聞けないときは拒否する(fail closed)」を明示的に実装する。
    if (!stdin.isTTY) {
      appendAudit({
        kind: "permission",
        tool: toolName,
        decision: "no-tty-deny",
        detail: truncateForLog(input),
      });
      console.log(
        `${C.red}[承認] 標準入力が端末ではないため確認できません。拒否します: ${toolName}${C.reset}`,
      );
      return {
        behavior: "deny",
        message:
          "対話で承認を得られない環境で実行されているため、この操作は実行できません。" +
          "副作用のある操作は行わず、結果を文章で報告してください。" +
          "(実行者向け: --auto-allow を付けるか、端末から直接実行してください)",
      };
    }

    console.log("");
    console.log(`${C.yellow}${C.bold}┌─ 承認が必要です ──────────────────────────────${C.reset}`);
    console.log(`${C.yellow}│${C.reset} ${describe(toolName, input).split("\n").join(`\n${C.yellow}│${C.reset} `)}`);
    console.log(`${C.yellow}└───────────────────────────────────────────────${C.reset}`);

    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      let answer: string;
      try {
        answer = (
          await rl.question(`${C.bold}実行してよいですか? [y=実行 / n=拒否] > ${C.reset}`, {
            signal,
          })
        )
          .trim()
          .toLowerCase();
      } catch (err) {
        // 入力が閉じた / 中断された場合も fail closed にする。
        // ここで例外を外へ投げると、拒否理由が Claude にも監査ログにも残らない
        appendAudit({
          kind: "permission",
          tool: toolName,
          decision: "input-error-deny",
          detail: { error: err instanceof Error ? err.message : String(err) },
        });
        console.log(`${C.red}[承認] 入力を取得できませんでした。拒否します${C.reset}`);
        return {
          behavior: "deny",
          message:
            "承認の入力を取得できなかったため、この操作は実行できません。" +
            "副作用のある操作は行わず、結果を文章で報告してください。",
        };
      }

      const allowed = answer === "y" || answer === "yes";
      appendAudit({
        kind: "permission",
        tool: toolName,
        decision: allowed ? "user-allow" : "user-deny",
        detail: truncateForLog(input),
      });

      if (allowed) {
        console.log(`${C.green}承認しました${C.reset}\n`);
        // updatedInput を返すと引数を差し替えられる。
        // 例: 出力先を強制的に reports/ 配下に寄せる、など。
        return { behavior: "allow", updatedInput: input };
      }

      console.log(`${C.red}拒否しました${C.reset}\n`);
      return {
        behavior: "deny",
        // このメッセージは Claude が読む。「なぜ駄目か」「次にどうするか」を書くと
        // 同じ操作を繰り返さずに別の手を考えてくれる。
        message:
          "利用者がこの操作を承認しませんでした。ファイルへの書き込みは行わず、" +
          "結果を文章で報告するだけにしてください。同じ操作を再試行しないでください。",
      };
    } finally {
      rl.close();
    }
  };
}
