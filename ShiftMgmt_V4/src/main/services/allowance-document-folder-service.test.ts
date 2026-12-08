import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import type { AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import { openAllowanceDocumentFolder } from "./allowance-document-folder-service";

const mocks = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock("./allowance-document-export-history-service", () => ({ findStoredAllowanceDocumentExport: mocks.find }));

const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-folder-test-"));
const recorded = {
  proposal: path.join(root, "기존 품의서"),
  attachment1: path.join(root, "기존 별첨 1"),
  attachment2: path.join(root, "기존 별첨 2"),
};
const documentKinds = ["proposal", "attachment1", "attachment2"] as const;
const record = {
  id: "export-1",
  workMonth: "2026-04",
  proposalPath: path.join(recorded.proposal, "document.pdf"),
  attachment1Path: path.join(recorded.attachment1, "a.xlsx"),
  attachment2Path: path.join(recorded.attachment2, "b.xlsx"),
} as AllowanceDocumentExportRecord;
for (const folder of Object.values(recorded)) mkdirSync(folder);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("opening allowance export folders", () => {
  beforeEach(() => {
    mocks.find.mockImplementation(id => id === record.id ? record : undefined);
  });

  it.each(documentKinds)("opens the recorded folder for %s", async documentKind => {
    const openFolder = vi.fn(async () => true);
    expect(await openAllowanceDocumentFolder({ exportId: record.id, documentKind }, openFolder)).toEqual({ ok: true, data: null });
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(recorded[documentKind]);
  });

  it.each(documentKinds)("does not open a folder when the recorded folder for %s is absent", async documentKind => {
    const openFolder = vi.fn(async () => true);
    mocks.find.mockReturnValue({ ...record, [`${documentKind}Path`]: path.join(root, "moved", "document.xlsx") });
    const result = await openAllowanceDocumentFolder({ exportId: record.id, documentKind }, openFolder);
    expect(result).toMatchObject({ ok: false, errorCode: "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE", message: "출력 당시 폴더를 찾지 못했습니다." });
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("rejects missing records and unsupported kinds before opening a folder", async () => {
    const openFolder = vi.fn(async () => true);
    expect((await openAllowanceDocumentFolder({ exportId: "missing", documentKind: "proposal" }, openFolder)).ok).toBe(false);
    expect((await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "other" } as never, openFolder)).ok).toBe(false);
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("uses the recorded directory even when a caller supplies a different path", async () => {
    const openFolder = vi.fn(async () => true);
    await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal", path: recorded.attachment1 } as never, openFolder);
    expect(openFolder).toHaveBeenCalledExactlyOnceWith(recorded.proposal);
  });

  it("does not open a file in place of the recorded directory", async () => {
    const openFolder = vi.fn(async () => true);
    const occupiedPath = path.join(root, "occupied");
    writeFileSync(occupiedPath, "test file");
    mocks.find.mockReturnValue({ ...record, attachment1Path: path.join(occupiedPath, "a.xlsx") });
    const result = await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "attachment1" }, openFolder);
    expect(result).toMatchObject({ ok: false, errorCode: "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE" });
    expect(openFolder).not.toHaveBeenCalled();
  });

  it.each(["", path.join("relative", "old.xlsx")])("rejects invalid output paths (%s)", async proposalPath => {
    const openFolder = vi.fn(async () => true);
    mocks.find.mockReturnValue({ ...record, proposalPath });
    expect((await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal" }, openFolder)).ok).toBe(false);
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("reports native opening failures", async () => {
    const openFolder = vi.fn(async () => false);
    const result = await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal" }, openFolder);
    expect(result).toMatchObject({ ok: false, errorCode: "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE" });
  });
});
