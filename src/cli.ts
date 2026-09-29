/**
 * 完成版: 任意の指示を受け取る業務自動化エージェント CLI
 * ---------------------------------------------------------------------------
 * 実行例:
 *   npm run agent -- "2026年8月の未入金を部門別に集計してレポートにして"
 *   npm run agent -- --verbose "未整理フォルダのCSVを受信データへ移動して"
 *   npm run agent -- --auto-deny "8月の請求合計を教えて"
 *
 * step1〜4 で分けて見てきた要素を1本にまとめたもの。
 * 実務で使うならここを起点に、プロンプトとツールを自分の業務に差し替える。
 */
import { query, type AgentDefinition } from "@anthropic-ai/claude-agent-sdk";
import { MODEL_MAIN, MODEL_CHEAP, WORKSPACE_ROOT, MAX_TURNS } from "./config.js";
import { officeServer, READ_ONLY_TOOLS } from "./tools/office-tools.js";
import { buildGuardrailHooks } from "./guardrails/hooks.js";
import { createApprovalGate } from "./guardrails/approval.js";
import {
  renderStream,
  printSummary,
  suppressExpectedSdkWarnings,
  colors as C,
} from "./lib/stream-view.js";
import { getAuditLogPath } from "./lib/audit.js";

const SYSTEM_PROMPT = [
  "あなたは社内の業務ファイルを扱うアシスタントです。",
  "",
  "守ること:",
  "- 数値の集計は必ず aggregate_table ツールで行い、自分で暗算しない",
  "- ツールが返した数値をそのまま引用し、丸めたり言い換えたりしない",
  "- 作業フォルダの外のファイルには一切触らない",
  "- ファイルの書き込み・移動は利用者の承認が必要。拒否されたら再試行せず、結果を文章で報告する",
  "- 確認していないことを事実として書かない。分からないことは分からないと書く",
  "",
  "進め方:",
  "- まず list_files で状況を把握し、read_table で列名を確認してから集計する",
  "- 複数ファイルにまたがる調査は data-analyst サブエージェントに分担させてよい",
  "- 回答は日本語。表が使えるところは Markdown の表にする",
].join("\n");

const dataAnalyst: AgentDefinition = {
  description:
    "1つの表ファイル(CSV/Excel)を読み、指定された切り口で集計して数値だけを返す。" +
    "複数ファイルを横断する調査では、ファイルごとにこのエージェントを呼ぶ。書き込みはできない。",
  prompt: [
    "あなたは表データの集計担当です。",
    "指示されたファイルを aggregate_table で集計し、結果の数値のみを簡潔に返してください。",
    "集計は必ずツールで行い、自分で計算しないでください。",
    "考察や提案は不要です。使ったファイル名・対象行数・集計結果の表だけを返してください。",
  ].join("\n"),
  tools: [...READ_ONLY_TOOLS],
  model: MODEL_CHEAP,
};

function parseArgs(argv: string[]) {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const prompt = argv.filter((a) => !a.startsWith("--")).join(" ").trim();
  return {
    prompt,
    verbose: flags.has("--verbose") || flags.has("-v"),
    autoAllow: flags.has("--auto-allow"),
    autoDeny: flags.has("--auto-deny"),
    help: flags.has("--help") || flags.has("-h"),
  };
}

function printHelp(): void {
  console.log(`
業務自動化エージェント (Claude Agent SDK)

使い方:
  npm run agent -- [オプション] "<指示>"

オプション:
  --verbose, -v   ツールの戻り値まで表示する
  --auto-allow    書き込みを自動承認する(無人実行。内容を確認できないので注意)
  --auto-deny     書き込みを自動拒否する(調査だけさせたいとき)
  --help, -h      このヘルプ

例:
  npm run agent -- "2026年8月の未入金を部門別に集計してレポートにして"
  npm run agent -- -v "受信データにどんなファイルがあるか教えて"
  npm run agent -- --auto-deny "7月と8月の請求合計を比較して"

作業フォルダ: ${WORKSPACE_ROOT}
監査ログ    : ${getAuditLogPath()}
`);
}

async function main(): Promise<void> {
  suppressExpectedSdkWarnings();
  const args = parseArgs(process.argv.slice(2));

  if (args.help || args.prompt === "") {
    printHelp();
    process.exit(args.help ? 0 : 1);
  }

  console.log(`${C.bold}指示:${C.reset} ${args.prompt}`);
  console.log(
    `${C.gray}作業フォルダ: ${WORKSPACE_ROOT} / 承認: ${
      args.autoAllow ? "自動許可" : args.autoDeny ? "自動拒否" : "対話"
    }${C.reset}\n`,
  );

  const stream = query({
    prompt: args.prompt,
    options: {
      model: MODEL_MAIN,
      cwd: WORKSPACE_ROOT,
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT },

      mcpServers: { office: officeServer },
      agents: { "data-analyst": dataAnalyst },

      tools: ["Agent"],
      allowedTools: ["Agent", ...READ_ONLY_TOOLS],
      permissionMode: "default",

      // サブエージェントをフォアグラウンド実行にする。
      // 既定のバックグラウンド実行だと、子のツール承認が親セッションの UI に
      // 回されてしまい、SDK 経由では承認できずに拒否される(step4 のコメント参照)。
      // TypeScript SDK の env は環境変数を置き換えるので process.env を展開する。
      env: {
        ...process.env,
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      },

      hooks: buildGuardrailHooks(),
      canUseTool: createApprovalGate(
        args.autoAllow ? { auto: "allow" } : args.autoDeny ? { auto: "deny" } : {},
      ),

      maxTurns: MAX_TURNS,
      settingSources: [],
    },
  });

  const summary = await renderStream(stream, { verbose: args.verbose });
  printSummary(summary);
  process.exit(summary.isError ? 1 : 0);
}

main().catch((err) => {
  console.error("実行に失敗しました:", err);
  process.exit(1);
});
