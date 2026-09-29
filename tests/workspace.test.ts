/**
 * サンドボックス境界のテスト。
 * エージェントに渡すパスは「攻撃者が書いた文字列」と同じ扱いで検証する必要があるので、
 * 脱出パターンを一通り並べて落ちることを確認する。
 */
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import {
  resolveInWorkspace,
  toWorkspaceRelative,
  isInsideWorkspace,
  WorkspaceViolationError,
} from "../src/lib/workspace.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ws-test-"));

describe("resolveInWorkspace", () => {
  it("相対パスはルート配下の絶対パスに解決される", () => {
    const abs = resolveInWorkspace("受信データ/請求.csv", ROOT);
    expect(abs).toBe(path.join(ROOT, "受信データ", "請求.csv"));
  });

  it("空文字と '.' はルート自身を指す", () => {
    expect(resolveInWorkspace("", ROOT)).toBe(path.resolve(ROOT));
    expect(resolveInWorkspace(".", ROOT)).toBe(path.resolve(ROOT));
  });

  it("途中に .. があってもルート内に収まるなら許可される", () => {
    const abs = resolveInWorkspace("a/b/../c.csv", ROOT);
    expect(abs).toBe(path.join(ROOT, "a", "c.csv"));
  });

  it.each([
    ["../outside.txt", "親ディレクトリへの脱出"],
    ["../../Windows/System32/drivers/etc/hosts", "多段の脱出"],
    ["受信データ/../../secret.txt", "途中まで正当に見える脱出"],
    ["/etc/passwd", "POSIX 絶対パス"],
    ["C:\\Windows\\win.ini", "Windows 絶対パス"],
    ["\\\\server\\share\\x.csv", "UNC パス"],
    ["//server/share/x.csv", "スラッシュ形式の UNC"],
  ])("拒否する: %s (%s)", (input) => {
    expect(() => resolveInWorkspace(input, ROOT)).toThrow(WorkspaceViolationError);
  });

  it("NUL 文字を含むパスを拒否する", () => {
    expect(() => resolveInWorkspace("ok.csv\0.png", ROOT)).toThrow(WorkspaceViolationError);
  });

  it("兄弟ディレクトリへの前方一致では通さない", () => {
    // "workspace" と "workspace-backup" のような取り違えを防げているか
    const sibling = `${path.basename(ROOT)}-backup`;
    expect(() => resolveInWorkspace(`../${sibling}/x.csv`, ROOT)).toThrow(
      WorkspaceViolationError,
    );
  });
});

describe("toWorkspaceRelative", () => {
  it("Windows の \\ を / に正規化して返す", () => {
    const abs = path.join(ROOT, "受信データ", "請求.csv");
    expect(toWorkspaceRelative(abs, ROOT)).toBe("受信データ/請求.csv");
  });
});

describe("isInsideWorkspace", () => {
  it("例外を投げずに真偽で返す", () => {
    expect(isInsideWorkspace("a/b.csv", ROOT)).toBe(true);
    expect(isInsideWorkspace("../b.csv", ROOT)).toBe(false);
  });
});
