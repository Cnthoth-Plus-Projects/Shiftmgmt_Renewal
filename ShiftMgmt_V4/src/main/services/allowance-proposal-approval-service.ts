import { explainPayChanges } from "../../shared/domain/pay-change-detail";
import { payReview } from "../../shared/domain/month-close-progress";
import { randomUUID } from "node:crypto";

import type { BridgeResult } from "../../shared/bridge/contracts";
import type { AuthSession } from "../../shared/domain/model";
import type {
  AllowanceProposalApprovalInput,
  AllowanceProposalApprovalRecord,
  AllowanceProposalPreview
} from "../../shared/domain/allowance-workflow";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import { validPreviewPayouts } from "../../shared/domain/allowance-payout";
import {
  approvalsInProgress,
  listApprovedAllowanceCalculationResults,
  listAllowanceCalculationsByIds,
  updateAllowanceCalculationStatus
} from "./approved-allowance-calculation-service";
import {
  buildAllowanceProposalPreview,
  exportAllowanceDocuments
} from "./allowance-document-export-service";
import { runDatabaseBackupNow } from "./database-backup-service";
import { getSqliteDatabase, isSqliteStorageReady } from "./sqlite-storage-service";

import { pendingProposalKey } from "./pending-proposal-documents";
import { overtimeSelectionError } from "./overtime-overlap-service";
import { approvedWork, comparisonSources, reviewWork } from "./work-check-service";
import { workConfirmations } from "./close-evidence";
import { listLatestPerformanceApprovalsByLogicalKey } from "./performance-approval-service";
import { listStoredEmployees } from "./employee-storage-service";



interface AllowanceProposalApprovalRow {
  id: string;
  work_month: string;
  calculation_ids_json: string;
  calculation_count: number;
  employee_count: number;
  total_allowance_amount: number;
  regular_total_allowance_amount: number;
  early_payout_total_allowance_amount: number;
  export_record_id: string;
  output_format: string;
  approved_at: string;
  approved_by: string;
  approved_by_name: string;
  comment?: string | null;
  preview_snapshot_json: string;
  backup_summary_json: string;
}

const proposalApprovalStore: AllowanceProposalApprovalRecord[] = [];
type ProposalApprovalFailureStage =
  | "preview"
  | "export"
  | "backup"
  | "database-finalization";

const toRecord = (row: AllowanceProposalApprovalRow): AllowanceProposalApprovalRecord => ({
  id: row.id,
  workMonth: row.work_month,
  calculationIds: JSON.parse(row.calculation_ids_json) as string[],
  calculationCount: Number(row.calculation_count),
  employeeCount: Number(row.employee_count),
  totalAllowanceAmount: Number(row.total_allowance_amount),
  regularTotalAllowanceAmount: Number(row.regular_total_allowance_amount),
  earlyPayoutTotalAllowanceAmount: Number(row.early_payout_total_allowance_amount),
  exportRecordId: row.export_record_id,
  outputFormat: row.output_format === "xlsx" ? "xlsx" : "pdf",
  approvedAt: row.approved_at,
  approvedBy: row.approved_by,
  approvedByName: row.approved_by_name,
  comment: row.comment ?? undefined,
  previewSnapshot: JSON.parse(row.preview_snapshot_json) as AllowanceProposalPreview,
  backupSummary: JSON.parse(row.backup_summary_json) as AllowanceProposalApprovalRecord["backupSummary"]
});

export const listAllowanceProposalApprovalHistory = (): AllowanceProposalApprovalRecord[] => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    const rows = database.prepare(`
      SELECT *
      FROM allowance_proposal_approvals
      ORDER BY approved_at DESC, id DESC
    `).all() as unknown as AllowanceProposalApprovalRow[];

    return rows.map(toRecord);
  }

  return [...proposalApprovalStore].sort(
    (left, right) => right.approvedAt.localeCompare(left.approvedAt) || right.id.localeCompare(left.id)
  );
};

