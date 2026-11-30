import { existsSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  listApprovedAllowanceCalculationResults,
  resetApprovedAllowanceCalculationStateForTest,
  updateAllowanceCalculationStatus
} from "./approved-allowance-calculation-service";
import {
  listAllowanceApprovalHistory,
  resetAllowanceApprovalStateForTest,
  reviewAllowanceCalculations
} from "./allowance-approval-service";
import { approvePerformanceFile } from "./performance-approval-flow-service";
import { resetPerformanceApprovalStateForTest } from "./performance-approval-service";
import {
  getStoredPerformanceFileDetail,
  resetPerformanceFileStorageForTest
} from "./performance-file-storage-service";
import { listPerformanceOverview } from "./performance-management-service";
import {
  prepareReturnedScheduleFixture,
  resetPreparedReturnedScheduleRoot,
  syncPreparedReturnedSchedule,
  testAdminSession
} from "./performance-test-helpers";
import { getSqliteDatabase, resetSqliteStorageForTest } from "./sqlite-storage-service";

const testRootBase = path.resolve(process.cwd(), "artifacts", "tests", "allowance-approval");
const allocatedTestRoots: string[] = [];

const createTestRoot = () => {
  const root = path.resolve(
    testRootBase,
    `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  );

  allocatedTestRoots.push(root);
  return root;
};

describe("allowance-approval-service", () => {
  afterEach(() => {
    resetAllowanceApprovalStateForTest();
    resetPerformanceApprovalStateForTest();
    resetApprovedAllowanceCalculationStateForTest();
    resetPerformanceFileStorageForTest();
    resetSqliteStorageForTest();
    allocatedTestRoots.splice(0).forEach((rootDir) => {
      resetPreparedReturnedScheduleRoot(rootDir);
    });
  });

  it("should reject a site from allowance management and move the approved performance file back to pending", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    const calculations = listApprovedAllowanceCalculationResults();
    expect(calculations).toHaveLength(3);
    expect(calculations.every((record) => record.status === "pending")).toBe(true);

    const approveResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "approved"
      },
      testAdminSession
    );

    expect(approveResult.ok).toBe(true);
    expect(listApprovedAllowanceCalculationResults().every((record) => record.status === "approved")).toBe(
      true
    );

    const rejectResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "rejected",
        comment: "현장 정정 요청",
        syncPerformanceSiteReject: true
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(rejectResult.ok).toBe(true);

    const returnedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(returnedDetail?.directoryType).toBe("pending");
    expect(returnedDetail?.status).toBe("rejected");
    expect(returnedDetail?.filePath).toContain(fixture.pendingDir);
    expect(existsSync(returnedDetail?.filePath ?? "")).toBe(true);

    const rejectedResults = listApprovedAllowanceCalculationResults();
    expect(rejectedResults).toHaveLength(3);
    expect(rejectedResults.every((record) => record.status === "rejected")).toBe(true);

    const pendingOverview = await listPerformanceOverview(
      {
        approvalScope: "pending",
        scheduleMonth: "2026-03"
      },
      {
        pendingDir: fixture.pendingDir,
        approvedDir: fixture.approvedDir
      }
    );

    expect(pendingOverview.rowCount).toBe(3);
    expect(pendingOverview.reapprovalFiles).toHaveLength(1);
    expect(pendingOverview.reapprovalFiles[0]).toMatchObject({
      resolvedApprovedEntryCount: 0,
      reapprovalPendingCount: 3
    });
    expect(pendingOverview.groups[0]?.rows.every((row) => row.reapprovalStatus === "pending")).toBe(
      true
    );

    const approvedOverview = await listPerformanceOverview(
      {
        approvalScope: "approved",
        scheduleMonth: "2026-03"
      },
      {
        pendingDir: fixture.pendingDir,
        approvedDir: fixture.approvedDir
      }
    );

    expect(approvedOverview.rowCount).toBe(0);
    expect(approvedOverview.groups).toHaveLength(0);
  });

  it("should move a pending performance file to approved when approving allowance results", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession
      );

      expect(approvalResult.ok).toBe(true);
    }

    const pendingDetail = getStoredPerformanceFileDetail(detail.id);
    expect(pendingDetail?.directoryType).toBe("pending");
    expect(pendingDetail?.approvedEntryCount).toBe(3);

    const calculations = listApprovedAllowanceCalculationResults();
    const approveResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "approved"
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(approveResult.ok).toBe(true);

    const archivedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(archivedDetail?.directoryType).toBe("approved");
    expect(archivedDetail?.status).toBe("approved");
    expect(archivedDetail?.filePath).toContain(fixture.approvedDir);
    expect(existsSync(archivedDetail?.filePath ?? "")).toBe(true);
    // The allowance-approval archive path must leave the file in-use (is_effective=1) atomically;
    // a dangling non-atomic caller could leave it archived-but-non-effective (invisible to payroll).
    expect(archivedDetail?.isEffective).toBe(true);
    expect(listApprovedAllowanceCalculationResults().every((record) => record.status === "approved")).toBe(
      true
    );
  });

  it("should keep site rejection when the approved performance file is missing", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    const approvedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(approvedDetail?.directoryType).toBe("approved");
    expect(existsSync(approvedDetail?.filePath ?? "")).toBe(true);

    unlinkSync(approvedDetail!.filePath);

    const calculations = listApprovedAllowanceCalculationResults();
    const rejectResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "rejected",
        comment: "승인완료 파일 없음",
        syncPerformanceSiteReject: true
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(rejectResult.ok).toBe(true);

    const returnedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(returnedDetail?.directoryType).toBe("pending");
    expect(returnedDetail?.status).toBe("rejected");
    expect(returnedDetail?.filePath).toContain(fixture.pendingDir);
    expect(existsSync(returnedDetail?.filePath ?? "")).toBe(false);
    expect(listApprovedAllowanceCalculationResults().every((record) => record.status === "rejected")).toBe(
      true
    );
  });

  it("should require a comment when a site rejection syncs performance back to pending", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    const calculations = listApprovedAllowanceCalculationResults();
    const rejectResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "rejected",
        syncPerformanceSiteReject: true
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(rejectResult.ok).toBe(false);
    if (rejectResult.ok) {
      throw new Error("근무지 반려 사유 없이 반려가 완료되었습니다.");
    }
    expect(rejectResult.errorCode).toBe("ALLOWANCE_REVIEW_COMMENT_REQUIRED");
    expect(rejectResult.message).toBe("근무지 반려 사유를 입력해 주세요.");

    const currentDetail = getStoredPerformanceFileDetail(detail.id);

    expect(currentDetail?.directoryType).toBe("approved");
    expect(listApprovedAllowanceCalculationResults().every((record) => record.status === "pending")).toBe(
      true
    );
  });

  it("should block site rejection when a proposal-approved row exists in the same site closeout", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    const calculations = listApprovedAllowanceCalculationResults();
    const lockedCalculation = calculations[0];
    const changeableCalculations = calculations.slice(1);

    expect(lockedCalculation).toBeDefined();
    expect(changeableCalculations).toHaveLength(2);

    updateAllowanceCalculationStatus({
      calculationId: lockedCalculation!.id,
      status: "proposal-approved"
    });

    const rejectResult = await reviewAllowanceCalculations(
      {
        calculationIds: changeableCalculations.map((record) => record.id),
        decision: "rejected",
        comment: "품의 미마감 건 정정",
        syncPerformanceSiteReject: true
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(rejectResult.ok).toBe(false);
    if (rejectResult.ok) {
      throw new Error("품의승인 완료 근무지가 반려되었습니다.");
    }
    expect(rejectResult.errorCode).toBe("ALLOWANCE_SITE_REJECT_PROPOSAL_APPROVED");
    expect(rejectResult.message).toBe("품의 승인으로 마감된 근무지는 근무지 반려를 할 수 없습니다.");

    const currentDetail = getStoredPerformanceFileDetail(detail.id);
    expect(currentDetail?.directoryType).toBe("approved");
    expect(currentDetail?.status).toBe("approved");

    const currentResults = listApprovedAllowanceCalculationResults();
    expect(currentResults.find((record) => record.id === lockedCalculation!.id)?.status).toBe(
      "proposal-approved"
    );
    expect(
      currentResults
        .filter((record) => changeableCalculations.some((item) => item.id === record.id))
        .every((record) => record.status === "pending")
    ).toBe(true);

    const approvedOverview = await listPerformanceOverview(
      {
        approvalScope: "approved",
        scheduleMonth: "2026-03"
      },
      {
        pendingDir: fixture.pendingDir,
        approvedDir: fixture.approvedDir
      }
    );
    expect(approvedOverview.rowCount).toBe(3);
  });

  it("should reapprove a rejected pending file and recreate pending allowance rows for the current cycle", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );
    }

    const rejectResult = await reviewAllowanceCalculations(
      {
        calculationIds: listApprovedAllowanceCalculationResults().map((record) => record.id),
        decision: "rejected",
        comment: "현장 정정 요청",
        syncPerformanceSiteReject: true
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(rejectResult.ok).toBe(true);

    const rejectedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(rejectedDetail?.directoryType).toBe("pending");

    for (const entry of rejectedDetail?.entries ?? []) {
      const reapproveResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(reapproveResult.ok).toBe(true);
    }

    const reapprovedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(reapprovedDetail?.directoryType).toBe("approved");
    expect(reapprovedDetail?.status).toBe("approved");
    expect(reapprovedDetail?.isEffective).toBe(true);
    expect(reapprovedDetail?.filePath).toContain(fixture.approvedDir);

    const currentResults = listApprovedAllowanceCalculationResults();
    expect(currentResults).toHaveLength(3);
    expect(currentResults.every((record) => record.fileId === detail.id)).toBe(true);
    expect(currentResults.every((record) => record.status === "pending")).toBe(true);
  });

  it("should recognize an externally returned approved file as a rejected reapproval cycle", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    const approvedDetail = getStoredPerformanceFileDetail(detail.id);
    expect(approvedDetail?.directoryType).toBe("approved");
    expect(approvedDetail?.filePath).toContain(fixture.approvedDir);

    const rejectAllowanceOnlyResult = await reviewAllowanceCalculations(
      {
        calculationIds: listApprovedAllowanceCalculationResults().map((record) => record.id),
        decision: "rejected",
        comment: "수당 반려 후 파일 수동 이동"
      },
      testAdminSession
    );

    expect(rejectAllowanceOnlyResult.ok).toBe(true);

    const returnedPath = path.resolve(fixture.pendingDir, path.basename(approvedDetail!.filePath));
    renameSync(approvedDetail!.filePath, returnedPath);

    const pendingOverview = await listPerformanceOverview(
      {
        approvalScope: "pending",
        scheduleMonth: "2026-03"
      },
      {
        pendingDir: fixture.pendingDir,
        approvedDir: fixture.approvedDir
      }
    );

    expect(pendingOverview.rowCount).toBe(3);
    expect(pendingOverview.reapprovalFiles).toHaveLength(1);
    expect(pendingOverview.reapprovalFiles[0]).toMatchObject({
      resolvedApprovedEntryCount: 0,
      reapprovalPendingCount: 3
    });
    expect(pendingOverview.groups[0]?.rows.every((row) => row.reapprovalStatus === "pending")).toBe(
      true
    );

    const legalHolidayRow = pendingOverview.groups
      .flatMap((group) => group.rows)
      .find((row) => row.entry.section === "legal-holiday");

    expect(legalHolidayRow).toBeDefined();

    const reapproveResult = await approvePerformanceFile(
      {
        fileId: legalHolidayRow!.fileId,
        entryId: legalHolidayRow!.entryId
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(reapproveResult.ok).toBe(true);
  });

  it("should keep legal holiday rows available across repeated reject and reapproval cycles", async () => {
    const fixture = await prepareReturnedScheduleFixture({
      rootDir: createTestRoot(),
      templateVariant: "sample1"
    });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      const approvalResult = await approvePerformanceFile(
        {
          fileId: detail.id,
          entryId: entry.id
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(approvalResult.ok).toBe(true);
    }

    for (const cycle of [1, 2]) {
      const allowanceApproveResult = await reviewAllowanceCalculations(
        {
          calculationIds: listApprovedAllowanceCalculationResults().map((record) => record.id),
          decision: "approved"
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(allowanceApproveResult.ok).toBe(true);

      const rejectResult = await reviewAllowanceCalculations(
        {
          calculationIds: listApprovedAllowanceCalculationResults().map((record) => record.id),
          decision: "rejected",
          comment: `현장 정정 요청 ${cycle}`,
          syncPerformanceSiteReject: true
        },
        testAdminSession,
        {
          userDataPath: fixture.userDataPath
        }
      );

      expect(rejectResult.ok).toBe(true);

      const pendingOverview = await listPerformanceOverview(
        {
          approvalScope: "pending",
          scheduleMonth: "2026-03"
        },
        {
          pendingDir: fixture.pendingDir,
          approvedDir: fixture.approvedDir
        }
      );
      const rows = pendingOverview.groups.flatMap((group) => group.rows);

      expect(rows).toHaveLength(3);
      expect(rows.some((row) => row.entry.section === "legal-holiday")).toBe(true);
      expect(pendingOverview.reapprovalFiles[0]).toMatchObject({
        resolvedApprovedEntryCount: 0,
        reapprovalPendingCount: 3
      });

      for (const row of rows) {
        const reapproveResult = await approvePerformanceFile(
          {
            fileId: row.fileId,
            entryId: row.entryId
          },
          testAdminSession,
          {
            userDataPath: fixture.userDataPath
          }
        );

        expect(reapproveResult.ok).toBe(true);
      }

      const reapprovedDetail = getStoredPerformanceFileDetail(detail.id);
      expect(reapprovedDetail?.directoryType).toBe("approved");
      expect(reapprovedDetail?.status).toBe("approved");
    }
  });

  it("R4/N3: rejects allowance approval atomically when batch includes unresolved LEGACY-UNKNOWN- without partial writes", async () => {
    const fixture = await prepareReturnedScheduleFixture({ rootDir: createTestRoot(), templateVariant: "sample1" });
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      expect((await approvePerformanceFile({ fileId: detail.id, entryId: entry.id }, testAdminSession, { userDataPath: fixture.userDataPath })).ok).toBe(true);
    }

    const calculations = listApprovedAllowanceCalculationResults();
    expect(calculations.length).toBeGreaterThanOrEqual(2);
    const legacyTarget = calculations[0]!;
    const normalTarget = calculations[1]!;
    const database = getSqliteDatabase()!;
    database
      .prepare("UPDATE allowance_calculations SET employee_code = ? WHERE id = ?")
      .run("LEGACY-UNKNOWN-111122223333", legacyTarget.id);

    const mixedApprove = await reviewAllowanceCalculations(
      {
        calculationIds: [normalTarget.id, legacyTarget.id],
        decision: "approved"
      },
      testAdminSession,
      { userDataPath: fixture.userDataPath }
    );
    expect(mixedApprove.ok).toBe(false);
    if (!mixedApprove.ok) {
      expect(mixedApprove.errorCode).toBe("ALLOWANCE_LEGACY_IDENTITY_UNRESOLVED");
      expect(mixedApprove.message).toContain("LEGACY-UNKNOWN-");
    }
    expect(listAllowanceApprovalHistory()).toHaveLength(0);
    expect(listApprovedAllowanceCalculationResults().find((r) => r.id === normalTarget.id)?.status).toBe("pending");
    expect(listApprovedAllowanceCalculationResults().find((r) => r.id === legacyTarget.id)?.status).toBe("pending");

    // Normal employee calculation alone proceeds normally.
    const normalOnly = await reviewAllowanceCalculations(
      {
        calculationIds: [normalTarget.id],
        decision: "approved"
      },
      testAdminSession,
      { userDataPath: fixture.userDataPath }
    );
    expect(normalOnly.ok).toBe(true);
    expect(listAllowanceApprovalHistory()).toHaveLength(1);
    expect(listApprovedAllowanceCalculationResults().find((r) => r.id === normalTarget.id)?.status).toBe("approved");
  });
});
