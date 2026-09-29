/**
 * ステップ3: ガードレールを付ける
 * ---------------------------------------------------------------------------
 * 実行: npm run step3            (承認を対話で聞く)
 *       npm run step3 -- --auto-deny   (無人モード: 書き込みを全部拒否して挙動を見る)
 *
 * 学ぶこと:
 *   - フックは全ツール呼び出しの手前を必ず通ること(監査と強制検査の置き場所)
 *   - canUseTool は「決着がつかなかった呼び出し」だけに来ること
 *   - 読み取りを allowedTools に載せ、書き込みを載せないだけで
 *     「読むのは自動、書くのは承認」という運用形が作れること
 *   - 拒否したときに Claude がどう振る舞うか(メッセージの書き方が効く)
 *
 * step2 との差分は options の4項目だけ:
 *   hooks / canUseTool / allowedTools(読み取りのみ) / permissionMode("default")
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { MODEL_MAIN, WORKSPACE_ROOT, MAX_TURNS } from "./config.js";
import { officeServer, READ_ONLY_TOOLS } from "./tools/office-tools.js";
import { buildGuardrailHooks } from "./guardrails/hooks.js";
import { createApprovalGate } from "./guardrails/approval.js";
import { renderStream, printSummary, suppressExpectedSdkWarnings } from "./lib/stream-view.js";
import { getAuditLogPath, readAudit } from "./lib/audit.js";

const PROMPT = `2026年8月の請求データを集計し、未入金レポートを作成してください。

手順:
1. 受信データフォルダの中身を確認する
2. 2026年8月の請求明細を特定する
3. 部門別・取引先別に、未入金(入金状況が「入金済」以外)の件数と合計金額を集計する
4. 結果を reports/2026-08_未入金レポート として書き出す

レポートには次を含めてください。
- 未入金の全体サマリ(件数・合計金額)
- 部門別の内訳(表)
- 取引先別の内訳(表)
- 気づいた点

金額は必ず aggregate_table の結果を使い、自分で計算しないでください。`;

async function main(): Promise<void> {
  suppressExpectedSdkWarnings();
  const autoDeny = process.argv.includes("--auto-deny");
  const autoAllow = process.argv.includes("--auto-allow");

  console.log("=== ステップ3: フック + 承認ゲート付きエージェント ===");
  console.log(`作業フォルダ: ${WORKSPACE_ROOT}`);
  console.log(`監査ログ    : ${getAuditLogPath()}`);
  console.log(
    `承認モード  : ${autoDeny ? "無人(全拒否)" : autoAllow ? "無人(全許可)" : "対話(y/n を聞く)"}\n`,
  );

  const stream = query({
    prompt: PROMPT,
    options: {
      model: MODEL_MAIN,
      cwd: WORKSPACE_ROOT,

      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: [
          "あなたは経理部門の業務アシスタントです。",
          "数値の集計は必ず aggregate_table ツールで行い、自分で暗算しないでください。",
          "ファイルへの書き込みは利用者の承認が必要です。拒否されたら再試行せず、",
          "結果を文章で報告してください。",
          "回答は日本語で書いてください。",
        ].join("\n"),
      },

      mcpServers: { office: officeServer },
      tools: [],

      // 読み取り専用ツールだけを自動承認する。
      // write_report / move_file はここに載せない -> canUseTool に回ってくる
      allowedTools: [...READ_ONLY_TOOLS],

      // "default" にすると、承認が必要な呼び出しが canUseTool に届く。
      // "dontAsk" だと canUseTool は呼ばれず即 deny になるので注意
      permissionMode: "default",

      // フックは全ツール呼び出しの手前を必ず通る = 監査と強制検査の置き場所
      hooks: buildGuardrailHooks(),

      // 決着がつかなかった呼び出しの最終判断
      canUseTool: createApprovalGate(
        autoDeny ? { auto: "deny" } : autoAllow ? { auto: "allow" } : {},
      ),

      maxTurns: MAX_TURNS,
      settingSources: [],
    },
  });

  const summary = await renderStream(stream, { verbose: true });
  printSummary(summary);

  // --- 監査ログの確認 ---
  const events = readAudit();
  const calls = events.filter((e) => e.kind === "tool.call");
  const denials = events.filter((e) => e.decision?.includes("deny"));
  console.log("");
  console.log("--- 監査ログ ---");
  console.log(`  記録イベント数: ${events.length}`);
  console.log(`  ツール呼び出し: ${calls.length}`);
  console.log(`  拒否された操作: ${denials.length}`);
  console.log(`  ファイル: ${getAuditLogPath()}`);
}

main().catch((err) => {
  console.error("実行に失敗しました:", err);
  process.exit(1);
});
