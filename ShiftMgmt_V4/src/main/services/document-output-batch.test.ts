import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocumentOutputBatch } from "./document-output-batch";

describe("월별 출력 파일 보존", () => {
  let root: string;
  let batch: DocumentOutputBatch;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "shiftmgmt-doc-batch-"));
    batch = new DocumentOutputBatch();
  });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("다른 작업이 같은 파일을 먼저 만들면 기존 파일을 보존하고 부분 출력과 임시 파일을 정리한다", () => {
    const first = path.join(root, "품의서.xlsx");
    const second = path.join(root, "별첨.xlsx");
    writeFileSync(batch.stage(first), "새 품의서");
    writeFileSync(batch.stage(second), "새 별첨");
    expect(existsSync(first)).toBe(false);
    writeFileSync(second, "먼저 저장한 파일");
    let recorded = false;
    expect(() => batch.save(() => { recorded = true; })).toThrow("다시 출력");
    batch.close();
    expect(recorded).toBe(false);
    expect(readdirSync(root)).toEqual(["별첨.xlsx"]);
    expect(readFileSync(second, "utf8")).toBe("먼저 저장한 파일");
  });

  it("이력 저장 실패 후 같은 이름으로 다시 출력할 수 있다", () => {
    const target = path.join(root, "현장 근무표.xlsx");
    writeFileSync(batch.stage(target), "초안");
    expect(() => batch.save(() => { throw new Error("이력 저장 실패"); })).toThrow("이력 저장 실패");
    batch.close();
    expect(readdirSync(root)).toEqual([]);
    const retry = new DocumentOutputBatch();
    writeFileSync(retry.stage(target), "재출력");
    expect(retry.save(() => readFileSync(target, "utf8"))).toBe("재출력");
    retry.close();
    expect(readdirSync(root)).toEqual(["현장 근무표.xlsx"]);
  });
});
