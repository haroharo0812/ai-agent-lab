/**
 * プロジェクト全体で共有する設定。
 *
 * ここで「エージェントが触ってよい範囲(ワークスペース)」を1か所に固定する。
 * サンドボックスの境界をコードのあちこちに散らさないことが、
 * 後から権限を見直すときの前提になる。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * ESM では __dirname が存在しない(参照すると ReferenceError)。
 * import.meta.url から自分の位置を求めるのが定石。
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** プロジェクトのルート(= package.json のある場所) */
export const PROJECT_ROOT = path.resolve(HERE, "..");

/**
 * エージェントの作業領域。読み書きはすべてこの下に閉じ込める。
 * 環境変数 AGENT_WORKSPACE で差し替え可能(テストで一時ディレクトリを使うため)。
 */
export const WORKSPACE_ROOT = path.resolve(
  process.env.AGENT_WORKSPACE ?? path.join(PROJECT_ROOT, "workspace"),
);

/** 監査ログの出力先(JSON Lines) */
export const AUDIT_LOG_PATH = path.join(
  WORKSPACE_ROOT,
  ".audit",
  "agent-audit.jsonl",
);

/**
 * 使用するモデル。
 * 業務自動化の「調べて集計して書く」程度なら Sonnet で十分速く安い。
 * 判断が重い工程だけ Opus に上げる、という使い分けを step4 で行う。
 */
export const MODEL_MAIN = process.env.AGENT_MODEL ?? "claude-sonnet-5";
export const MODEL_CHEAP = process.env.AGENT_MODEL_CHEAP ?? "claude-haiku-4-5";

/** 1回の実行で許すターン数の上限(暴走への保険) */
export const MAX_TURNS = Number(process.env.AGENT_MAX_TURNS ?? 40);
