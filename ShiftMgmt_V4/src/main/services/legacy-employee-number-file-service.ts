import { stat } from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";
import { isLegacyUnknownCode, type LegacyEmployeeNumberFile } from "../../shared/domain/legacy-identity";

const maximumFileSize = 10 * 1024 * 1024;
const maximumRows = 10_000;
const invalidFileMessage = "사번 명부를 읽지 못했습니다. 크기가 10MB 이하인 Excel 파일(.xlsx 또는 .xlsm)을 선택해 주세요.";
const nameHeaders = new Set(["이름", "성명", "직원명", "직원이름", "사원명", "employeename"]);
const codeHeaders = new Set(["사번", "사원번호", "직원번호", "employeecode"]);

const literalText = (cell: ExcelJS.Cell): string => {
  if (typeof cell.value === "string") return cell.value.trim();
  if (cell.type === ExcelJS.ValueType.RichText) return cell.text.trim();
  return "";
};

const employeeCodeText = (cell: ExcelJS.Cell): string => {
  if (typeof cell.value !== "number") return literalText(cell);
  if (!Number.isSafeInteger(cell.value) || cell.value < 0 || cell.value >= 1e15) return "";
  return /^0{2,128}$/.test(cell.numFmt ?? "") ? String(cell.value).padStart(cell.numFmt.length, "0") : String(cell.value);
};

export async function readLegacyEmployeeNumberFile(filePath: string): Promise<LegacyEmployeeNumberFile> {
  const workbook = new ExcelJS.Workbook();
  try {
    const info = await stat(filePath);
    if (!/\.xls[xm]$/i.test(path.extname(filePath)) || !info.isFile() || info.size > maximumFileSize) {
      throw new Error(invalidFileMessage);
    }
    await workbook.xlsx.readFile(filePath);
  } catch {
    throw new Error(invalidFileMessage);
  }

  const rows: LegacyEmployeeNumberFile["rows"] = [];
  for (const sheet of workbook.worksheets) {
    for (let rowNumber = 1; rowNumber <= Math.min(sheet.rowCount, 20); rowNumber++) {
      const names: number[] = [], codes: number[] = [], sites: number[] = [];
      sheet.getRow(rowNumber).eachCell((cell, column) => {
        if (cell.isMerged && cell.master !== cell) return;
        const header = literalText(cell).normalize("NFKC").replace(/[\s_]/g, "").toLowerCase();
        if (nameHeaders.has(header)) names.push(column);
        if (codeHeaders.has(header)) codes.push(column);
        if (header === "근무지") sites.push(column);
      });
      if (names.length !== 1 || codes.length !== 1) continue;

      sheet.eachRow((row, currentRow) => {
        if (currentRow <= rowNumber) return;
        const nameCell = row.getCell(names[0]), codeCell = row.getCell(codes[0]);
        if (nameCell.isMerged || codeCell.isMerged) return;
        const employeeName = literalText(nameCell), employeeCode = employeeCodeText(codeCell);
        if (!employeeName || employeeName.length > 128 || !employeeCode || employeeCode.length > 128 || isLegacyUnknownCode(employeeCode)) return;
        if (rows.length >= maximumRows) throw new Error("사번 명부의 자료가 1만 줄을 넘습니다. 필요한 직원만 담은 파일로 나누어 선택해 주세요.");
        const siteName = sites.length === 1 ? literalText(row.getCell(sites[0])).slice(0, 128) : "";
        rows.push({ employeeName, employeeCode, worksheet: sheet.name, rowNumber: currentRow, ...(siteName ? { siteName } : {}) });
      });
      break;
    }
  }
  if (!rows.length) {
    throw new Error("명부에서 이름과 사번을 찾지 못했습니다. 위쪽 20줄 안의 같은 줄에 ‘이름’과 ‘사번’ 제목이 있고, 아래에 실제 사번이 들어 있는지 확인해 주세요.");
  }
  return { fileName: path.basename(filePath), rows };
}