export const previewAllowanceProposalApproval = (input: {
  payoutDate?: string;
  calculationIds: string[];
}): BridgeResult<AllowanceProposalPreview> => {
  try {
    const calculationIds = [...new Set(input.calculationIds)];
    const calculations = listAllowanceCalculationsByIds(calculationIds);
    const unresolvedLegacy = calculations.some((record) =>
      isLegacyUnknownCode(record.employeeCode)
    );
    if (unresolvedLegacy) {
      return {
        ok: false,
        errorCode: "ALLOWANCE_PROPOSAL_PREVIEW_FAILED",
        message:
          "실제 사번이 연결되지 않은 과거 임시 번호(LEGACY-UNKNOWN-...)가 포함되어 있어 품의 승인을 미리 볼 수 없습니다. 관리 > 과거 사번 연결에서 실제 사번을 연결해 주세요."
      };
    }
    const data = buildAllowanceProposalPreview(input);
    const approvedHistory = listApprovedAllowanceCalculationResults();
    const {changes,pending} = payReview(approvedHistory,data.rows);
    if (pending.length) data.pendingPay = pending;
    if (changes.length) {
      data.payChanges = changes;
      data.payChangeDetails = explainPayChanges(approvedHistory,changes);
    }
    const latest = listLatestPerformanceApprovalsByLogicalKey();
    const entries = approvedWork(latest,data.workMonths ?? [data.workMonth]);
    const selected = calculations.flatMap(row => entries.get(row.snapshot.performanceApprovalId) ?? []);
    const checks = reviewWork(selected,entries.values(),listStoredEmployees({includeDeleted:true}),latest,workConfirmations(),comparisonSources(entries,latest));
    const workChecks = [...new Set([...checks.values()].flat())];
    if (workChecks.length) data.workChecks = workChecks;
    return {ok:true, data};
  } catch (error) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_PROPOSAL_PREVIEW_FAILED",
      message: error instanceof Error ? error.message : "품의 미리보기를 준비하지 못했습니다."
    };
  }
};

const buildProposalApprovalRecord = (input: {
  calculationIds: string[];
  exportRecordId: string;
  outputFormat: AllowanceProposalApprovalRecord["outputFormat"];
  comment?: string;
  previewSnapshot: AllowanceProposalPreview;
  backupSummary: AllowanceProposalApprovalRecord["backupSummary"];
  session: AuthSession;
}): AllowanceProposalApprovalRecord => ({
    id: randomUUID(),
    workMonth: input.previewSnapshot.workMonth,
    calculationIds: input.calculationIds,
    calculationCount: input.previewSnapshot.calculationCount,
    employeeCount: input.previewSnapshot.employeeCount,
    totalAllowanceAmount: input.previewSnapshot.totalAllowanceAmount,
    regularTotalAllowanceAmount: input.previewSnapshot.regularTotalAllowanceAmount,
    earlyPayoutTotalAllowanceAmount: input.previewSnapshot.earlyPayoutTotalAllowanceAmount,
    exportRecordId: input.exportRecordId,
    outputFormat: input.outputFormat,
    approvedAt: new Date().toISOString(),
    approvedBy: input.session.userId,
    approvedByName: input.session.displayName,
    comment: input.comment?.trim() || undefined,
    previewSnapshot: input.previewSnapshot,
    backupSummary: input.backupSummary
  });

