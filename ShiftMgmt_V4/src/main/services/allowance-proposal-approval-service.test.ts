import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import { listPerformanceOverview } from "./performance-management-service";
import { checkCloseDocuments, getMonthCloseCheck, inspectMonth } from "./month-close-service";
import { listPerformanceApprovalHistory } from "./performance-approval-service";
import { listStoredPerformanceFileDetails } from "./performance-file-storage-service";

import {
  listApprovedAllowanceCalculationResults,
  setAllowanceCalculationEarlyPayout,
  runApprovedAllowanceCalculation
} from "./approved-allowance-calculation-service";
import {
  listAllowanceApprovalHistory,
  resetAllowanceApprovalStateForTest,
  reviewAllowanceCalculations
} from "./allowance-approval-service";
import {
  approveAllowanceProposal,
  listAllowanceProposalApprovalHistory,
  previewAllowanceProposalApproval,
  resetAllowanceProposalApprovalStateForTest
} from "./allowance-proposal-approval-service";
import {
  listStoredAllowanceDocumentExports,
  resetAllowanceDocumentExportHistoryForTest
} from "./allowance-document-export-history-service";
import { checkDatabaseMigrationRequirements } from "./database-migration-service";
import { exportAllowanceDocuments } from "./allowance-document-export-service";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import { approvePerformanceFile, finalizeReapprovedPerformanceFile } from "./performance-approval-flow-service";
import { resetPerformanceApprovalStateForTest } from "./performance-approval-service";
import {
  saveStoredDocumentTemplateVersion
} from "./operations-storage-service";
import { resetPerformanceFileStorageForTest } from "./performance-file-storage-service";
import {
  prepareReturnedScheduleFixture,
  resetPreparedReturnedScheduleRoot,
  syncPreparedReturnedSchedule,
  testAdminSession
} from "./performance-test-helpers";
import { getSqliteDatabase, resetSqliteStorageForTest } from "./sqlite-storage-service";

const testRoot = path.resolve(process.cwd(), "artifacts", "tests", "allowance-proposal-approval");

const registerDefaultTemplates = () => {
  saveStoredDocumentTemplateVersion({
    templateType: "proposal",
    versionLabel: "품의서 커스텀",
    sourcePath: path.resolve(
      process.cwd(),
      "양식샘플",
      "DT사업1팀 교대근무 조직 연장근로 수당 품의서_수정분.xlsx"
    ),
    status: "approved",
    isDefault: true,
    outputFileNamePattern: "결재품의_{workMonth}.xlsx"
  });
  saveStoredDocumentTemplateVersion({
    templateType: "attachment1",
    versionLabel: "별첨1 커스텀",
    sourcePath: path.resolve(process.cwd(), "양식샘플", "별첨1_샘플.xlsx"),
    status: "approved",
    isDefault: true,
    outputFileNamePattern: "첨부1_{workMonth}.xlsx",
    profileSchemaVersion: "2",
    profile: {
      kind: "attachment1",
      primarySheetName: "별첨1",
      editorSchemaVersion: "2",
      semanticZones: [],
      styleSpec: {},
      fieldMappings: {
        sheetName: "별첨1",
        titleCell: "B2",
        dataStartRow: "8"
      }
    }
  });
  saveStoredDocumentTemplateVersion({
    templateType: "attachment2",
    versionLabel: "별첨2 커스텀",
    sourcePath: path.resolve(process.cwd(), "양식샘플", "별첨2_샘플.xlsx"),
    status: "approved",
    isDefault: true,
    outputFileNamePattern: "첨부2_{workMonth}.xlsx",
    profileSchemaVersion: "2",
    profile: {
      kind: "attachment2",
      primarySheetName: "별첨2",
      editorSchemaVersion: "2",
      semanticZones: [],
      styleSpec: {},
      fieldMappings: {
        sheetName: "별첨2",
        titleCell: "B2",
        dateRangeCell: "F2",
        dataStartRow: "9"
      }
    }
  });
};

