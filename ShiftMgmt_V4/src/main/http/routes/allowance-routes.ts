import { payrollReview } from "../../services/payroll-review-service";
import { historicalReview } from "../../services/historical-review";
import { runIpcAction } from "../../ipc/ipc-handler-helpers";
import type {
  AllowanceApprovedCalculationInput,
  AllowanceDocumentExportInput,
  AllowanceEarlyPayoutInput,
  AllowancePreviewInput,
  AllowanceDocumentFolderInput,
} from "../../../shared/bridge/contracts";
import type {
  AllowanceProposalApprovalInput,
  AllowanceReviewActionInput,
} from "../../../shared/domain/allowance-workflow";
import {
  listAllowanceApprovalHistory,
  reviewAllowanceCalculations,
} from "../../services/allowance-approval-service";
import { exportAllowanceDocuments } from "../../services/allowance-document-export-service";
import { listStoredAllowanceDocumentExports } from "../../services/allowance-document-export-history-service";
import { openAllowanceDocumentFolder } from "../../services/allowance-document-folder-service";
import { cancelWorkConfirmation, confirmWorkWarning, getMonthCloseCheck, inspectPrintedDocuments } from "../../services/month-close-service";
import { previewAllowanceCalculation } from "../../services/allowance-preview-service";
import {
  approveAllowanceProposal,
  listAllowanceProposalApprovalHistory,
  previewAllowanceProposalApproval,
} from "../../services/allowance-proposal-approval-service";
import {
  listAllowanceCalculationHistory,
  listApprovedAllowanceCalculationResults,
  listApprovedAllowanceTargets,
  runApprovedAllowanceCalculation,
  setAllowanceCalculationEarlyPayout,
} from "../../services/approved-allowance-calculation-service";
import {
  createIpcSuccess,
  runIpcResultAction,
  type IpcActivityInput,
} from "../../ipc/ipc-handler-helpers";
import type { RequestContext } from "../api-types";
import type { RouteRegistry } from "../route-registry";
import type { SessionManager } from "../session";

const trackSuccess = (
  context: RequestContext,
  sessionManager: SessionManager,
  input: Omit<IpcActivityInput, "session">,
) => ({
  input: {
    ...input,
    session: context.session,
  },
  recordSuccessfulActivity: <T extends { ok: boolean }>(result: T, activity: IpcActivityInput) => {
    if (result.ok && (activity.actionType==="work-warning-confirm" || activity.actionType==="work-warning-cancel") &&
        (result as {data?:{noPaymentCode?:string}}).data?.noPaymentCode) {
      const cancel=activity.actionType==="work-warning-cancel";
      return sessionManager.recordSuccessfulActivity(result,{
        ...activity, actionType:cancel ? "no-payment-cancel" : "no-payment-confirm",
        details:"지급 대상 없음 확인"+(cancel?" 취소":"")+" · 월 마감 점검에서 확인 이력 보기"
      });
    }
    return sessionManager.recordSuccessfulActivity(result, activity);
  },
});

