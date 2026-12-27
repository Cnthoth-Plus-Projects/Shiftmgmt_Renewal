import { payrollReview } from "./payroll-review-service";
import { historicalReview } from "./historical-review";
import { openAllowanceDocumentFolder } from "./allowance-document-folder-service";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import ExcelJS from "exceljs";
import { afterEach, describe, expect, it } from "vitest";
import { listPerformanceOverview } from "./performance-management-service";
import { checkSettledOvertime, inspectOvertimeMonth } from "./overtime-overlap-service";
import { cancelWorkConfirmation, checkCloseDocuments, confirmWorkWarning, getMonthCloseCheck, inspectMonth } from "./month-close-service";
import { documentHashes, validateCloseEvidence, workConfirmationHistory, workConfirmations } from "./close-evidence";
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
import { checkDatabaseMigrationRequirements, previewDatabaseMigrationUpdate, runDatabaseMigrationUpdate } from "./database-migration-service";
import { runDatabaseBackupNow } from "./database-backup-service";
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

  it("이번 달 대상 없음은 권한과 현재 자료를 검증하고 취소 및 새 회신 시 재확인하며 결재 원본을 보존한다", async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const userDataPath=fixture.userDataPath;
    expect((await approveAllowanceProposal({calculationIds:calculatedIds,outputFormat:"xlsx"},testAdminSession,{userDataPath})).ok).toBe(true);
    const history=listAllowanceProposalApprovalHistory();
    const month="2026-04";
    const read=()=>getMonthCloseCheck(month,userDataPath);
    const first=(await read()).missingPerformance![0];
    expect(first?.reviewKey).toBeTruthy();
    const request={month,key:first.reviewKey!,noPayment:true};
    const confirm=()=>confirmWorkWarning(request,testAdminSession,userDataPath);
    const operator={...testAdminSession,role:"operator" as const};
    expect((await confirmWorkWarning(request,operator,userDataPath)).ok).toBe(false);
    expect((await confirmWorkWarning({...request,month:"2026-05"},testAdminSession,userDataPath)).ok).toBe(false);
    const result=await confirm();
    if(!result.ok) throw Error(result.message);
    expect(result.data.noPaymentCode).toBe(first.code);
    expect((await read()).confirmedNoPayment).toContain(request.key);
    expect((await read()).missingPerformance?.some(r=>r.code===first.code)).toBe(false);
    expect((await confirm()).ok).toBe(false);
    const undo={...request,confirmationId:result.data.confirmationId};
    expect(cancelWorkConfirmation(undo,operator).ok).toBe(false);
    expect(cancelWorkConfirmation(undo,testAdminSession).ok).toBe(true);
    expect((await read()).missingPerformance?.find(r=>r.code===first.code)?.reviewKey).toBe(request.key);
    expect((await confirm()).ok).toBe(true);
    expect(cancelWorkConfirmation(undo,testAdminSession).ok).toBe(false);
    const db=getSqliteDatabase()!;
    db.prepare("UPDATE performance_files SET schedule_month=?,site_name=?").run(month,"다른 근무지");
    expect((await read()).confirmedNoPayment).toContain(request.key);
    db.prepare("UPDATE performance_files SET site_name=?").run(fixture.siteName);
    const reopened=await read();
    const updated=reopened.missingPerformance?.find(r=>r.code===first.code);
    expect(updated?.recheck).toBe(true);
    expect(updated?.reviewKey).not.toBe(request.key);
    expect((await confirm()).ok).toBe(false);
    expect(listAllowanceProposalApprovalHistory()).toEqual(history);
  });

  it("급여 대조는 결재한 인원과 금액을 그대로 출력하고 자료가 바뀌면 출력을 막는다", async () => {
    const { fixture, calculatedIds } = await prepareApprovedAllowanceProposalFixture();
    expect((await approveAllowanceProposal({calculationIds:calculatedIds,outputFormat:"xlsx"},
      testAdminSession,{userDataPath:fixture.userDataPath})).ok).toBe(true);
    const approved=listAllowanceProposalApprovalHistory();
    const totals=new Map<string,number>();
    for (const row of approved[0].previewSnapshot.rows)
      totals.set(row.employeeCode,(totals.get(row.employeeCode)??0)+row.totalAllowanceAmount);
    const date="2026-04-25";
    const book=new ExcelJS.Workbook();
    const sheet=book.addWorksheet("급여");
    sheet.addRow(["사번","지급일","수당액"]);
    for (const [code,amount] of totals) sheet.addRow([code,date,amount]);
    const encode=async()=>Buffer.from(await book.xlsx.writeBuffer()).toString("base64");
    const file=await encode();
    const result=await payrollReview({date,format:"review",file});
    expect(result.lines).toHaveLength(totals.size);
    expect(result.lines.every(l=>l.status==="일치" && l.sources[0].proposalId===approved[0].id)).toBe(true);
    expect(result.expected).toBe(approved[0].totalAllowanceAmount);
    const requested={date,format:"xlsx" as const,file,fingerprint:result.fingerprint};
    const output=await payrollReview(requested);
    const reopened=new ExcelJS.Workbook();
    await reopened.xlsx.load(Buffer.from(output.download!,"base64"));
    expect(reopened.worksheets[0].lastRow!.getCell(8).value).toBe(result.expected);
    sheet.getCell("C2").value=Number(sheet.getCell("C2").value)+1;
    await expect(payrollReview({...requested,file:await encode()})).rejects.toThrow("다시 대조");
    expect(listAllowanceProposalApprovalHistory()).toEqual(approved);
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

  it("조기 품의한 연장근무를 지우고 다른 행으로 옮기거나 일부만 다시 적어도 재승인하지 않는다", async () => {
    const { fixture } = await prepareApprovedAllowanceProposalFixture();
    const ctx = { userDataPath: fixture.userDataPath };
    const prior = listApprovedAllowanceCalculationResults().find(item => item.workType === "overtime")!;
    const payout = "2026-03-25";
    expect(setAllowanceCalculationEarlyPayout({ calculationId: prior.id, earlyPayoutDate: payout, targets: [prior] }).ok).toBe(true);
    expect((await approveAllowanceProposal({ calculationIds: [prior.id], outputFormat: "xlsx" }, testAdminSession, ctx)).ok).toBe(true);
    const history = listAllowanceProposalApprovalHistory();
    const approvals = listPerformanceApprovalHistory();
    const archived = listStoredPerformanceFileDetails().find(item => item.directoryType === "approved")!;
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(archived.filePath);
    const sheet = book.getWorksheet("교대 근무 계획표") ?? book.worksheets[0];
    for (const col of ["BA","BC","BD","BE","BF","BG","BH","BJ"]) {
      sheet.getCell(col + "35").value = sheet.getCell(col + "34").value;
      sheet.getCell(col + "34").value = null;
    }
    for (const [date, start, end, overlap] of [
      ["2026-03-03", 20, 1, 300], ["2026-03-03", 19, 21, 60], ["2026-03-04", 0, 2, 60]
    ] as const) {
      sheet.getCell("BA35").value = date;
      sheet.getCell("BC35").value = start;
      sheet.getCell("BE35").value = end;
      await book.xlsx.writeFile(fixture.filePath);
      const file = await syncPreparedReturnedSchedule(fixture);
      const entry = file.entries.find(item => item.section === "overtime")!;
      expect(entry.sourceRowNumber).toBe(35);
      const overview = await listPerformanceOverview({scheduleMonth: "2026-03", section: "overtime"});
      const row = overview.groups.flatMap(group => group.rows).find(item => item.entryId === entry.id);
      expect(row).toMatchObject({canApprove:false, overtimeConflicts:[{
        payoutDate:payout, amount:prior.snapshot.totalAllowanceAmount, overlapMinutes:overlap, sourceRow:34
      }]});
      expect(row?.entry.alerts).toContainEqual({severity:"error",message:expect.stringContaining(payout)});
      const input = {fileId:file.id,entryId:entry.id,manualHourlyRate:25000};
      expect(await approvePerformanceFile(input,testAdminSession,ctx))
        .toMatchObject({ok:false,message:expect.stringContaining(payout)});
      expect((await finalizeReapprovedPerformanceFile({fileId:file.id},testAdminSession,ctx)).ok).toBe(false);
      expect(listPerformanceApprovalHistory()).toEqual(approvals);
      expect(listAllowanceProposalApprovalHistory()).toEqual(history);
    }

    // Sorting a new entry ahead of the old one changes both physical row numbers.
    for (const col of ["BA","BC","BD","BE","BF","BG","BH","BJ"]) {
      sheet.getCell(col + "34").value = sheet.getCell(col + "35").value;
    }
    sheet.getCell("BA34").value = "2026-03-02";
    sheet.getCell("BA35").value = "2026-03-03";
    sheet.getCell("BC35").value = 20;
    sheet.getCell("BE35").value = 1;
    await book.xlsx.writeFile(fixture.filePath);
    const sorted = await syncPreparedReturnedSchedule(fixture);
    const shifted = sorted.entries.find(item => item.section === "overtime" && item.sourceRowNumber === 35)!;
    expect(await approvePerformanceFile({fileId:sorted.id,entryId:shifted.id},testAdminSession,ctx))
      .toMatchObject({ok:false,message:expect.stringContaining("300분")});
    const close = await inspectMonth("2026-03", fixture);
    expect(close.sites.flatMap(site => site.issues).some(i => i.label.includes("겹치는 연장근무"))).toBe(true);

    // Restore the original, then add a real shift at the exact end of the paid interval.
    sheet.getCell("BA34").value = "2026-03-03";
    sheet.getCell("BC34").value = 20;
    sheet.getCell("BE34").value = 1;
    sheet.getCell("BA35").value = "2026-03-04";
    sheet.getCell("BC35").value = 1;
    sheet.getCell("BE35").value = 2;
    await book.xlsx.writeFile(fixture.filePath);
    const corrected = await syncPreparedReturnedSchedule(fixture);
    const adjacent = corrected.entries.find(item => item.section === "overtime" && item.sourceRowNumber === 35)!;
    expect((await approvePerformanceFile({fileId:corrected.id,entryId:adjacent.id},testAdminSession,ctx)).ok).toBe(true);
    expect(listAllowanceProposalApprovalHistory()).toEqual(history);
  }, 60_000);

  it("이미 승인한 다른 행의 중복도 일괄 검토·품의·출력과 월 마감에서 대조한다", async () => {
    const {fixture} = await prepareApprovedAllowanceProposalFixture();
    const ctx = {userDataPath:fixture.userDataPath};
    const original = listApprovedAllowanceCalculationResults().find(row => row.workType === "overtime")!;
    const file = listStoredPerformanceFileDetails().find(item => item.directoryType === "approved")!;
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(file.filePath);
    const sheet = book.getWorksheet("교대 근무 계획표") ?? book.worksheets[0];
    for (const col of ["BA","BC","BD","BE","BF","BG","BH","BJ"]) {
      sheet.getCell(col + "35").value = sheet.getCell(col + "34").value;
      sheet.getCell(col + "34").value = null;
    }
    await book.xlsx.writeFile(fixture.filePath);
    const moved = await syncPreparedReturnedSchedule(fixture);
    const entry = moved.entries.find(row => row.section === "overtime")!;
    expect((await approvePerformanceFile({fileId:moved.id,entryId:entry.id},testAdminSession,ctx)).ok).toBe(true);
    const second = listApprovedAllowanceCalculationResults().find(row => row.entryId === entry.id)!;
    const pair = {calculationIds:[original.id,second.id]};
    const denied = {ok:false,message:expect.stringContaining("겹칩니다")};
    expect(await reviewAllowanceCalculations({...pair,decision:"approved"},testAdminSession,ctx)).toMatchObject(denied);
    const next = {calculationIds:[second.id],outputFormat:"xlsx" as const};
    expect((await reviewAllowanceCalculations({...next,decision:"approved"},testAdminSession,ctx)).ok).toBe(true);
    expect(previewAllowanceProposalApproval(pair)).toMatchObject(denied);
    expect(await approveAllowanceProposal({...pair,outputFormat:"xlsx"},testAdminSession,ctx)).toMatchObject(denied);
    expect(listStoredAllowanceDocumentExports()).toHaveLength(0);
    const before = previewAllowanceProposalApproval(next);
    if (!before.ok) throw new Error(before.message);
    const approving = approveAllowanceProposal({calculationIds:[original.id],outputFormat:"xlsx"},testAdminSession,ctx);
    expect(await approveAllowanceProposal(next,testAdminSession,ctx)).toMatchObject({ok:false,message:expect.stringContaining("진행 중")});
    expect((await approving).ok).toBe(true);
    expect(previewAllowanceProposalApproval(next)).toMatchObject(denied);
    expect(await approveAllowanceProposal({...next,payoutFingerprint:before.data.payoutFingerprint},testAdminSession,ctx)).toMatchObject(denied);
    expect(await exportAllowanceDocuments(next,ctx)).toMatchObject(denied);
    expect(listStoredAllowanceDocumentExports()).toHaveLength(1);
    const history = listAllowanceProposalApprovalHistory();
    expect(history).toHaveLength(1);
    const issues = async () => (await inspectMonth("2026-03",fixture)).sites.flatMap(site => site.issues);
    expect(await issues()).toContainEqual(expect.objectContaining({label:"연장근무 중복 확인",action:"review"}));
    // Simulate a legacy settlement. The check must also work when the source Excel is gone.
    const db = getSqliteDatabase()!;
    db.prepare("UPDATE allowance_calculations SET status = 'proposal-approved' WHERE id = ?").run(second.id);
    unlinkSync(fixture.filePath);
    expect(await issues()).toContainEqual(expect.objectContaining({label:"연장근무 중복 품의 확인",
      action:"documents",guide:expect.stringMatching(/2026-04-25.*300분/)}));
    expect(listAllowanceProposalApprovalHistory()).toEqual(history);

    // A previous month's late shift can cover part of the first day in the next year.
    db.prepare("UPDATE allowance_calculations SET work_date = '2026-12-31' WHERE id = ?").run(original.id);
    db.prepare("UPDATE allowance_calculations SET work_date = '2027-01-01' WHERE id = ?").run(second.id);
    db.prepare(`UPDATE performance_approvals SET snapshot_json =
      json_set(snapshot_json, '$.entry.startTime', '00:30', '$.entry.endTime', '02:00') WHERE id = ?`)
      .run(second.snapshot.performanceApprovalId);
    for (const month of ["2026-12","2027-01"]) {
      expect(inspectOvertimeMonth(month,[])).toContainEqual(expect.objectContaining({
        label:"연장근무 중복 품의 확인",guide:expect.stringContaining("00:30~01:00 (30분)")
      }));
    }
    const sameName = {...entry, workDate:"2027-01-01",startTime:"00:00",endTime:"00:30",employeeCode:"DIFFERENT"};
    const check = checkSettledOvertime([sameName]);
    expect(check(sameName)).toEqual([]);
    expect(check({...sameName,employeeCode:original.employeeCode,employeeName:"개명",siteName:"다른 근무지"}))
      .toMatchObject([{overlapMinutes:30}]);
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

  it("원본이 없는 복원 이력도 품의 미리보기와 월 마감에서 같은 시간·사번 경고를 제공한다", async () => {
    const {fixture,calculatedIds} = await prepareApprovedAllowanceProposalFixture();
    const rows = listApprovedAllowanceCalculationResults().filter(c=>calculatedIds.includes(c.id));
    const db = getSqliteDatabase()!;
    const seed = db.prepare(`UPDATE performance_approvals SET snapshot_json=json_set(snapshot_json,
      '$.entry.employeeName', ?, '$.entry.employeeCode', '0', '$.entry.workDate', '2026-03-01',
      '$.entry.section','legal-holiday', '$.entry.workType','holiday', '$.entry.startTime', ?,
      '$.entry.endTime', ?, '$.entry.totalWorkMinutes', ?, '$.entry.breakMinutes',0) WHERE id=?`);
    seed.run("시험 직원","00:00","00:00",1440,rows[0].snapshot.performanceApprovalId);
    seed.run("시험 직원","12:00","13:00",60,rows[1].snapshot.performanceApprovalId);
    const file = listStoredPerformanceFileDetails().find(item=>item.directoryType==="approved")!;
    expect(path.resolve(file.filePath).startsWith(testRoot+path.sep)).toBe(true);
    unlinkSync(file.filePath);
    const check = async (label:string) => {
      expect(historicalReview().issues.map(i=>i.label)).toContain(label);
      const before = listPerformanceApprovalHistory();
      const result = previewAllowanceProposalApproval({calculationIds:calculatedIds});
      if (!result.ok) throw new Error(result.message);
      expect(result.data.workChecks).toContainEqual(expect.objectContaining({label}));
      const report = await inspectMonth("2026-03",fixture);
      expect(report.sites.flatMap(site=>site.issues)).toContainEqual(expect.objectContaining({
        label, employeeCode:"0",action:"review", steps:expect.arrayContaining([expect.any(String)])}));
      expect(listPerformanceApprovalHistory()).toEqual(before);
      expect(listAllowanceProposalApprovalHistory()).toHaveLength(0);
    };
    await check("근무시간 겹침 확인");
    await check("24시간 근무 확인");
    seed.run("다른 직원","12:00","13:00",60,rows[1].snapshot.performanceApprovalId);
    await check("같은 사번에 다른 이름");
  });

  it("승인 전 실적 과거 경고는 수동 조회 때만 최신 확인 상태를 반영하고 원본 수정 시 다시 보인다", async()=>{
    const fixture=await prepareReturnedScheduleFixture({rootDir:testRoot,templateVariant:"sample1"});
    const file=await syncPreparedReturnedSchedule(fixture);
    const row=file.entries.find(e=>e.employeeCode && e.totalWorkMinutes>0)!;
    const db=getSqliteDatabase()!;
    const edit=db.prepare("UPDATE performance_entries SET start_time='06:00', end_time='06:00', break_minutes=?, total_work_minutes=? WHERE id=?");
    edit.run(60,1380,row.id);
    const month=row.workDate.slice(0,7);
    const read=async()=>(await listPerformanceOverview({scheduleMonth:month},fixture,"stored-only"))
      .groups.flatMap(g=>g.rows).find(r=>r.entry.id===row.id)!;
    const before=await read();
    const check=before.workChecks!.find(c=>c.label==="24시간 근무 확인")!;
    expect(check.reviewKey).toBeTruthy();
    const reviewers={...testAdminSession,role:"reviewer" as const};
    const result=await confirmWorkWarning({key:check.reviewKey,month},reviewers,fixture.userDataPath);
    expect(result.ok).toBe(true);
    const after=await read();
    expect(after.approvalStatus).toBe(before.approvalStatus);
    expect(after.entry.alerts.some(a=>a.message===check.guide)).toBe(false);
    expect(after.workChecks!.find(c=>c.reviewKey===check.reviewKey)?.confirmed?.reviewerId).toBe(reviewers.userId);
    if (!result.ok) throw Error(result.message);
    const request={month,key:check.reviewKey,confirmationId:result.data.confirmationId};
    expect(cancelWorkConfirmation(request,reviewers).ok).toBe(true);
    const reopened=await read();
    expect(reopened.approvalStatus).toBe(before.approvalStatus);
    expect(reopened.entry.alerts.some(a=>a.message===check.guide)).toBe(true);
    expect(reopened.workChecks!.find(c=>c.reviewKey===check.reviewKey)?.confirmed).toBeUndefined();
    expect((await confirmWorkWarning({key:check.reviewKey,month},reviewers,fixture.userDataPath)).ok).toBe(true);
    edit.run(90,1350,row.id);
    const revised=(await read()).workChecks!.find(c=>c.label==="24시간 근무 확인")!;
    expect(revised.reviewKey).not.toBe(check.reviewKey);
    expect(revised.confirmed).toBeUndefined();
  });

  it("정상 근무 확인은 원본 양쪽에 묶이고 변경·사번 불일치·권한 누락에 재사용되지 않는다",async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const rows = listApprovedAllowanceCalculationResults().filter(c=>calculatedIds.includes(c.id));
    const db=getSqliteDatabase()!;
    const update=db.prepare(`UPDATE performance_approvals SET snapshot_json=json_set(snapshot_json,
      '$.entry.employeeName', ?, '$.entry.employeeCode', '0', '$.entry.workDate','2026-03-01',
      '$.entry.section','legal-holiday', '$.entry.workType','holiday', '$.entry.startTime', ?,
      '$.entry.endTime', ?, '$.entry.totalWorkMinutes', ?, '$.entry.breakMinutes',0) WHERE id=?`);
    update.run("시험","00:00","00:00",1440,rows[0].snapshot.performanceApprovalId);
    update.run("시험","12:00","13:00",60,rows[1].snapshot.performanceApprovalId);
    const month="2026-03";
    const read=()=>inspectMonth(month,fixture);
    const warnings=async()=>(await read()).sites.flatMap(s=>s.issues).filter(i=>i.reviewKey);
    const initial=await warnings();
    const key=initial.find(i=>i.label==="근무시간 겹침 확인")!.reviewKey!;
    const second=initial.find(i=>i.label==="24시간 근무 확인")!.reviewKey!;
    expect(key).not.toBe(second);
    const confirm=(value:string)=>confirmWorkWarning({month,key:value,reviewer:"위조"},testAdminSession,fixture.userDataPath);
    const before=listPerformanceApprovalHistory();
    expect((await confirmWorkWarning({month,key},{...testAdminSession,role:"operator"},fixture.userDataPath)).ok).toBe(false);
    expect((await confirm("0".repeat(64))).ok).toBe(false);
    expect(workConfirmations().size).toBe(0);
    expect(await confirm(key)).toMatchObject({ok:true,data:{reviewerId:testAdminSession.userId,reviewer:testAdminSession.displayName}});
    expect((await confirm(key)).ok).toBe(false);
    expect((await warnings()).map(i=>i.reviewKey)).not.toContain(key);
    expect((await warnings()).map(i=>i.reviewKey)).toContain(second);
    expect((await confirm(second)).ok).toBe(true);
    const report=await read();
    expect(report.reviewHistory).toHaveLength(2);
    expect(workConfirmations("2026-04").size).toBe(0);
    const preview=previewAllowanceProposalApproval({calculationIds:calculatedIds});
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.workChecks?.filter(i=>i.confirmed)).toHaveLength(2);
    expect(listPerformanceApprovalHistory()).toEqual(before);
    expect(listApprovedAllowanceCalculationResults().filter(c=>calculatedIds.includes(c.id))).toEqual(rows);
    update.run("시험","12:00","13:15",75,rows[1].snapshot.performanceApprovalId);
    const changed=(await warnings()).find(i=>i.label==="근무시간 겹침 확인")!;
    expect(changed.reviewKey).toBeTruthy();
    expect(changed.reviewKey).not.toBe(key);
    update.run("다른 이름","12:00","13:15",75,rows[1].snapshot.performanceApprovalId);
    expect((await confirm(changed.reviewKey!)).ok).toBe(false);
    const last=await read();
    expect(last.reviewHistory).toHaveLength(2);
    expect(last.sites.flatMap(s=>s.issues).find(i=>i.label==="같은 사번에 다른 이름")!.reviewKey).toBeUndefined();
  });

  it("확인 취소는 선택한 이력만 보존 처리하고 같은 근무의 재확인을 과거 요청으로 취소하지 않는다",async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const rows=listApprovedAllowanceCalculationResults().filter(c=>calculatedIds.includes(c.id));
    const db=getSqliteDatabase()!;
    const update=db.prepare(`UPDATE performance_approvals SET snapshot_json=json_set(snapshot_json,
      '$.entry.employeeName','경고 시험','$.entry.employeeCode','TEST-CANCEL','$.entry.workDate','2026-03-01',
      '$.entry.section','legal-holiday','$.entry.workType','holiday','$.entry.startTime',?,
      '$.entry.endTime',?,'$.entry.totalWorkMinutes',?,'$.entry.breakMinutes',0) WHERE id=?`);
    update.run("00:00","00:00",1440,rows[0].snapshot.performanceApprovalId);
    update.run("12:00","13:00",60,rows[1].snapshot.performanceApprovalId);
    const before=listPerformanceApprovalHistory();
    const month="2026-03";
    const warnings=async()=>(await inspectMonth(month,fixture)).sites.flatMap(site=>site.issues).filter(i=>i.reviewKey);
    const initial=await warnings();
    const overlap=initial.find(i=>i.label==="근무시간 겹침 확인")!.reviewKey!;
    const fullDay=initial.find(i=>i.label==="24시간 근무 확인")!.reviewKey!;
    const confirm=async(key:string)=>{
      const result=await confirmWorkWarning({month,key},testAdminSession,fixture.userDataPath);
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    const saved=await confirm(overlap);
    await confirm(fullDay);
    const reviewer={...testAdminSession,userId:"qa-canceller",displayName:"다른 검토자",role:"reviewer" as const};
    const input={key:overlap,month,confirmationId:saved.confirmationId,cancelled:{reviewer:"위조"}};
    expect(cancelWorkConfirmation(input,{...reviewer,role:"operator"}).ok).toBe(false);
    expect(cancelWorkConfirmation({...input,month:"2026-04"},reviewer).ok).toBe(false);
    expect(cancelWorkConfirmation({...input,confirmationId:"wrong"},reviewer).ok).toBe(false);
    expect(workConfirmationHistory().length).toBe(2);
    expect((await warnings()).map(i=>i.reviewKey)).not.toContain(overlap);
    const undo=cancelWorkConfirmation(input,reviewer);
    expect(undo).toMatchObject({ok:true,data:{...saved,cancelled:{reviewer:"다른 검토자",reviewerId:reviewer.userId,at:expect.any(String)}}});
    expect(cancelWorkConfirmation(input,reviewer).ok).toBe(false);
    const reopened=(await warnings()).map(i=>i.reviewKey);
    expect(reopened).toContain(overlap);
    expect(reopened).not.toContain(fullDay);
    const preview=previewAllowanceProposalApproval({calculationIds:calculatedIds});
    if (!preview.ok) throw Error(preview.message);
    expect(preview.data.workChecks?.find(c=>c.reviewKey===overlap)?.confirmed).toBeUndefined();
    const next=await confirm(overlap);
    expect(next.confirmationId).not.toBe(saved.confirmationId);
    expect(cancelWorkConfirmation(input,reviewer).ok).toBe(false);
    expect(workConfirmations(month).get(overlap)).toEqual(next);
    expect(workConfirmationHistory(month).filter(entry=>entry.key===overlap)).toHaveLength(2);
    expect(listPerformanceApprovalHistory()).toEqual(before);
    expect(listApprovedAllowanceCalculationResults().filter(c=>calculatedIds.includes(c.id))).toEqual(rows);
  });

  it("취소 기능 이전의 확인 기록은 양쪽 근무월에서 공유되며 취소 이력이 경고를 가리지 않는다",async()=>{
    await prepareApprovedAllowanceProposalFixture();
    const db=getSqliteDatabase()!;
    const key="a".repeat(64),storedKey="close_work_v1:"+key;
    const old={key,months:["2026-01","2025-12"],label:"근무시간 겹침 확인",guide:"연말 야간",
      reviewer:"기존 검토자",reviewerId:"reviewer1",confirmedAt:"2026-01-02T00:00:00.000Z"};
    db.prepare("INSERT INTO app_setting_entries (setting_key,value,updated_at) VALUES (?,?,?)")
      .run(storedKey,JSON.stringify(old),old.confirmedAt);
    const input={month:"2025-12",key,confirmationId:old.confirmedAt};
    expect(cancelWorkConfirmation(input,testAdminSession).ok).toBe(true);
    for (const month of old.months) {
      expect(workConfirmations(month).has(key)).toBe(false);
      expect(workConfirmationHistory(month)).toContainEqual(expect.objectContaining({...old,cancelled:expect.any(Object)}));
    }
    const archived=db.prepare("SELECT setting_key,value FROM app_setting_entries WHERE setting_key GLOB 'close_work_v1:cancelled:*'").get()!;
    expect(()=>validateCloseEvidence(storedKey,String(archived.value))).toThrow();
    expect(()=>validateCloseEvidence(String(archived.setting_key),JSON.stringify(old))).toThrow();
    expect(()=>validateCloseEvidence(String(archived.setting_key),JSON.stringify({...old,cancelled:{at:"invalid"}}))).toThrow();
  });

  it("문서 대조값과 근무 확인 이력은 실제 출력과 백업·복원 후에도 유지된다",async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const context={userDataPath:fixture.userDataPath,env:{DATA_DIR:path.join(testRoot,"restore-test")}};
    expect(path.resolve(getStoredAppSettingsSnapshot(context).databasePath).startsWith(testRoot+path.sep)).toBe(true);
    const result=await approveAllowanceProposal({calculationIds:calculatedIds,outputFormat:"xlsx"},testAdminSession,context);
    if (!result.ok) throw Error(result.message);
    const document=listStoredAllowanceDocumentExports().find(d=>d.id===result.data.exportRecordId)!;
    const before=documentHashes(document);
    expect(before).toHaveLength(3);
    const approvalId=listApprovedAllowanceCalculationResults().find(r=>r.id===calculatedIds[0])!.snapshot.performanceApprovalId;
    getSqliteDatabase()!.prepare(`UPDATE performance_approvals SET snapshot_json=json_set(snapshot_json,
      '$.entry.startTime','09:00','$.entry.endTime','09:00','$.entry.breakMinutes',60,'$.entry.totalWorkMinutes',1380) WHERE id=?`).run(approvalId);
    const month="2026-03";
    const key=(await inspectMonth(month,fixture)).sites.flatMap(s=>s.issues).find(i=>i.label==="24시간 근무 확인")!.reviewKey;
    const first=await confirmWorkWarning({month,key},testAdminSession,fixture.userDataPath);
    if (!first.ok) throw Error(first.message);
    const cancelled=cancelWorkConfirmation({month,key,confirmationId:first.data.confirmationId},testAdminSession);
    if (!cancelled.ok) throw Error(cancelled.message);
    const recorded=await confirmWorkWarning({month,key},testAdminSession,fixture.userDataPath);
    if (!recorded.ok) throw Error(recorded.message);
    const saved=await runDatabaseBackupNow(context);
    const db=getSqliteDatabase()!;
    db.exec("DELETE FROM app_setting_entries WHERE setting_key GLOB 'close_*_v1:*'");
    expect(documentHashes(document)).toBeUndefined();
    expect(workConfirmations(month).size).toBe(0);
    const input={...context,backupFilePath:saved.jsonBackupPath};
    const preview=previewDatabaseMigrationUpdate(input);
    await runDatabaseMigrationUpdate({...input,backupSha256:preview.backupSha256,previewToken:preview.previewToken,confirmationText:"교체"});
    const restored=listStoredAllowanceDocumentExports().find(d=>d.id===document.id)!;
    expect(documentHashes(restored)).toEqual(before);
    expect(workConfirmations(month).get(recorded.data.key)).toEqual(recorded.data);
    expect(workConfirmationHistory(month)).toContainEqual(cancelled.data);
    expect(workConfirmationHistory(month).filter(c=>c.key===key)).toHaveLength(2);
    expect((await inspectMonth(month,fixture)).sites.flatMap(s=>s.issues).some(i=>i.reviewKey===key)).toBe(false);
  },30000);

  it("정상 형식인 다른 엑셀·다시 저장한 문서·비교 기록 없는 구버전은 검증된 출력물로 집계하지 않는다",async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const ctx={userDataPath:fixture.userDataPath};
    const approved=await approveAllowanceProposal({calculationIds:calculatedIds,outputFormat:"xlsx"},testAdminSession,ctx);
    if (!approved.ok) throw Error(approved.message);
    const doc=listStoredAllowanceDocumentExports().find(d=>d.id===approved.data.exportRecordId)!;
    const read=async()=>(await inspectMonth("2026-03",fixture)).sites.find(s=>s.name===fixture.siteName)!;
    const proof=documentHashes(doc)!;
    expect(proof).toHaveLength(3);
    expect((await read()).documented).toBe(calculatedIds.length);
    const file=doc.proposalPath;
    expect(path.resolve(file).startsWith(testRoot+path.sep)).toBe(true);
    const original=readFileSync(file);
    const book=new ExcelJS.Workbook();
    book.addWorksheet("지급액").addRow(["총 지급액",178250]);
    await book.xlsx.writeFile(file);
    const altered=readFileSync(file);
    const bad=await read();
    expect(bad.documented).toBe(0);
    expect(bad.issues).toContainEqual(expect.objectContaining({label:"품의서 확인",documentProblem:"changed"}));
    writeFileSync(file,original);
    const copy=new ExcelJS.Workbook();
    await copy.xlsx.readFile(file);
    copy.worksheets[0].getCell("A1").value="출력 후 수정";
    await copy.xlsx.writeFile(file);
    expect((await read()).issues).toContainEqual(expect.objectContaining({documentProblem:"changed"}));
    writeFileSync(file,original);
    expect((await read()).documented).toBe(calculatedIds.length);
    const db=getSqliteDatabase()!;
    db.prepare("DELETE FROM app_setting_entries WHERE setting_key=?").run("close_documents_v1:"+doc.id);
    const old=await read();
    expect(old.documented).toBe(0);
    expect(old.issues.filter(i=>i.documentProblem==="legacy")).toHaveLength(3);
    writeFileSync(file,altered);
    const reprinted=await exportAllowanceDocuments({calculationIds:calculatedIds,outputFormat:"xlsx"},ctx);
    if (!reprinted.ok) throw Error(reprinted.message);
    expect(reprinted.data.proposalPath).not.toBe(file);
    expect(readFileSync(file).equals(altered)).toBe(true);
    expect((await read()).documented).toBe(calculatedIds.length);
    expect((await read()).replacementNotes).toHaveLength(1);
    expect(listAllowanceProposalApprovalHistory()).toHaveLength(1);
  });

  it("원본과 예전 재출력이 정상이어도 최신 별첨이 누락·손상·변경되면 미확인으로 남긴다",async()=>{
    const {fixture,calculatedIds}=await prepareApprovedAllowanceProposalFixture();
    const context={userDataPath:fixture.userDataPath};
    const input={calculationIds:calculatedIds,outputFormat:"xlsx" as const};
    const approved=await approveAllowanceProposal(input,testAdminSession,context);
    if (!approved.ok) throw Error(approved.message);
    const approval=approved.data;
    const reprint=async()=>{
      const printed=await exportAllowanceDocuments(input,context);
      if (!printed.ok) throw Error(printed.message);
      const file=printed.data.attachment2Path;
      expect(path.resolve(file).startsWith(testRoot+path.sep)).toBe(true);
      return file;
    };
    const prior=await reprint();
    const latest=await reprint();
    const read=async()=>(await inspectMonth("2026-03",fixture)).sites.find(s=>s.name===fixture.siteName)!;
    const files=listStoredAllowanceDocumentExports();
    const original=files.find(item=>item.id===approval.exportRecordId)!;
    const latestDoc=files.find(item=>item.attachment2Path===latest)!;
    const bytes=readFileSync(latest);
    const opened:string[]=[];
    const open=()=>openAllowanceDocumentFolder({exportId:latestDoc.id,documentKind:"attachment2",target:"file"},
      async file=>{opened.push(file);return true;});
    expect((await open()).ok).toBe(true);
    expect(opened).toEqual([latest]);
    const initial=await read();
    expect(initial.printChecks?.map(c=>c.role)).toEqual(["latest","original","previous"]);
    expect(initial.documented).toBe(calculatedIds.length);
    unlinkSync(latest);
    expect((await open()).ok).toBe(false);
    const missing=await read();
    expect(missing).toMatchObject({documented:0,finalized:calculatedIds.length,finalizedAmount:approval.totalAllowanceAmount});
    expect(missing.issues).toEqual([expect.objectContaining({printRole:"latest",documentProblem:"missing",
      outputFormat:"xlsx",fileName:path.basename(latest),documentKind:"attachment2",proposalId:approval.id})]);
    const reversed={...initial,issues:[],documented:0,finalized:0,finalizedAmount:0,amount:0,printChecks:[]};
    const report=await inspectMonth("2026-03",fixture);
    await checkCloseDocuments(report,()=>reversed,listApprovedAllowanceCalculationResults(),[approval],
      [...files].reverse().concat({...latestDoc,id:"other",calculationIds:["unrelated"],exportedAt:"2099-01-01T00:00:00Z"}));
    expect(reversed.issues).toEqual(missing.issues);
    writeFileSync(latest,Buffer.from("damaged"));
    expect((await read()).issues[0]).toMatchObject({printRole:"latest",documentProblem:"damaged"});
    const book=new ExcelJS.Workbook();
    await book.xlsx.load(Uint8Array.from(bytes).buffer);
    book.worksheets[0].getCell("A1").value="수정한 별첨";
    await book.xlsx.writeFile(latest);
    expect((await open()).ok).toBe(false);
    expect(opened).toEqual([latest]);
    expect((await read()).issues[0]).toMatchObject({printRole:"latest",documentProblem:"changed"});
    expect(path.resolve(original.attachment1Path).startsWith(testRoot+path.sep)).toBe(true);
    unlinkSync(original.attachment1Path);
    expect((await read()).issues.map(issue=>issue.printRole)).toEqual(["latest","original"]);
    const restored=await reprint();
    expect(restored).not.toBe(latest);
    const complete=await read();
    expect(complete.documented).toBe(calculatedIds.length);
    expect(complete.issues).toEqual([]);
    expect(complete.printChecks?.map(c=>[c.role,c.problems.length])).toEqual([
      ["latest",0],["original",1],["previous",1],["previous",0]
    ]);
    expect(existsSync(prior)).toBe(true);
    expect(listAllowanceProposalApprovalHistory()).toEqual([approval]);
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
    const original = readFileSync(file);
    writeFileSync(file,Buffer.from("PK damaged workbook"));
    const damaged = await read();
    expect(damaged.issues).toContainEqual(expect.objectContaining({label:"별첨 2 확인",proposalId:first.id,documentProblem:"damaged"}));
    expect(damaged.documented).toBe(calculatedIds.length-1);
    writeFileSync(file,original);
    expect((await read()).documented).toBe(calculatedIds.length);
    unlinkSync(file);
    const history = listAllowanceProposalApprovalHistory();
    expect((await read()).issues).toContainEqual(expect.objectContaining({label:"별첨 2 확인",documentProblem:"missing"}));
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

  it("총액이 같은 정규·조기 뒤바뀜, 지급일·개인별 금액 바꿔치기와 결재 내역 누락을 잡는다", async () => {
    const {fixture,calculatedIds} = await prepareApprovedAllowanceProposalFixture();
    const first = calculatedIds[0];
    expect(setAllowanceCalculationEarlyPayout({calculationId:first,earlyPayoutDate:"2026-03-25"}).ok).toBe(true);
    const approved = await approveAllowanceProposal({calculationIds:calculatedIds,outputFormat:"xlsx"},testAdminSession,{userDataPath:fixture.userDataPath});
    if (!approved.ok) throw new Error(approved.message);
    const original = approved.data;
    const report = await inspectMonth("2026-03",fixture);
    const site = report.sites.find(s=>s.name===fixture.siteName)!;
    expect(site.documented).toBe(calculatedIds.length);
    expect(original.earlyPayoutTotalAllowanceAmount).toBeGreaterThan(0);
    const changed = [
      {...original,earlyPayoutTotalAllowanceAmount:0,regularTotalAllowanceAmount:original.totalAllowanceAmount},
      {...original,previewSnapshot:{...original.previewSnapshot,payoutDate:"2026-05-10"}},
      ...["date","amount","missing"].map(mode=>{
        const changed=structuredClone(original);
        const list=changed.previewSnapshot.rows;
        if (mode==="date") list.find(r=>r.calculationId===first)!.earlyPayoutDate="2026-03-26";
        if (mode==="amount") { list[0].totalAllowanceAmount++;list[1].totalAllowanceAmount--; }
        if (mode==="missing") list.pop();
        return changed;
      })
    ];
    for (const record of changed) {
      const state={...site,issues:[],documented:0,finalized:0,finalizedAmount:0,amount:0};
      await checkCloseDocuments(report,()=>state,listApprovedAllowanceCalculationResults(),[record],listStoredAllowanceDocumentExports());
      expect(state.issues).toContainEqual(expect.objectContaining({label:"지급 구분·지급일 확인",proposalId:record.id}));
      expect(state.documented).toBe(0);
    }
    expect(listAllowanceProposalApprovalHistory()[0].previewSnapshot).toEqual(original.previewSnapshot);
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
