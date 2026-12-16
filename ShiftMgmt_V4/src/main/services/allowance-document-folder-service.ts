import path from "node:path";
import { lstat, stat } from "node:fs/promises";
import type { AllowanceDocumentFolderInput, BridgeResult } from "../../shared/bridge/contracts";
import { allowanceDocumentFolderSettings } from "../../shared/domain/allowance-document";
import { documentHashes } from "./close-evidence";
import { inspectAllowanceFile } from "./allowance-file-check";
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
  openPath: (fileOrFolder: string) => Promise<boolean>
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

  if (input.target !== undefined) {
    const kind = input.documentKind;
    if (input.target !== "file" || !["xlsx","pdf"].includes(record.outputFormat) ||
        path.basename(filePath) !== record[`${kind}FileName`] ||
        path.extname(filePath).toLowerCase() !== "." + record.outputFormat) {
      return fail("출력 기록의 파일 이름과 형식을 확인해 주세요.");
    }
    try {
      const hash = documentHashes(record)?.[({ proposal:0, attachment1:1, attachment2:2 })[kind]];
      if (!hash || !(await lstat(filePath)).isFile() || await inspectAllowanceFile(filePath,record.outputFormat,hash)) {
        return fail("출력 당시와 같은 파일인지 확인할 수 없습니다. 문서 상세에서 다시 확인하세요.");
      }
      if (!await openPath(filePath)) return fail("문서를 열지 못했습니다. 이 형식의 파일을 열 프로그램을 확인하세요.");
      return {ok:true,data:null};
    } catch {
      return fail("파일을 찾거나 열 수 없습니다. 저장 위치와 연결된 프로그램을 확인하세요.");
    }
  }
  const folder = path.dirname(filePath);
  try {
    if (!await isDirectory(folder)) return unavailable("출력 당시 폴더를 찾지 못했습니다.");
    if (!await openPath(folder)) return unavailable("출력 당시 폴더를 열지 못했습니다.");
    return { ok: true, data: null };
  } catch {
    return unavailable("출력 당시 폴더에 접근할 수 없습니다.");
  }
}