export const registerAllowanceRoutes = (
  registry: RouteRegistry,
  sessionManager: SessionManager,
): void => {
  registry.register("allowance:open-document-folder", (args, context) => openAllowanceDocumentFolder(
    args[0] as AllowanceDocumentFolderInput,
    async folder => (await context.dialogBridge.showDialog({ operation: "openPath", path: folder }, context.signal)).ok,
  ));
  // 1. allowance:run-approved-calculation
  registry.register("allowance:run-approved-calculation", async (args, context) => {
    const input = args[0] as AllowanceApprovedCalculationInput;
    return runIpcResultAction({
      action: () => runApprovedAllowanceCalculation(input),
      activity: trackSuccess(context, sessionManager, {
        actionType: "allowance-calculate",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details: "승인 실적 기반 수당 계산",
      }),
    });
  });

  // 2. allowance:list-results
  registry.register("allowance:list-results", () =>
    createIpcSuccess(listApprovedAllowanceCalculationResults()),
  );
  registry.register("allowance:payroll-review", args=>runIpcAction({
    action:()=>payrollReview(args[0] as Parameters<typeof payrollReview>[0]),
    errorCode:"PAYROLL_REVIEW_FAILED",
    getErrorMessage:error=>error instanceof Error && /[가-힣]/.test(error.message) ? error.message :
      "급여를 대조할 수 없습니다. 입력 양식과 급여일을 확인하세요."
  }));
  registry.register("allowance:historical-review",()=>createIpcSuccess(historicalReview()));
  registry.register("allowance:month-close-check", async (args, context) =>
    createIpcSuccess(await getMonthCloseCheck(args[0], context.dataDir))
  );
  registry.register("allowance:inspect-printed-documents",async args=>createIpcSuccess(await inspectPrintedDocuments(args[0])));
  registry.register("allowance:confirm-work-warning", (args,context) => runIpcResultAction({
    action:()=>confirmWorkWarning(args[0],context.session!,context.dataDir),
    activity:trackSuccess(context,sessionManager,{
      actionType:"work-warning-confirm",routeKey:"allowance",routeLabel:"수당 관리",
      details:"정상 근무 확인 · 월 마감 점검에서 확인 이력 보기"
    })
  }));

  registry.register("allowance:cancel-work-confirmation", (args,context) => runIpcResultAction({
    action:()=>Promise.resolve(cancelWorkConfirmation(args[0],context.session!)),
    activity:trackSuccess(context,sessionManager,{
      actionType:"work-warning-cancel",routeKey:"allowance",routeLabel:"수당 관리",
      details:"정상 근무 확인 취소 · 월 마감 점검에서 확인 이력 보기"
    })
  }));

  // 3. allowance:list-history
  registry.register("allowance:list-history", () =>
    createIpcSuccess(listAllowanceCalculationHistory()),
  );

  // 4. allowance:set-early-payout
  registry.register("allowance:set-early-payout", async (args, context) => {
    const input = args[0] as AllowanceEarlyPayoutInput;
    return runIpcResultAction({
      action: () => Promise.resolve(setAllowanceCalculationEarlyPayout(input)),
      activity: trackSuccess(context, sessionManager, {
        actionType: "allowance-early-payout",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details: `지급일 조정 ${input.targets?.length ?? 1}건 · ${input.earlyPayoutDate || "정규 지급 복귀"}`,
      }),
    });
  });

  // 5. allowance:review-calculations
  registry.register("allowance:review-calculations", async (args, context) => {
    const input = args[0] as AllowanceReviewActionInput;
    return runIpcResultAction({
      action: () =>
        reviewAllowanceCalculations(input, context.session!, {
          userDataPath: context.dataDir,
          env: process.env,
        }),
      activity: trackSuccess(context, sessionManager, {
        actionType: input.decision === "rejected" ? "allowance-reject" : "allowance-approve",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details:
          input.decision === "rejected"
            ? `${input.syncPerformanceSiteReject ? "근무지 반려" : "수당 반려"} ${
                input.calculationIds.length
              }건${input.syncPerformanceSiteReject ? " · 재승인 복귀" : ""}`
            : `수당 승인 ${input.calculationIds.length}건`,
      }),
    });
  });

  // 6. allowance:list-approval-history
  registry.register("allowance:list-approval-history", () =>
    createIpcSuccess(listAllowanceApprovalHistory()),
  );

  // 7. allowance:list-approved-targets
  registry.register("allowance:list-approved-targets", () =>
    createIpcSuccess(listApprovedAllowanceTargets()),
  );

  // 8. allowance:export-documents
  registry.register("allowance:export-documents", async (args, context) => {
    const input = args[0] as AllowanceDocumentExportInput;
    return runIpcResultAction({
      action: () =>
        exportAllowanceDocuments(input, {
          userDataPath: context.dataDir,
        }),
      activity: trackSuccess(context, sessionManager, {
        actionType: "allowance-export",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details: `품의서/별첨 출력 · ${input.outputFormat === "pdf" ? "PDF" : "Excel"}`,
      }),
    });
  });

  // 9. allowance:list-document-exports
  registry.register("allowance:list-document-exports", () =>
    createIpcSuccess(listStoredAllowanceDocumentExports()),
  );

  // 10. allowance:preview-proposal
  registry.register("allowance:preview-proposal", async (args, context) => {
    const input = args[0] as { calculationIds: string[] };
    return runIpcResultAction({
      action: () => Promise.resolve(previewAllowanceProposalApproval(input)),
      activity: trackSuccess(context, sessionManager, {
        actionType: "allowance-proposal-preview",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details: `품의 미리보기 ${input.calculationIds.length}건`,
      }),
    });
  });

  // 11. allowance:approve-proposal
  registry.register("allowance:approve-proposal", async (args, context) => {
    const input = args[0] as AllowanceProposalApprovalInput;
    return runIpcResultAction({
      action: () =>
        approveAllowanceProposal(input, context.session!, {
          userDataPath: context.dataDir,
        }),
      activity: trackSuccess(context, sessionManager, {
        actionType: "allowance-proposal-approve",
        routeKey: "allowance",
        routeLabel: "수당 관리",
        details: `품의 승인 ${input.calculationIds.length}건 · ${
          input.outputFormat === "xlsx" ? "Excel" : "PDF"
        }`,
      }),
    });
  });

  // 12. allowance:list-proposal-approvals
  registry.register("allowance:list-proposal-approvals", () =>
    createIpcSuccess(listAllowanceProposalApprovalHistory()),
  );

  // 13. allowance:preview-calculation
  registry.register("allowance:preview-calculation", async (args) => {
    const input = args[0] as AllowancePreviewInput;
    return runIpcResultAction({
      action: () => Promise.resolve(previewAllowanceCalculation(input)),
    });
  });
};
