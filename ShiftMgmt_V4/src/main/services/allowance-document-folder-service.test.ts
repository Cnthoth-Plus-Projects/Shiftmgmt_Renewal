import { mkdtempSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { allowanceDocumentFolderSettings, type AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import { openAllowanceDocumentFolder } from "./allowance-document-folder-service";

const mocks = vi.hoisted(() => ({ find: vi.fn(), settings: vi.fn() }));
vi.mock("./allowance-document-export-history-service", () => ({ findStoredAllowanceDocumentExport: mocks.find }));
vi.mock("./app-settings-storage-service", () => ({ getStoredAppSettingsSnapshot: mocks.settings }));

const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-folder-test-"));
const current = {
  allowanceProposalExportDir: path.join(root, "current-proposal"),
  allowanceAttachment1ExportDir: path.join(root, "current-attachment-1"),
  allowanceAttachment2ExportDir: path.join(root, "current-attachment-2"),
};
const oldFolder = path.join(root, "old-location");
const record = {
  id: "export-1",
  workMonth: "2026-04",
  proposalPath: path.join(oldFolder, "document.pdf"),
  attachment1Path: path.join(oldFolder, "a.xlsx"),
  attachment2Path: path.join(oldFolder, "b.xlsx")
} as AllowanceDocumentExportRecord;
mkdirSync(oldFolder);
for (const folder of Object.values(current)) mkdirSync(path.join(folder, "2026년", "04월"), { recursive: true });

describe("opening allowance export folders", () => {
  beforeEach(() => {
    mocks.find.mockImplementation(id => id === record.id ? record : undefined);
    mocks.settings.mockReturnValue(current);
  });

  it.each(["proposal", "attachment1", "attachment2"] as const)("opens the configured month folder for %s", async documentKind => {
    const openFolder = vi.fn(async () => true);
    expect(await openAllowanceDocumentFolder({ exportId: record.id, documentKind }, { userDataPath: root, openFolder })).toEqual({ ok: true, data: null });
    expect(mocks.settings).toHaveBeenCalledWith({ userDataPath: root });
    expect(openFolder).toHaveBeenCalledWith(path.join(current[allowanceDocumentFolderSettings[documentKind]], "2026년", "04월"));
  });

  it("opens the configured root when the monthly folder is absent", async () => {
    const openFolder = vi.fn(async () => true);
    mocks.find.mockReturnValue({ ...record, workMonth: "2026-03" });
    expect((await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal" }, { userDataPath: root, openFolder })).ok).toBe(true);
    expect(openFolder).toHaveBeenCalledWith(current.allowanceProposalExportDir);
  });

  it("rejects missing records and unsupported kinds before opening a folder", async () => {
    const openFolder = vi.fn(async () => true);
    const options = { userDataPath: root, openFolder };
    expect((await openAllowanceDocumentFolder({ exportId: "missing", documentKind: "proposal" }, options)).ok).toBe(false);
    expect((await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "other" } as never, options)).ok).toBe(false);
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("uses settings even when a caller supplies a different path", async () => {
    const openFolder = vi.fn(async () => true);
    await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal", path: oldFolder } as never, { userDataPath: root, openFolder });
    expect(openFolder).toHaveBeenCalledWith(path.join(current.allowanceProposalExportDir, "2026년", "04월"));
  });

  it("reports a missing configured directory without opening an older directory", async () => {
    const openFolder = vi.fn(async () => true);
    mocks.settings.mockReturnValue({ ...current, allowanceAttachment1ExportDir: path.join(root, "missing") });
    const result = await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "attachment1" }, { userDataPath: root, openFolder });
    expect(result).toMatchObject({ ok: false, errorCode: "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE" });
    expect(openFolder).not.toHaveBeenCalled();
  });

  it("reports native opening failures", async () => {
    const openFolder = vi.fn(async () => false);
    const result = await openAllowanceDocumentFolder({ exportId: record.id, documentKind: "proposal" }, { userDataPath: root, openFolder });
    expect(result).toMatchObject({ ok: false, errorCode: "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE" });
  });
});
