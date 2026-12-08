import path from "node:path";
import { stat } from "node:fs/promises";
import type { AllowanceDocumentFolderInput, BridgeResult } from "../../shared/bridge/contracts";
import { allowanceDocumentFolderSettings } from "../../shared/domain/allowance-document";
import { findStoredAllowanceDocumentExport } from "./allowance-document-export-history-service";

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
  openFolder: (folder: string) => Promise<boolean>
): Promise<BridgeResult<null>> {
  const fail = (message: string, errorCode = "ALLOWANCE_DOCUMENT_FOLDER_FAILED"): BridgeResult<null> => ({ ok: false, errorCode, message });
  const unavailable = (message: string) => fail(message, "ALLOWANCE_DOCUMENT_FOLDER_UNAVAILABLE");
  if (!input || typeof input.exportId !== "string" || !input.exportId.trim() ||
      typeof input.documentKind !== "string" || !Object.hasOwn(allowanceDocumentFolderSettings, input.documentKind)) {
    return fail("열 문서를 확인할 수 없습니다. 출력 이력을 다시 조회해 주세요.");
  }
  const record = findStoredAllowanceDocumentExport(input.exportId);
  if (!record) return fail("문서 출력 이력을 찾지 못했습니다. 목록을 새로고침해 주세요.");
  const filePath = record[`${input.documentKind}Path`];
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    return fail("출력 당시 파일 경로를 확인할 수 없습니다.");
  }

  const folder = path.dirname(filePath);
  try {
    if (!await isDirectory(folder)) return unavailable("출력 당시 폴더를 찾지 못했습니다.");
    if (!await openFolder(folder)) return unavailable("출력 당시 폴더를 열지 못했습니다.");
    return { ok: true, data: null };
  } catch {
    return unavailable("출력 당시 폴더에 접근할 수 없습니다.");
  }
}
