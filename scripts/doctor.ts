/**
 * 環境診断。
 *
 * 「動かない」ときの切り分けを機械的にやるためのスクリプト。
 * とくに認証は、エラーメッセージだけでは原因が分かりにくいので先に確認する。
 *
 * 実行: npm run doctor
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { WORKSPACE_ROOT, MODEL_MAIN, PROJECT_ROOT } from "../src/config.js";

type Status = "ok" | "warn" | "ng";
const marks: Record<Status, string> = { ok: "[ OK ]", warn: "[WARN]", ng: "[ NG ]" };
const results: { status: Status; label: string; detail: string }[] = [];

function check(label: string, fn: () => { status: Status; detail: string }): void {
  try {
    const r = fn();
    results.push({ label, ...r });
  } catch (err) {
    results.push({
      label,
      status: "ng",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- 1. Node.js ------------------------------------------------------------
check("Node.js", () => {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 20
    ? { status: "ok", detail: `v${process.versions.node}` }
    : { status: "ng", detail: `v${process.versions.node} (v20 以上が必要)` };
});

// --- 2. 依存パッケージ -----------------------------------------------------
check("Claude Agent SDK", () => {
  const p = path.join(PROJECT_ROOT, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json");
  if (!fs.existsSync(p)) return { status: "ng", detail: "未インストール。npm install を実行してください" };
  const pkg = JSON.parse(fs.readFileSync(p, "utf-8")) as { version: string };
  return { status: "ok", detail: `v${pkg.version}` };
});

// --- 3. claude CLI ---------------------------------------------------------
check("claude CLI", () => {
  try {
    const out = execFileSync("claude", ["--version"], {
      encoding: "utf-8",
      shell: true,
      timeout: 30_000,
    }).trim();
    return { status: "ok", detail: out };
  } catch {
    return {
      status: "ng",
      detail: "見つかりません。npm i -g @anthropic-ai/claude-code でインストールしてください",
    };
  }
});

// --- 4. 認証 ---------------------------------------------------------------
check("認証", () => {
  if (process.env.ANTHROPIC_API_KEY) {
    return { status: "ok", detail: "ANTHROPIC_API_KEY が設定されています(従量課金)" };
  }

  // claude CLI のサブスク認証を実際に1回呼んで確かめる。
  // 資格情報ファイルの有無だけでは「ログイン済み」と判断できない
  try {
    const out = execFileSync(
      "claude",
      ["-p", "OK とだけ返して", "--model", "claude-haiku-4-5"],
      { encoding: "utf-8", shell: true, timeout: 120_000 },
    );
    if (/not logged in/i.test(out)) {
      return {
        status: "ng",
        detail: "claude CLI が未ログインです。ターミナルで claude を起動し /login を実行してください",
      };
    }
    return { status: "ok", detail: `claude CLI のログイン認証で疎通しました (応答: ${out.trim().slice(0, 40)})` };
  } catch (err) {
    // execFileSync は失敗時に例外を投げる。CLI が出したメッセージは
    // err.message ではなく err.stdout / err.stderr に入るので、そちらも見る
    const e = err as { message?: string; stdout?: Buffer | string; stderr?: Buffer | string };
    const msg = [e.message, e.stdout?.toString(), e.stderr?.toString()]
      .filter(Boolean)
      .join(" | ");
    if (/not logged in|\/login/i.test(msg)) {
      return {
        status: "ng",
        detail:
          "claude CLI が未ログインです。ターミナルで claude を起動し /login を実行してください",
      };
    }
    return { status: "ng", detail: `認証確認に失敗: ${msg.slice(0, 300)}` };
  }
});

// --- 5. 作業フォルダとサンプルデータ ---------------------------------------
check("作業フォルダ", () => {
  if (!fs.existsSync(WORKSPACE_ROOT)) {
    return { status: "ng", detail: `${WORKSPACE_ROOT} がありません。npm run setup:data を実行してください` };
  }
  const inbox = path.join(WORKSPACE_ROOT, "受信データ");
  if (!fs.existsSync(inbox)) {
    return { status: "warn", detail: "サンプルデータ未生成。npm run setup:data を実行してください" };
  }
  const files = fs.readdirSync(inbox);
  return { status: "ok", detail: `${WORKSPACE_ROOT} (受信データ ${files.length}件)` };
});

// --- 6. 文字コード対応(full-icu) ------------------------------------------
check("Shift_JIS デコード", () => {
  try {
    new TextDecoder("shift_jis");
    return { status: "ok", detail: "TextDecoder('shift_jis') が利用可能" };
  } catch {
    return {
      status: "ng",
      detail: "この Node.js は full-icu を含んでいません。Shift_JIS の CSV が読めません",
    };
  }
});

// --- 出力 -------------------------------------------------------------------
console.log("=== ai-agent-lab 環境診断 ===");
console.log(`OS      : ${os.type()} ${os.release()}`);
console.log(`モデル  : ${MODEL_MAIN}`);
console.log("");
for (const r of results) {
  console.log(`${marks[r.status]} ${r.label.padEnd(20, " ")} ${r.detail}`);
}
console.log("");

const ng = results.filter((r) => r.status === "ng");
if (ng.length === 0) {
  console.log("問題は見つかりませんでした。npm run step1 から始めてください。");
  process.exit(0);
}
console.log(`${ng.length}件の問題があります。上の [ NG ] の指示に従って解消してください。`);
process.exit(1);
