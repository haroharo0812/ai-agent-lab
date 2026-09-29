/**
 * ワークスペース境界の強制。
 *
 * エージェントに渡すツールは、LLM が組み立てた文字列をそのままパスとして
 * 受け取る。つまりパスは「利用者入力」と同じ扱いで検証しなければならない。
 * ../ による脱出、絶対パス、Windows のドライブ指定、UNC パスを全部弾く。
 */
import fs from "node:fs";
import path from "node:path";
import { WORKSPACE_ROOT } from "../config.js";

/** 境界違反。ツール側はこれを捕まえて isError で返す */
export class WorkspaceViolationError extends Error {
  constructor(
    readonly attempted: string,
    reason: string,
  ) {
    super(`ワークスペース外へのアクセスを拒否しました: ${attempted} (${reason})`);
    this.name = "WorkspaceViolationError";
  }
}

/**
 * ワークスペース相対パスを絶対パスへ解決する。
 * 境界外を指していれば WorkspaceViolationError を投げる。
 *
 * @param relativePath ワークスペースからの相対パス。"" と "." はルート自身
 * @param root 検証の基準。既定は WORKSPACE_ROOT(テストで差し替える)
 */
export function resolveInWorkspace(
  relativePath: string,
  root: string = WORKSPACE_ROOT,
): string {
  if (typeof relativePath !== "string") {
    throw new WorkspaceViolationError(String(relativePath), "文字列ではない");
  }

  // NUL 混入はパス検証を素通りさせる古典的な手口なので先に落とす
  if (relativePath.includes("\0")) {
    throw new WorkspaceViolationError(relativePath, "NUL 文字を含む");
  }

  // UNC パス(\\server\share)は path.isAbsolute の前に明示的に弾く
  if (relativePath.startsWith("\\\\") || relativePath.startsWith("//")) {
    throw new WorkspaceViolationError(relativePath, "UNC パスは禁止");
  }

  // 絶対パス(/etc/passwd, C:\Windows\...)は受け付けない
  if (path.isAbsolute(relativePath) || /^[a-zA-Z]:/.test(relativePath)) {
    throw new WorkspaceViolationError(relativePath, "絶対パスは禁止");
  }

  const absoluteRoot = path.resolve(root);
  const candidate = path.resolve(absoluteRoot, relativePath);

  // 解決後に root の外へ出ていないかを path.relative で判定する。
  // startsWith による前方一致は "workspace-backup" のような
  // 兄弟ディレクトリを通してしまうので使わない。
  const rel = path.relative(absoluteRoot, candidate);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new WorkspaceViolationError(relativePath, "ワークスペースの外を指している");
  }

  return candidate;
}

/**
 * シンボリックリンク経由の脱出も塞ぐ版。
 * 実体が存在するパスにだけ使える(書き込み先の新規ファイルには使えない)。
 */
export function resolveExistingInWorkspace(
  relativePath: string,
  root: string = WORKSPACE_ROOT,
): string {
  const candidate = resolveInWorkspace(relativePath, root);
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  const realRoot = fs.realpathSync(path.resolve(root));
  const realCandidate = fs.realpathSync(candidate);
  const rel = path.relative(realRoot, realCandidate);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new WorkspaceViolationError(
      relativePath,
      "シンボリックリンクがワークスペース外を指している",
    );
  }
  return realCandidate;
}

/** 絶対パスをワークスペース相対の表示用文字列に戻す */
export function toWorkspaceRelative(
  absolutePath: string,
  root: string = WORKSPACE_ROOT,
): string {
  return path.relative(path.resolve(root), absolutePath).replaceAll("\\", "/");
}

/** そのパスがワークスペース内かどうかを、例外を投げずに判定する */
export function isInsideWorkspace(
  relativePath: string,
  root: string = WORKSPACE_ROOT,
): boolean {
  try {
    resolveInWorkspace(relativePath, root);
    return true;
  } catch {
    return false;
  }
}
