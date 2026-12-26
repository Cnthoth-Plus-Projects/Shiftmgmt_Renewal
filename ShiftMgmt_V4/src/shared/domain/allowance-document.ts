import type { AllowanceSummaryCategory } from "./allowance-rate-matrix";
import { employeeRankOptions, normalizeEmployeeRank } from "./employee-rank";

export type AllowanceDocumentExportFormat = "xlsx" | "pdf";

interface AttachmentOneOrder {
  earlyPayoutDate?: string;
  summaryCategory: AllowanceSummaryCategory;
  employeeRank?: string;
  employeeCode: string;
  workDate: string;
  employeeName: string;
  department: string;
}

// The printed guide specifies work category, senior rank first, then employee number.
const rankIndex = (row: AttachmentOneOrder) => {
  const rank = normalizeEmployeeRank(row.employeeRank);
  return rank ? employeeRankOptions.indexOf(rank) : -1;
};
export function sortAttachmentOneRows<T extends AttachmentOneOrder>(
  rows: readonly T[], order: Record<AllowanceSummaryCategory, number>
) {
  return [...rows].sort((a, b) =>
    Number(!!a.earlyPayoutDate) - Number(!!b.earlyPayoutDate) ||
    order[a.summaryCategory] - order[b.summaryCategory] ||
    rankIndex(b) - rankIndex(a) ||
    a.employeeCode.localeCompare(b.employeeCode, "ko") ||
    a.workDate.localeCompare(b.workDate) ||
    a.employeeName.localeCompare(b.employeeName, "ko") ||
    a.department.localeCompare(b.department, "ko")
  );
}

export const allowanceDocumentFolderSettings = {
  proposal: "allowanceProposalExportDir",
  attachment1: "allowanceAttachment1ExportDir",
  attachment2: "allowanceAttachment2ExportDir",
} as const;

export type AllowanceDocumentKind = keyof typeof allowanceDocumentFolderSettings;
export type AllowanceDocumentFolderSetting = (typeof allowanceDocumentFolderSettings)[AllowanceDocumentKind];

export const ALLOWANCE_DOCUMENT_OWNER_DEPARTMENT = "DT사업1팀";

const formatAllowanceDocumentWorkMonthLabel = (workMonth: string) => {
  const [year, month] = workMonth.split("-");
  return `${year}년 ${Number(month)}월`;
};

export const buildAllowanceAttachmentOneTitle = (workMonth: string) =>
  `별첨1. ${ALLOWANCE_DOCUMENT_OWNER_DEPARTMENT} 교대근무자 시간외근로수당 내역 (${formatAllowanceDocumentWorkMonthLabel(workMonth)})`;

export const buildAllowanceAttachmentTwoTitle = (workMonth: string) =>
  `월간 ${ALLOWANCE_DOCUMENT_OWNER_DEPARTMENT} 교대근무 직원의 연장근로 수당 지급 현황 ${workMonth.replace("-", "")}`;

export const buildAllowanceProposalDocumentNumber = (input: {
  printedDate: string;
  fallbackWorkMonth: string;
}) => {
  const matched = /^(\d{4})[.-](\d{1,2})/.exec(input.printedDate.trim());

  if (!matched) {
    return input.fallbackWorkMonth;
  }

  return `${matched[1]}-${matched[2].padStart(2, "0")}`;
};

export interface AllowanceDocumentExportRecord {
  id: string;
  workMonth: string;
  outputFormat: AllowanceDocumentExportFormat;
  calculationIds: string[];
  calculationCount: number;
  employeeCount: number;
  totalAllowanceAmount: number;
  proposalTemplateVersionId?: string;
  attachment1TemplateVersionId?: string;
  attachment2TemplateVersionId?: string;
  proposalFileName: string;
  proposalPath: string;
  attachment1FileName: string;
  attachment1Path: string;
  attachment2FileName: string;
  attachment2Path: string;
  exportedAt: string;
  // 이번 출력에서 직급을 찾지 못한 인원. 방금 만든 결과에만 실리고 출력 이력에는 저장하지 않는다.
  rankMissingEmployeeNames?: string[];
}