const prepareApprovedAllowanceProposalFixture = async () => {
  const fixture = await prepareReturnedScheduleFixture({
    rootDir: testRoot,
    templateVariant: "sample1"
  });
  const detail = await syncPreparedReturnedSchedule(fixture);

  registerDefaultTemplates();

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

  const calculatedIds: string[] = [];
  for (const entry of detail.entries) {
    const calculation = await runApprovedAllowanceCalculation({ entryId: entry.id });

    expect(calculation.ok).toBe(true);
    if (!calculation.ok) {
      throw new Error(calculation.message);
    }

    calculatedIds.push(calculation.data.id);
  }

  const reviewResult = await reviewAllowanceCalculations(
    {
      calculationIds: calculatedIds,
      decision: "approved"
    },
    testAdminSession
  );

  expect(reviewResult.ok).toBe(true);
  expect(listAllowanceApprovalHistory()).toHaveLength(calculatedIds.length);

  const previewResult = previewAllowanceProposalApproval({
    calculationIds: calculatedIds
  });

  expect(previewResult.ok).toBe(true);
  if (!previewResult.ok) {
    throw new Error(previewResult.message);
  }

  return {
    fixture,
    calculatedIds,
    preview: previewResult.data
  };
};

describe("allowance-proposal-approval-service", () => {
  afterEach(() => {
    resetPerformanceApprovalStateForTest();
    resetAllowanceApprovalStateForTest();
    resetAllowanceProposalApprovalStateForTest();
    resetAllowanceDocumentExportHistoryForTest();
    resetPerformanceFileStorageForTest();
    resetSqliteStorageForTest();
    resetPreparedReturnedScheduleRoot(testRoot);
  });

  it("지급일 일괄 조정 실패는 전부 보존하고, 변경 전 미리보기 및 마감 후 재결재를 거부한다", async () => {
    const { fixture, calculatedIds, preview } = await prepareApprovedAllowanceProposalFixture();
    const context = { userDataPath: fixture.userDataPath };
    const [one, other] = listApprovedAllowanceCalculationResults().filter(r => calculatedIds.includes(r.id));
    const first = { calculationId:one.id, earlyPayoutDate:"2026-03-25" };
    const read = () => listApprovedAllowanceCalculationResults().find(r => r.id === one.id)!;
    expect(setAllowanceCalculationEarlyPayout({...first, targets:[one,{...other,signature:"stale"}]}).ok).toBe(false);
    expect(read().earlyPayoutDate).toBeUndefined();
    expect(setAllowanceCalculationEarlyPayout({...first, earlyPayoutDate:"2026-03-32"}).ok).toBe(false);
    expect(setAllowanceCalculationEarlyPayout({...first, earlyPayoutDate:"2026-04-25"}).ok).toBe(false);
    expect(setAllowanceCalculationEarlyPayout({...first, targets:[one]}).ok).toBe(true);
    expect(read()).toMatchObject({earlyPayoutDate:first.earlyPayoutDate,signature:one.signature,snapshot:one.snapshot});
    expect(previewAllowanceProposalApproval({calculationIds:calculatedIds,payoutDate:first.earlyPayoutDate}).ok).toBe(false);
    expect(previewAllowanceProposalApproval({calculationIds:[one.id,one.id]}).ok).toBe(false);
    const stale = await approveAllowanceProposal({calculationIds:calculatedIds, outputFormat:"xlsx",
      payoutFingerprint:preview.payoutFingerprint}, testAdminSession, context);
    expect(stale.ok).toBe(false);
    expect(listStoredAllowanceDocumentExports()).toHaveLength(0);
    const request = {calculationIds:[one.id], payoutDate:first.earlyPayoutDate};
    const next = previewAllowanceProposalApproval(request);
    if (!next.ok) throw new Error(next.message);
    const payload = {...request, payoutFingerprint:next.data.payoutFingerprint, outputFormat:"xlsx" as const};
    const approval = approveAllowanceProposal(payload,testAdminSession,context);
    expect(setAllowanceCalculationEarlyPayout({...first,earlyPayoutDate:null}).ok).toBe(false);
    expect((await approval).ok).toBe(true);
    expect((await approveAllowanceProposal(payload,testAdminSession,context)).ok).toBe(false);
    expect(setAllowanceCalculationEarlyPayout({...first,earlyPayoutDate:null}).ok).toBe(false);
    expect(read().earlyPayoutDate).toBe("2026-03-25");
    expect(listStoredAllowanceDocumentExports()).toHaveLength(1);
    expect(listAllowanceProposalApprovalHistory()[0].previewSnapshot.rows[0].earlyPayoutDate).toBe("2026-03-25");
  });

  it("품의한 연장근무를 덮어쓴 회신은 확정할 수 없고, 다음 빈 행에 추가한 근무만 새로 승인한다", async () => {
    const { fixture, calculatedIds } = await prepareApprovedAllowanceProposalFixture();
    const ctx = { userDataPath: fixture.userDataPath };
    expect((await approveAllowanceProposal({ calculationIds: calculatedIds, outputFormat: "xlsx" },
      testAdminSession, ctx)).ok).toBe(true);
    const paid = listAllowanceProposalApprovalHistory();
    const file = listStoredPerformanceFileDetails().find(item => item.directoryType === "approved")!;
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(file.filePath);
    const sheet = book.getWorksheet("교대 근무 계획표") ?? book.worksheets[0];
    sheet.getCell("BA34").value = "2026-03-26";
    await book.xlsx.writeFile(fixture.filePath);
    const replaced = await syncPreparedReturnedSchedule(fixture);
    const entry = replaced.entries.find(item => item.section === "overtime")!;
    const overview = () => listPerformanceOverview({ scheduleMonth: "2026-03", section: "overtime" });
    const conflict = await overview();
    expect(conflict.reapprovalFiles[0]).toMatchObject({ canFinalize: false, remainingEntryCount: 1 });
    expect(conflict.groups.flatMap(group => group.rows).find(row => row.entryId === entry.id))
      .toMatchObject({ canApprove: false, changeLockedReason: expect.stringMatching(/34행.*빈 행/) });
    const denied = { ok: false, message: expect.stringMatching(/34행.*빈 행/) };
    expect(await approvePerformanceFile({fileId: replaced.id, entryId: entry.id}, testAdminSession, ctx)).toMatchObject(denied);
    expect(await finalizeReapprovedPerformanceFile({fileId: replaced.id}, testAdminSession, ctx)).toMatchObject(denied);
    expect(existsSync(fixture.filePath)).toBe(true);
    for (const col of ["BA","BC","BD","BE","BF","BG","BH","BJ"]) {
      sheet.getCell(col + "35").value = sheet.getCell(col + "34").value;
    }
    sheet.getCell("BA34").value = "2026-03-03";
    await book.xlsx.writeFile(fixture.filePath);
    const fixed = await syncPreparedReturnedSchedule(fixture);
    const added = fixed.entries.find(item => item.workDate === "2026-03-26")!;
    expect(added.sourceRowNumber).toBe(35);
    expect((await approvePerformanceFile({fileId: fixed.id, entryId: added.id}, testAdminSession, ctx)).ok).toBe(true);
    expect((await overview()).reapprovalFiles[0]?.canFinalize).toBe(true);
    expect((await finalizeReapprovedPerformanceFile({fileId: fixed.id}, testAdminSession, ctx)).ok).toBe(true);
    expect(listAllowanceProposalApprovalHistory()).toEqual(paid);
    expect(listApprovedAllowanceCalculationResults().filter(row => row.status === "proposal-approved")
      .map(row => row.id).sort()).toEqual([...calculatedIds].sort());
  }, 60_000);

  it("월 마감 점검은 새 파일을 읽기만 하고 직접 조회한 실적과 미승인을 구분한다", async () => {
    const fixture = await prepareReturnedScheduleFixture({rootDir:testRoot});
    await expect(getMonthCloseCheck("2026-13",fixture.userDataPath)).rejects.toThrow("근무월");
    const before = await inspectMonth("2026-03",fixture);
    const unavailable = await inspectMonth("2026-03",{...fixture,pendingDir:path.join(testRoot,"missing")});
    expect(unavailable.notices).toContainEqual(expect.objectContaining({label:"대기 폴더 확인 필요"}));
    expect(existsSync(path.join(testRoot,"missing"))).toBe(false);
    expect(before.sites.find(site => site.name === fixture.siteName)).toMatchObject({returned:false,exported:true});
    expect(before.notices).toContainEqual(expect.objectContaining({label:"회신 파일 확인"}));
    expect(listStoredPerformanceFileDetails()).toEqual([]);
    const detail = await syncPreparedReturnedSchedule(fixture);
    const saved = listStoredPerformanceFileDetails();
    const received = await inspectMonth("2026-03",fixture);
    expect(received.notices).toEqual([]);
    expect(received.sites.find(site => site.name === fixture.siteName)).toMatchObject({
      returned:true,pending:detail.entries.length,approved:0,amount:0
    });
    expect((await inspectMonth("2026-04",fixture)).sites.every(site=>!site.returned)).toBe(true);
    expect(listStoredPerformanceFileDetails()).toEqual(saved);
    expect(listPerformanceApprovalHistory()).toHaveLength(0);
    expect(listApprovedAllowanceCalculationResults()).toHaveLength(0);
    // An output for an older schedule must not mark the current schedule as exported.
    const db = getSqliteDatabase()!;
    expect(db.prepare("UPDATE schedule_plan_exports SET schedule_id = 'older-version' WHERE site_name = ?")
      .run(fixture.siteName).changes).toBeGreaterThan(0);
    const newer = (await inspectMonth("2026-03",fixture)).sites.find(site=>site.name===fixture.siteName)!;
    expect(newer.exported).toBe(false);
    expect(newer.issues).toContainEqual(expect.objectContaining({label:"근무표 미출력"}));
  });

  it("월 마감 점검은 미품의·부분 결재·출력 파일 누락을 구분하고 같은 대상 재출력을 확인한다", async () => {
    const {fixture,calculatedIds} = await prepareApprovedAllowanceProposalFixture();
    const context = {userDataPath:fixture.userDataPath};
    const read = async () => (await inspectMonth("2026-03",fixture)).sites.find(site=>site.name===fixture.siteName)!;
    expect(calculatedIds.length).toBeGreaterThan(1);
    expect((await read()).awaitingProposal).toBe(calculatedIds.length);
    const approve = async (ids:string[]) => {
      const result = await approveAllowanceProposal({calculationIds:ids,outputFormat:"xlsx"},testAdminSession,context);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    const first = await approve(calculatedIds.slice(0,1));
    expect(await read()).toMatchObject({finalized:1,documented:1,awaitingProposal:calculatedIds.length-1});
    await approve(calculatedIds.slice(1));
    const complete = await read();
    expect(complete).toMatchObject({finalized:calculatedIds.length,documented:calculatedIds.length,issues:[]});
    expect(complete.finalizedAmount).toBe(complete.amount);
    const doc = listStoredAllowanceDocumentExports().find(item=>item.id===first.exportRecordId)!;
    const file = doc.attachment2Path;
    expect(path.resolve(file).startsWith(testRoot + path.sep)).toBe(true);
    unlinkSync(file);
    const history = listAllowanceProposalApprovalHistory();
    expect((await read()).issues).toContainEqual(expect.objectContaining({label:"별첨 2 확인"}));
    expect(listAllowanceProposalApprovalHistory()).toEqual(history);
    const reprinted = await exportAllowanceDocuments({calculationIds:first.calculationIds,outputFormat:"xlsx"},context);
    expect(reprinted.ok).toBe(true);
    expect((await read()).issues).toEqual([]);
    const row = {...complete,issues:[],documented:0,finalized:0,finalizedAmount:0,amount:0};
    const wrong = {...first,totalAllowanceAmount:first.totalAllowanceAmount+1};
    const report = await inspectMonth("2026-03",fixture);
    await checkCloseDocuments(report,()=>row,listApprovedAllowanceCalculationResults(),[wrong],listStoredAllowanceDocumentExports());
    expect(row.issues).toContainEqual(expect.objectContaining({label:"품의 건수·금액 확인"}));
    expect(row.documented).toBe(0);
  });

  it("should review allowances, preview the proposal, and finalize proposal approval with backup", async () => {
    const { fixture, calculatedIds, preview } = await prepareApprovedAllowanceProposalFixture();

    expect(preview.calculationCount).toBe(calculatedIds.length);
    expect(preview.totalAllowanceAmount).toBeGreaterThan(0);

    const proposalResult = await approveAllowanceProposal(
      {
        calculationIds: calculatedIds,
        comment: "월 마감 승인",
        outputFormat: "xlsx"
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    expect(proposalResult.ok).toBe(true);
    if (!proposalResult.ok) {
      return;
    }

    expect(proposalResult.data.outputFormat).toBe("xlsx");
    expect(proposalResult.data.comment).toBe("월 마감 승인");
    expect(existsSync(proposalResult.data.backupSummary.jsonBackupPath)).toBe(true);
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(1);

    const latestStatuses = listApprovedAllowanceCalculationResults()
      .filter((record) => calculatedIds.includes(record.id))
      .map((record) => record.status);

    expect(latestStatuses).toEqual(Array.from({ length: calculatedIds.length }, () => "proposal-approved"));
  });

  it.each([false, true])("resumes an approval after backup failure, with an edited output: %s", async (edited) => {
    const { fixture, calculatedIds } = await prepareApprovedAllowanceProposalFixture();
    const context = { userDataPath: fixture.userDataPath };
    const input = { calculationIds: calculatedIds, outputFormat: "xlsx" as const };
    const directory = getStoredAppSettingsSnapshot(context).databaseBackupDir;
    mkdirSync(directory, { recursive: true });
    const blocked = path.join(directory, "json");
    writeFileSync(blocked, "test", { flag: "wx" });
    const manual = await exportAllowanceDocuments(input, context);
    if (!manual.ok) throw new Error(manual.message);
    const first = await approveAllowanceProposal(input, testAdminSession, context);
    expect(first).toMatchObject({ ok: false, message: expect.stringContaining("백업") });
    const original = listStoredAllowanceDocumentExports().find(row => row.id !== manual.data.id)!;
    expect(original).toBeDefined();
    expect(listStoredAllowanceDocumentExports()).toHaveLength(2);
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(0);
    if (edited) writeFileSync(original.attachment1Path, "사용자가 수정한 사본");
    unlinkSync(blocked);
    const results = await Promise.all([
      approveAllowanceProposal({ ...input, calculationIds: [...calculatedIds].reverse() }, testAdminSession, context),
      approveAllowanceProposal(input, testAdminSession, context)
    ]);
    expect(results.map(item => item.ok)).toEqual([true, false]);
    const result = results[0];
    if (!result.ok) throw new Error(result.message);
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(1);
    expect(listStoredAllowanceDocumentExports()).toHaveLength(edited ? 3 : 2);
    expect(result.data.exportRecordId === original.id).toBe(!edited);
    if (edited) expect(readFileSync(original.attachment1Path, "utf8")).toBe("사용자가 수정한 사본");
    const backupFilePath = result.data.backupSummary.jsonBackupPath;
    const snapshot = JSON.parse(readFileSync(backupFilePath, "utf8"));
    expect(snapshot.purpose).toBe("before-proposal-approval");
    expect(snapshot.tables.allowance_proposal_approvals).toHaveLength(0);
    expect(checkDatabaseMigrationRequirements({ backupFilePath }).details.join(" ")).toContain("품의 최종 승인 직전");
  });

  it("should roll back proposal approval DB changes when finalization fails after export and backup", async () => {
    const { fixture, calculatedIds } = await prepareApprovedAllowanceProposalFixture();
    const database = getSqliteDatabase();

    expect(database).not.toBeNull();
    if (!database) {
      return;
    }

    database.exec("DROP TRIGGER IF EXISTS test_abort_allowance_proposal_finalize;");
    database.exec(`
      CREATE TRIGGER test_abort_allowance_proposal_finalize
      BEFORE UPDATE OF status ON allowance_calculations
      WHEN OLD.id = '${calculatedIds[0]}' AND NEW.status = 'proposal-approved'
      BEGIN
        SELECT RAISE(ABORT, 'proposal approval status update failed');
      END;
    `);

    const proposalResult = await approveAllowanceProposal(
      {
        calculationIds: calculatedIds,
        comment: "월 마감 승인",
        outputFormat: "xlsx"
      },
      testAdminSession,
      {
        userDataPath: fixture.userDataPath
      }
    );

    database.exec("DROP TRIGGER IF EXISTS test_abort_allowance_proposal_finalize;");

    expect(proposalResult.ok).toBe(false);
    if (proposalResult.ok) {
      return;
    }

    expect(proposalResult.errorCode).toBe("ALLOWANCE_PROPOSAL_APPROVAL_FAILED");
    expect(proposalResult.message).toContain(
      "품의 문서 출력과 백업은 완료되었지만 DB 반영에 실패했습니다."
    );
    expect(proposalResult.message).toContain("품의 이력과 출력 폴더, 백업 파일을 먼저 확인");
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(0);

    const latestStatuses = listApprovedAllowanceCalculationResults()
      .filter((record) => calculatedIds.includes(record.id))
      .map((record) => record.status);

    expect(latestStatuses).toEqual(Array.from({ length: calculatedIds.length }, () => "approved"));
  });

  it("R4/N3: blocks proposal preview and approval on mixed LEGACY-UNKNOWN- batches with zero export, backup, or DB side effects", async () => {
    const fixture = await prepareReturnedScheduleFixture({ rootDir: path.join(testRoot, `mixed-legacy-${Date.now()}`), templateVariant: "sample1" });
    registerDefaultTemplates();
    const detail = await syncPreparedReturnedSchedule(fixture);

    for (const entry of detail.entries) {
      expect((await approvePerformanceFile({ fileId: detail.id, entryId: entry.id }, testAdminSession, { userDataPath: fixture.userDataPath })).ok).toBe(true);
    }

    const calculations = listApprovedAllowanceCalculationResults();
    expect(calculations.length).toBeGreaterThanOrEqual(2);
    const approveResult = await reviewAllowanceCalculations(
      {
        calculationIds: calculations.map((record) => record.id),
        decision: "approved"
      },
      testAdminSession,
      { userDataPath: fixture.userDataPath }
    );
    expect(approveResult.ok).toBe(true);

    const legacyTarget = calculations[0]!;
    const normalTarget = calculations[1]!;
    const database = getSqliteDatabase()!;
    database
      .prepare("UPDATE allowance_calculations SET employee_code = ? WHERE id = ?")
      .run("LEGACY-UNKNOWN-DEAD1234BEEF", legacyTarget.id);

    const settings = getStoredAppSettingsSnapshot({ userDataPath: fixture.userDataPath });
    const beforeBackupFiles = existsSync(settings.databaseBackupDir) ? readdirSync(settings.databaseBackupDir) : [];
    const beforeExportFiles = existsSync(settings.allowanceProposalExportDir) ? readdirSync(settings.allowanceProposalExportDir) : [];

    const previewResult = previewAllowanceProposalApproval({
      calculationIds: [normalTarget.id, legacyTarget.id]
    });
    expect(previewResult.ok).toBe(false);
    if (!previewResult.ok) {
      expect(previewResult.errorCode).toBe("ALLOWANCE_PROPOSAL_PREVIEW_FAILED");
      expect(previewResult.message).toContain("LEGACY-UNKNOWN-");
    }

    const proposalResult = await approveAllowanceProposal(
      {
        calculationIds: [normalTarget.id, legacyTarget.id],
        outputFormat: "pdf",
        comment: "미해결 임시번호 혼합 차단 검증"
      },
      testAdminSession,
      { userDataPath: fixture.userDataPath }
    );
    expect(proposalResult.ok).toBe(false);
    if (!proposalResult.ok) {
      expect(proposalResult.errorCode).toBe("ALLOWANCE_PROPOSAL_APPROVAL_FAILED");
      expect(proposalResult.message).toContain("LEGACY-UNKNOWN-");
    }

    expect(listStoredAllowanceDocumentExports()).toHaveLength(0);
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(0);
    expect(existsSync(settings.databaseBackupDir) ? readdirSync(settings.databaseBackupDir) : []).toEqual(beforeBackupFiles);
    expect(existsSync(settings.allowanceProposalExportDir) ? readdirSync(settings.allowanceProposalExportDir) : []).toEqual(beforeExportFiles);
    expect(listApprovedAllowanceCalculationResults().find((r) => r.id === normalTarget.id)?.status).toBe("approved");
    expect(listApprovedAllowanceCalculationResults().find((r) => r.id === legacyTarget.id)?.status).toBe("approved");
  });
});
