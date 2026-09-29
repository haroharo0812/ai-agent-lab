/**
 * エージェントの実行過程をターミナルに見やすく流すための表示係。
 *
 * query() は AsyncGenerator で SDKMessage を次々に吐く。
 * 学習目的では「何が流れてくるか」を隠さず見えるようにしておく方がよいので、
 * 主要なメッセージ種別をそれぞれ拾って整形する。
 */

/** ANSI カラー(Windows Terminal / PowerShell 7 で表示できる) */
const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
};

export interface RunSummary {
  /** 最終的な回答テキスト */
  result: string;
  /** 使ったツール名の呼び出し順 */
  toolCalls: string[];
  /** 実行時間(ms) */
  durationMs: number;
  /** 概算コスト(USD)。SDK が返した場合のみ */
  costUsd?: number;
  /** 異常終了したか */
  isError: boolean;
}

function short(value: unknown, max = 120): string {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (s === undefined) return "";
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/**
 * query() が返すメッセージ列を消費しながら表示し、最後に要約を返す。
 *
 * @param stream query({...}) の戻り値(AsyncIterable)
 * @param opts.verbose true なら思考テキストやツール結果も出す
 */
export async function renderStream(
  stream: AsyncIterable<any>,
  opts: { verbose?: boolean } = {},
): Promise<RunSummary> {
  const started = Date.now();
  const toolCalls: string[] = [];
  let result = "";
  let costUsd: number | undefined;
  let isError = false;

  for await (const message of stream) {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          console.log(
            `${C.gray}--- セッション開始 model=${message.model ?? "?"} tools=${
              Array.isArray(message.tools) ? message.tools.length : "?"
            } ---${C.reset}`,
          );
        }
        break;

      case "assistant": {
        // 1回の assistant ターンに、テキストと tool_use が混ざって入る
        for (const block of message.message?.content ?? []) {
          if (block.type === "text" && block.text.trim() !== "") {
            console.log(`${C.cyan}[Claude]${C.reset} ${block.text.trim()}`);
          } else if (block.type === "tool_use") {
            toolCalls.push(block.name);
            console.log(
              `${C.yellow}  -> ツール呼び出し${C.reset} ${C.bold}${block.name}${C.reset} ${C.dim}${short(
                block.input,
              )}${C.reset}`,
            );
          } else if (block.type === "thinking" && opts.verbose && block.thinking) {
            console.log(`${C.magenta}  [思考]${C.reset} ${C.dim}${short(block.thinking, 300)}${C.reset}`);
          }
        }
        break;
      }

      case "user": {
        // ツールの実行結果はこの形で返ってくる
        if (!opts.verbose) break;
        for (const block of message.message?.content ?? []) {
          if (block.type === "tool_result") {
            const text = Array.isArray(block.content)
              ? block.content.map((c: any) => c.text ?? "").join("")
              : String(block.content ?? "");
            const mark = block.is_error ? `${C.red}[失敗]` : `${C.green}[結果]`;
            console.log(`${mark}${C.reset} ${C.dim}${short(text, 240)}${C.reset}`);
          }
        }
        break;
      }

      case "result": {
        isError = message.subtype !== "success";
        result = message.result ?? "";
        costUsd = message.total_cost_usd;
        break;
      }

      default:
        if (opts.verbose) {
          console.log(`${C.gray}  (${message.type})${C.reset}`);
        }
    }
  }

  const durationMs = Date.now() - started;
  return { result, toolCalls, durationMs, isError, ...(costUsd !== undefined ? { costUsd } : {}) };
}

/** 実行結果の要約を表示する */
export function printSummary(summary: RunSummary): void {
  console.log("");
  console.log(`${C.bold}================ 最終回答 ================${C.reset}`);
  console.log(summary.result || "(回答なし)");
  console.log(`${C.bold}==========================================${C.reset}`);

  const counts = new Map<string, number>();
  for (const t of summary.toolCalls) counts.set(t, (counts.get(t) ?? 0) + 1);
  const breakdown =
    counts.size === 0
      ? "なし"
      : [...counts.entries()].map(([name, n]) => `${name}×${n}`).join(", ");

  console.log(
    `${C.gray}ツール呼び出し: ${summary.toolCalls.length}回 (${breakdown})${C.reset}`,
  );
  console.log(
    `${C.gray}所要時間: ${(summary.durationMs / 1000).toFixed(1)}秒${
      summary.costUsd !== undefined ? ` / 概算コスト: $${summary.costUsd.toFixed(4)}` : ""
    }${C.reset}`,
  );
  if (summary.isError) {
    console.log(`${C.red}異常終了しました${C.reset}`);
  }
}

/**
 * SDK が出す想定内の警告を抑える。
 *
 * CLAUDE_SDK_CAN_USE_TOOL_SHADOWED は
 * 「allowedTools に素の名前を並べたので、そのツールは canUseTool に届かない」
 * という注意喚起。本プロジェクトは読み取りツールを自動承認し、
 * 書き込みツールだけを canUseTool に回す設計なので、これは意図どおり。
 * 全ツールに効かせたい検査はフック側に置いてある(guardrails/hooks.ts)。
 *
 * 注意: 抑止してよいのは「意図を理解した警告」だけ。
 * それ以外の警告はそのまま出す。
 */
export function suppressExpectedSdkWarnings(): void {
  // Node の既定ハンドラを外さないと、抑止したい警告もそのまま stderr に出てしまう
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    const code = (warning as NodeJS.ErrnoException).code;
    if (code === "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") return; // 想定内なので出さない
    console.warn(`${C.yellow}[warning] ${warning.name}: ${warning.message}${C.reset}`);
  });
}

export { C as colors };
