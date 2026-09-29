/**
 * 監査ログ(JSON Lines)。
 *
 * エージェントは「何をするか」を自分で決めるので、
 * 事後に「何をしたか」を再現できる記録が無いと運用に乗せられない。
 * 1行1イベントの JSONL にしておくと、あとから jq や Excel で追える。
 */
import fs from "node:fs";
import path from "node:path";
import { AUDIT_LOG_PATH } from "../config.js";

export interface AuditEvent {
  /** ISO8601(ローカルではなく UTC で固定する) */
  ts: string;
  sessionId?: string;
  /** tool_call / tool_result / permission / session など */
  kind: string;
  tool?: string;
  /** 判断結果(allow / deny / ask など) */
  decision?: string;
  detail?: unknown;
}

let logPath = AUDIT_LOG_PATH;

/** 出力先を差し替える(テスト用) */
export function setAuditLogPath(p: string): void {
  logPath = p;
}

export function getAuditLogPath(): string {
  return logPath;
}

/**
 * 1イベント追記する。
 * 失敗してもエージェント本体は止めない(監査の失敗で業務が止まる方が困る)が、
 * 握りつぶしはせず stderr に出す。
 */
export function appendAudit(event: Omit<AuditEvent, "ts">): void {
  const record: AuditEvent = { ts: new Date().toISOString(), ...event };
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(record) + "\n", "utf-8");
  } catch (err) {
    console.error("[audit] 監査ログの書き込みに失敗:", err);
  }
}

/** 記録済みイベントを読み出す(テストとレポート用) */
export function readAudit(): AuditEvent[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf-8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as AuditEvent);
}

/** 長すぎる値をログ用に切り詰める(ファイル全文がログに載るのを防ぐ) */
export function truncateForLog(value: unknown, maxLen = 500): unknown {
  if (typeof value === "string") {
    return value.length > maxLen ? value.slice(0, maxLen) + `…(${value.length}文字)` : value;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => truncateForLog(v, 200));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateForLog(v, 200);
    return out;
  }
  return value;
}