const insertProposalApprovalRecord = (
  database: NonNullable<ReturnType<typeof getSqliteDatabase>>,
  record: AllowanceProposalApprovalRecord
) => {
  database.prepare(`
    INSERT INTO allowance_proposal_approvals (
      id,
      work_month,
      calculation_ids_json,
      calculation_count,
      employee_count,
      total_allowance_amount,
      regular_total_allowance_amount,
      early_payout_total_allowance_amount,
      export_record_id,
      output_format,
      approved_at,
      approved_by,
      approved_by_name,
      comment,
      preview_snapshot_json,
      backup_summary_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    record.id,
    record.workMonth,
    JSON.stringify(record.calculationIds),
    record.calculationCount,
    record.employeeCount,
    record.totalAllowanceAmount,
    record.regularTotalAllowanceAmount,
    record.earlyPayoutTotalAllowanceAmount,
    record.exportRecordId,
    record.outputFormat,
    record.approvedAt,
    record.approvedBy,
    record.approvedByName,
    record.comment ?? null,
    JSON.stringify(record.previewSnapshot),
    JSON.stringify(record.backupSummary)
  );
};

const updateProposalApprovedStatusesInDatabase = (
  database: NonNullable<ReturnType<typeof getSqliteDatabase>>,
  calculationIds: string[]
) => {
  const updateStatement = database.prepare(`
    UPDATE allowance_calculations
    SET status = ?
    WHERE id = ? AND status = 'approved'
  `);

  calculationIds.forEach((calculationId) => {
    const result = updateStatement.run("proposal-approved", calculationId);

    if (Number(result.changes ?? 0) !== 1) {
      throw new Error("품의 승인 반영 중 일부 수당 산출 결과를 찾지 못했습니다.");
    }
  });
};

const persistProposalApprovalResult = (input: {
  record: AllowanceProposalApprovalRecord;
  calculationIds: string[];
}) => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    database.exec("BEGIN IMMEDIATE");

    try {
      // A second request may have settled another calculation for these hours during output.
      const conflict = overtimeSelectionError(input.record.previewSnapshot.rows.map(row => ({
        id:row.calculationId, workDate:row.workDate, workType:row.workType, status:"approved"
      })));
      if (conflict) throw new Error(conflict);
      insertProposalApprovalRecord(database, input.record);
      updateProposalApprovedStatusesInDatabase(database, input.calculationIds);
      database.prepare("DELETE FROM app_setting_entries WHERE setting_key = ?").run(pendingProposalKey(input.calculationIds));
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    return;
  }

  proposalApprovalStore.unshift(input.record);
  input.calculationIds.forEach((calculationId) => {
    updateAllowanceCalculationStatus({
      calculationId,
      status: "proposal-approved",
      supplemental: input.record.previewSnapshot.rows.find(r => r.calculationId === calculationId)?.supplemental
    });
  });
};

const buildProposalApprovalFailureMessage = (input: {
  stage: ProposalApprovalFailureStage;
  error: unknown;
}) => {
  const detail =
    input.error instanceof Error && input.error.message.trim().length > 0
      ? ` 원인: ${input.error.message.trim()}`
      : "";

  if (input.stage === "backup") {
    return `품의 문서는 출력했지만 자동 백업을 완료하지 못했습니다. 생성된 파일이 남아 있을 수 있으므로 품의 이력과 출력 폴더를 먼저 확인하세요. 운영 관리에서 백업 폴더를 확인한 뒤 미결재 건만 다시 승인하세요. 출력한 문서와 내용이 그대로면 기존 문서를 사용합니다.${detail}`;
  }

  if (input.stage === "database-finalization") {
    return `품의 문서 출력과 백업은 완료되었지만 DB 반영에 실패했습니다. 생성된 파일이 남아 있을 수 있으므로 품의 이력과 출력 폴더, 백업 파일을 먼저 확인하세요. 결재되지 않은 건만 다시 시도하세요.${detail}`;
  }

  if (input.error instanceof Error) {
    return input.error.message;
  }

  return "품의 승인 처리 중 오류가 발생했습니다.";
};

export const approveAllowanceProposal = async (
  input: AllowanceProposalApprovalInput,
  session: AuthSession,
  context: {
    userDataPath: string;
    env?: NodeJS.ProcessEnv;
  }
): Promise<BridgeResult<AllowanceProposalApprovalRecord>> => {
  let failureStage: ProposalApprovalFailureStage = "preview";

  const calculationIds = [...new Set(input.calculationIds)].sort();
  if (calculationIds.some(id => approvalsInProgress.has(id))) {
    return { ok: false, errorCode: "ALLOWANCE_PROPOSAL_APPROVAL_FAILED", message: "선택한 수당의 품의를 처리하고 있습니다. 완료 후 이력을 확인해 주세요." };
  }
  const concurrent = [...approvalsInProgress];
  calculationIds.forEach(id => approvalsInProgress.add(id));
  try {
    if (calculationIds.length === 0) {
      return {
        ok: false,
        errorCode: "ALLOWANCE_PROPOSAL_TARGET_REQUIRED",
        message: "품의 승인할 수당 산출 결과를 선택해 주세요."
      };
    }

    const unresolvedLegacy = listAllowanceCalculationsByIds(calculationIds).some((record) =>
      isLegacyUnknownCode(record.employeeCode)
    );
    if (unresolvedLegacy) {
      return {
        ok: false,
        errorCode: "ALLOWANCE_PROPOSAL_APPROVAL_FAILED",
        message:
          "실제 사번이 연결되지 않은 과거 임시 번호(LEGACY-UNKNOWN-...)가 포함되어 있어 품의 승인을 진행할 수 없습니다. 관리 > 과거 사번 연결에서 실제 사번을 연결해 주세요."
      };
    }

    const previewSnapshot = buildAllowanceProposalPreview({ calculationIds, payoutDate: input.payoutDate });
    const {changes,pending} = payReview(listApprovedAllowanceCalculationResults(),previewSnapshot.rows);
    if (pending.length) previewSnapshot.pendingPay=pending;
    if (JSON.stringify(input.reviewedPayChanges ?? []) !== JSON.stringify(changes))
      throw new Error("지난달과 수당 차이가 큰 인원과 금액을 다시 미리보기에서 확인하세요.");
    if (changes.length) previewSnapshot.payChanges=changes;
    if (!validPreviewPayouts(previewSnapshot)) {
      throw new Error("정규·조기 지급액 또는 지급일이 다릅니다. 지급일 조정에서 날짜를 확인한 뒤 다시 미리보기 하세요.");
    }
    if (concurrent.length) {
      const conflict = overtimeSelectionError(listAllowanceCalculationsByIds([...concurrent, ...calculationIds]));
      if (conflict) throw new Error("다른 품의가 진행 중입니다. 완료 후 이력을 확인하세요. " + conflict);
    }
    if ((input.payoutDate || input.payoutFingerprint) && input.payoutFingerprint !== previewSnapshot.payoutFingerprint) {
      throw new Error("지급일 또는 품의 대상이 변경되었습니다. 다시 미리보기 하세요.");
    }
    if (previewSnapshot.retirementsToCheck?.length || previewSnapshot.rows.some(row => row.retirementDue && !row.earlyPayoutDate && !row.supplemental)) {
      if (!input.retirementReviewed) throw new Error("퇴사 예정자의 지급일과 조기 지급 대상 누락 여부를 확인하세요.");
      previewSnapshot.retirementReviewed = true;
    }
    failureStage = "export";
    const exportResult = await exportAllowanceDocuments(
      {
        calculationIds,
        outputFormat: input.outputFormat ?? "pdf"
      },
      { ...context, proposalApproval: true }
    );

    if (!exportResult.ok) {
      return exportResult;
    }

    failureStage = "backup";
    const backupSummary = await runDatabaseBackupNow({ ...context, purpose: "before-proposal-approval" });
    const record = buildProposalApprovalRecord({
      calculationIds,
      exportRecordId: exportResult.data.id,
      outputFormat: input.outputFormat ?? "pdf",
      comment: input.comment,
      previewSnapshot,
      backupSummary,
      session
    });
    failureStage = "database-finalization";

    if (buildAllowanceProposalPreview({ calculationIds, payoutDate: input.payoutDate }).payoutFingerprint !== previewSnapshot.payoutFingerprint) {
      throw new Error("출력 중 수당 또는 지급일이 변경되어 결재가 취소되었습니다.");
    }
    if (JSON.stringify(payReview(listApprovedAllowanceCalculationResults(),previewSnapshot.rows)) !== JSON.stringify({changes,pending}))
      throw new Error("출력 중 비교 금액이 바뀌었습니다. 다시 미리보기에서 확인하세요.");
    persistProposalApprovalResult({
      record,
      calculationIds
    });

    return {
      ok: true,
      data: record
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: "ALLOWANCE_PROPOSAL_APPROVAL_FAILED",
      message: buildProposalApprovalFailureMessage({
        stage: failureStage,
        error
      })
    };
  } finally {
    calculationIds.forEach(id => approvalsInProgress.delete(id));
  }
};

export const resetAllowanceProposalApprovalStateForTest = () => {
  const database = getSqliteDatabase();

  if (database && isSqliteStorageReady()) {
    database.exec("DELETE FROM allowance_proposal_approvals;");
  }

  proposalApprovalStore.length = 0;
};
