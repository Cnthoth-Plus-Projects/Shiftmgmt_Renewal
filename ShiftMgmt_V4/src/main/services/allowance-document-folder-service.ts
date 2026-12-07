import path from "node:path";
import { stat } from "node:fs/promises";
import type { AllowanceDocumentFolderInput, BridgeResult } from "../../shared/bridge/contracts";
import { allowanceDocumentFolderSettings } from "../../shared/domain/allowance-document";
import { findStoredAllowanceDocumentExport } from "./allowance-document-export-history-service";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import { resolveMonthlyDocumentOutputDirectory } from "./document-layout-excel-render-service";

async function isDirectory(folder: string): Promise<boolean> {
  try {
    return (await stat(folder)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

export async function openAllowanceDocumentFolder(
  input: AllowanceDocumentFolderInput,
  options: { userDataPath: string; openFolder: (folder: string) => Promise<boolean> }
): Promise<BridgeResult<null>> {
  const fail = (message: string, errorCode = "ALLOWANCE_DOCUMENT_FOLDER_FAILED"): BridgeResult<null> => ({ ok: false, errorCode, message });
  const unavailable = (message: string) => fail(message, "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE");
  if (!input || typeof input.exportId !== "string" || !input.exportId.trim() ||
      typeof input.documentKind !== "string" || !Object.hasOwn(allowanceDocumentFolderSettings, input.documentKind)) {
    return fail("열 문서를 확인할 수 없습니다. 출력 이력을 다시 조회해 주세요.");
  }
  const record = findStoredAllowanceDocumentExport(input.exportId);
  if (!record) return fail("문서 출력 이력을 찾지 못했습니다. 목록을 새로고침해 주세요.");
  if (!record[`${input.documentKind}Path`]?.trim()) return fail("해당 문서의 출력 기록을 찾지 못했습니다.");

  try {
    const settings = getStoredAppSettingsSnapshot({ userDataPath: options.userDataPath });
    const configured = settings[allowanceDocumentFolderSettings[input.documentKind]];
    if (!configured?.trim()) return unavailable("이 문서의 저장 폴더가 지정되어 있지 않습니다.");
    const root = path.resolve(configured);
    if (!await isDirectory(root)) return unavailable("현재 설정된 저장 폴더를 찾지 못했습니다.");

    // New exports use this month directory. The configured root is useful for older or moved files.
    const month = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(record.workMonth);
    const monthFolder = month && resolveMonthlyDocumentOutputDirectory(root, { year: Number(month[1]), month2: month[2] });
    const folder = monthFolder && await isDirectory(monthFolder) ? monthFolder : root;
    if (!await options.openFolder(folder)) return unavailable("현재 설정된 저장 폴더를 열지 못했습니다.");
    return { ok: true, data: null };
  } catch {
    return unavailable("현재 설정된 저장 폴더에 접근할 수 없습니다.");
  }
}
