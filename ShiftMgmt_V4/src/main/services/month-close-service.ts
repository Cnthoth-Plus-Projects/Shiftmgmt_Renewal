import { explainPayChanges } from "../../shared/domain/pay-change-detail";
import { payReview, missingPerformance } from "../../shared/domain/month-close-progress";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { stat } from "node:fs/promises";
import type { MonthCloseCheck, MonthCloseSite, CloseIssue } from "../../shared/domain/month-close";
import type { AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import { allowanceDocumentFolderSettings } from "../../shared/domain/allowance-document";
import type { AllowanceProposalApprovalRecord } from "../../shared/domain/allowance-workflow";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import { isNonPayablePerformanceEntry } from "../../shared/domain/performance-file";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { listStoredSites } from "./site-storage-service";
import { listPendingPerformanceFilePaths } from "./performance-file-intake-service";
import { getStoredPerformanceFileDetailByPath, listStoredPerformanceFileDetails } from "./performance-file-storage-service";
import { listPerformanceOverview } from "./performance-management-service";
import { listLatestPerformanceApprovalsByLogicalKey } from "./performance-approval-service";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { listAllowanceProposalApprovalHistory } from "./allowance-proposal-approval-service";
import { findStoredAllowanceDocumentExport, listStoredAllowanceDocumentExports } from "./allowance-document-export-history-service";
import { inspectOvertimeMonth } from "./overtime-overlap-service";
import { inspectAllowanceFile } from "./allowance-file-check";
import { getSqliteDatabase } from "./sqlite-storage-service";
import { noPaymentReviewKey, archiveWorkConfirmation, documentHashes, saveWorkConfirmation, workConfirmationHistory, workConfirmations } from "./close-evidence";
import type { AuthSession } from "../../shared/domain/model";
import { canPerformAction } from "../../shared/domain/authorization";
import type { WorkConfirmation } from "../../shared/domain/performance-file";
import { payoutDiscrepancy } from "../../shared/domain/allowance-payout";
import { approvedWork, comparisonSources, reviewWork } from "./work-check-service";
import { listStoredEmployees } from "./employee-storage-service";

const fileKey = (file: string) => path.resolve(file).toLowerCase();
const kinds = {proposal: "품의서", attachment1: "별첨 1", attachment2: "별첨 2"} as const;
const actions = ["schedule", "performance", "review", "proposal", "documents"];
type SiteFor = (name: string) => MonthCloseSite;
const issue = (site: MonthCloseSite, action: CloseIssue["action"], label: string, guide: string, status?: CloseIssue["status"]) => {
  if (!site.issues.some(item => item.label === label && item.guide === guide)) site.issues.push({action, label, guide, status});
};

const problemGuides: Record<NonNullable<CloseIssue["documentProblem"]>,[string,string]> = {
  folder: ["저장 폴더가 없습니다.","외장 드라이브나 공유 폴더를 연결한 뒤 다시 점검하세요. 폴더를 옮겼다면 ‘저장 폴더 설정’에서 새 위치를 선택하세요."],
  missing: ["저장 폴더에 파일이 없습니다.","이름을 바꾸었거나 이동했다면 원래 이름과 위치로 되돌리세요. 파일이 없다면 다시 출력하세요."],
  access: ["파일을 읽을 권한이 없거나 사용 중입니다.","엑셀이나 문서 뷰어를 닫고 폴더에 접근할 수 있는지 확인한 뒤 다시 점검하세요."],
  empty: ["내용이 없는 빈 파일입니다.","빈 파일은 그대로 두고 결재 내역과 금액을 확인하세요."],
  damaged: ["문서 형식을 읽을 수 없습니다. 손상되었거나 암호가 걸렸을 수 있습니다.","기존 파일은 삭제하지 마세요. 암호를 확인하거나 결재 내역으로 새 파일을 만드세요."],
  changed: ["출력한 뒤 파일이 달라졌습니다. 다른 문서로 바뀌었거나 다시 저장했을 수 있습니다.","현재 파일은 보관하고 해당 품의의 대상자·지급일·금액을 대조하세요. 확인 전에는 이 파일을 배포하지 마세요."],
  legacy: ["출력 당시의 비교 기록이 없어 변경 여부를 확인할 수 없습니다.","이전 버전에서 만든 문서는 결재 내역과 직접 대조하세요. 새로 출력하면 다음부터 자동으로 비교합니다."],
  limit: ["파일이 커서 자동으로 확인할 수 없습니다.","64MB를 넘는 문서는 원본과 금액을 직접 대조하세요."],
  path: ["출력 이력의 파일 이름 또는 위치가 올바르지 않습니다.","원래 저장 위치와 파일을 확인하고 필요하면 저장 폴더를 다시 설정하세요."]
};

export async function inspectPrintedDocuments(exportId: unknown) {
  const record = typeof exportId==="string" && findStoredAllowanceDocumentExport(exportId);
  if (!record) throw new Error("출력 기록을 찾지 못했습니다. 문서 목록을 새로고침하세요.");
  return documentIssues(record);
}

async function documentIssues(record: AllowanceDocumentExportRecord, proposalId?:string) {
  const paths = new Set<string>();
  const issues: CloseIssue[] = [];
  const hashes = documentHashes(record);
  for (const [index,kind] of (Object.keys(kinds) as (keyof typeof kinds)[]).entries()) {
    const file = record[`${kind}Path`];
    const name = record[`${kind}FileName`];
    let problem: CloseIssue["documentProblem"] = "path";
    if (file && name && path.isAbsolute(file) && path.basename(file) === name && !paths.has(fileKey(file))) {
      paths.add(fileKey(file));
      problem = await inspectAllowanceFile(file,record.outputFormat,hashes === null ? null : hashes?.[index]);
    }
    if (!problem) continue;
    const [reason,first] = problemGuides[problem];
    issues.push({action:"documents",proposalId,label:kinds[kind]+" 확인",documentProblem:problem,
      fileName:name,documentKind:kind,outputFormat:record.outputFormat,guide:reason + (name ? " · "+name : ""),
      folderSetting:problem==="folder" || problem==="path" ? allowanceDocumentFolderSettings[kind] : undefined,
      steps:[first,"‘해당 품의 열기’에서 결재 당시의 대상·지급일·금액을 확인하세요.",
        "‘이 품의서와 별첨 다시 출력’으로 새 파일을 만드세요. 기존 파일은 보존됩니다. 새로 결재하지 말고 출력 후 ‘다시 점검’을 누르세요."]});
  }
  return issues;
}

function matchesOutput(record: AllowanceDocumentExportRecord, ids: Set<string>, total: number) {
  return record.calculationCount === ids.size && record.calculationIds.length === ids.size &&
    new Set(record.calculationIds).size === ids.size && record.calculationIds.every(id => ids.has(id)) &&
    record.totalAllowanceAmount === total;
}

// A whole matching reprint can replace a damaged original. An older good copy must
// never conceal an issue with the latest set, which may already be going to payroll.
async function checkPrintSets(original: AllowanceDocumentExportRecord, reprints: AllowanceDocumentExportRecord[],
  proposalId: string, sites: Set<MonthCloseSite>) {
  const originalProblems = await documentIssues(original, proposalId);
  if (!reprints.length) {
    for (const site of sites) site.issues.push(...originalProblems);
    return !originalProblems.length;
  }
  reprints.sort((a,b) => b.exportedAt.localeCompare(a.exportedAt));
  const latest = reprints[0];
  const printChecks: NonNullable<MonthCloseSite["printChecks"]> = [];
  const add = (doc: AllowanceDocumentExportRecord, role: typeof printChecks[number]["role"], problems: CloseIssue[]) => {
    printChecks.push({role,format:doc.outputFormat.toUpperCase(),printedAt:doc.exportedAt,
      proposalName:doc.proposalFileName,problems:problems.map(problem=>problem.guide)});
  };
  const latestProblems = await documentIssues(latest, proposalId);
  add(latest, "latest", latestProblems);
  add(original, "original", originalProblems);
  for (const older of reprints.slice(1)) add(older, "previous", await documentIssues(older, proposalId));
  const label = (role: "original" | "latest", doc: AllowanceDocumentExportRecord, problems: CloseIssue[]) =>
    problems.map(problem => ({...problem, printRole:role,
      guide:(role === "latest" ? "최신 재출력본" : "결재 원본") + " (" + doc.outputFormat.toUpperCase() + ") · " + problem.guide}));
  const issues = latestProblems.length ? [
    ...label("latest", latest, latestProblems), ...label("original", original, originalProblems)
  ] : [];
  for (const site of sites) {
    (site.printChecks ??= []).push(...printChecks);
    site.issues.push(...issues);
    if (!latestProblems.length && originalProblems.length) {
      (site.replacementNotes ??= []).push("결재 원본에 문제가 있어 최신 재출력본 3개를 확인했습니다. 배포할 파일은 " +
        latest.proposalFileName + " 및 별첨 2개입니다.");
    }
  }
  return !latestProblems.length;
}

// An approval can include several sites. Reconcile the entire set before crediting any of them.
export async function checkCloseDocuments(
  report: MonthCloseCheck, siteFor: SiteFor, calculations: AllowanceCalculationResultRecord[],
  approvals: AllowanceProposalApprovalRecord[], outputs: AllowanceDocumentExportRecord[],
  allCalculations = calculations
) {
  const byId = new Map(allCalculations.map(item => [item.id, item]));
  const monthIds = new Set(calculations.map(item => item.id));
  const counts = new Map<string, number>();
  const monthly = approvals.filter(record => record.workMonth === report.month ||
    record.previewSnapshot?.workMonths?.includes(report.month) || record.calculationIds.some(id => monthIds.has(id)));
  for (const record of approvals) {
    for (const id of record.calculationIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const item of calculations) {
    const site = siteFor(item.siteName);
    site.amount += item.snapshot.totalAllowanceAmount;
    if (item.status === "pending") site.reviewPending++;
    if (item.status === "rejected") site.reviewRejected++;
    if (item.status === "approved") site.awaitingProposal++;
    if (item.status === "proposal-approved" && !counts.has(item.id)) {
      issue(site, "documents", "결재 이력 누락", "마감된 수당의 결재 기록이 없습니다. 품의 이력에서 근무월과 금액을 확인하세요.");
    }
  }
  const documents = outputs.filter(record => record.workMonth === report.month || record.calculationIds.some(id => monthIds.has(id)));
  for (const record of monthly) {
    const ids = new Set(record.calculationIds);
    const linked = calculations.filter(item => ids.has(item.id));
    const sites = new Set(linked.map(item => siteFor(item.siteName)));
    const whole = [...ids].flatMap(id => byId.get(id) ?? []);
    const total = whole.reduce((sum, item) => sum + item.snapshot.totalAllowanceAmount, 0);
    if (!sites.size) {
      report.notices.push({action:"documents", label:"연결되지 않은 품의", guide:"해당 월의 수당과 연결되지 않은 결재 기록이 있습니다. 품의 이력을 확인하세요."});
      continue;
    }
    if (ids.size !== record.calculationCount || whole.length !== ids.size ||
        record.totalAllowanceAmount !== total || record.regularTotalAllowanceAmount + record.earlyPayoutTotalAllowanceAmount !== total ||
        whole.some(item => counts.get(item.id) !== 1 || item.status !== "proposal-approved")) {
      for (const site of sites) site.issues.push({action:"documents",proposalId:record.id,label:"품의 건수·금액 확인",
        guide:"결재된 수당의 대상, 건수 또는 금액이 산출 내역과 다릅니다.",
        steps:["아래에서 해당 품의를 여세요.","근무월과 사번별 금액을 수당 산출 내역과 대조하세요.",
          "지급 여부를 확인할 때까지 같은 건을 다시 결재하지 마세요."]});
      continue;
    }
    const discrepancy = payoutDiscrepancy(record,whole);
    if (discrepancy) {
      for (const site of sites) site.issues.push({
        action:"documents", proposalId:record.id, label:"지급 구분·지급일 확인", guide:discrepancy,
        steps:["아래 버튼으로 해당 품의의 지급 예정 내역을 여세요.",
          "근무일과 사번별로 정규·조기 금액과 날짜를 급여 자료와 대조하세요.",
          "같은 건을 새로 결재하지 마세요. 이미 지급했다면 급여 담당자와 정정 여부를 확인하세요."]
      });
      continue;
    }
    for (const item of linked) {
      const site = siteFor(item.siteName);
      site.finalized++;
      site.finalizedAmount += item.snapshot.totalAllowanceAmount;
    }
    const original = documents.find(doc => doc.id === record.exportRecordId);
    if (!original || !matchesOutput(original, ids, total)) {
      for (const site of sites) site.issues.push({action:"documents",proposalId:record.id,label:"출력 이력 확인",
        guide:"결재에 연결된 출력 이력이 없거나 대상·금액이 다릅니다.",
        steps:["결재 당시의 대상과 금액을 확인하세요.","문서 상세에서 같은 근무월의 출력 이력과 대조하세요.",
          "원본 연결이 다르면 임의로 파일을 바꾸지 말고 담당자에게 확인하세요."]});
      continue;
    }
    const reprints = documents.filter(doc => doc.id !== original.id && doc.exportedAt >= original.exportedAt &&
      matchesOutput(doc, ids, total));
    if (await checkPrintSets(original, reprints, record.id, sites)) {
      for (const item of linked) siteFor(item.siteName).documented++;
    }
  }
}

function summarize(site: MonthCloseSite) {
  if (!site.scheduled) issue(site, "schedule", "근무표 없음", "근무지와 월을 고르고 근무표를 생성하세요. 해당 월에 운영한 근무지인지 먼저 확인하세요.");
  else if (site.otherVersionPublished) issue(site, "schedule", "최근 게시본과 저장본 다름",
    "최근 게시한 파일과 마지막으로 저장한 근무표가 다릅니다. 근무표 배포 이력에서 현장에 보낸 파일을 확인하세요. 저장본이 초안이면 다시 보내지 않아도 됩니다.");
  else if (!site.exported) issue(site, "schedule", "근무표 미출력", "생성한 근무표를 확인한 뒤 엑셀로 출력해 현장에 전달하세요.");
  else if (!site.published && !site.returned) issue(site, "schedule", "배포 확인", "엑셀 출력 이력만 있습니다. 근무표를 현장에 전달했는지 확인하세요.");
  if (site.exported && !site.returned) issue(site, "performance", "회신 미접수", "현장에서 받은 엑셀을 승인대기 폴더에 넣고 실적 관리에서 조회하세요.");
  if (site.pending) issue(site, "performance", "실적 승인 대기 " + site.pending + "건", "실적 관리에서 조회를 누른 뒤 근무일·근무자·시간과 시급을 확인하고 승인하세요.", "pending");
  if (site.rejected) issue(site, "performance", "실적 반려 " + site.rejected + "건", "실적 관리에서 조회를 누르세요. 과거 반려 이력을 보고 수정한 회신을 다시 접수하세요. 새 수정 사항은 실적 상세의 ‘회신 수정 요청 · 이력’에 기록하세요.", "rejected");
  if (site.reapproval) issue(site, "performance", "재승인 미완료", "수정 회신과 승인본을 비교하세요. 변경 건을 재승인한 뒤 파일 확정까지 진행하세요.");
  if (site.reviewPending) issue(site, "review", "수당 검토 대기 " + site.reviewPending + "건", "산출 내역에서 근무시간, 시급과 지급액을 확인하고 검토 승인하세요.", "pending");
  if (site.reviewRejected) issue(site, "review", "수당 반려 " + site.reviewRejected + "건", "수당 관리에서 반려 사유를 확인하고 수정한 뒤 다시 검토하세요.", "rejected");
  if (site.awaitingProposal) issue(site, "proposal", "미품의 " + site.awaitingProposal + "건", "검토 승인된 항목을 선택한 뒤 품의서 미리보기에서 인원과 금액을 확인하세요.");
  site.issues.sort((a,b) => actions.indexOf(a.action) - actions.indexOf(b.action));
}

export async function getMonthCloseCheck(month: unknown, userDataPath: string): Promise<MonthCloseCheck> {
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("점검할 근무월을 선택하세요.");
  return inspectMonth(month, getStoredAppSettingsSnapshot({userDataPath}));
}

// Always build the eligible list on the server. A stale browser cannot confirm a different row,
// supply the reviewer, or dismiss a hard stop by submitting arbitrary text.
export async function confirmWorkWarning(input: unknown, session: AuthSession, userDataPath: string) {
  const fail = (message:string) => ({ok:false as const,errorCode:"WORK_CONFIRMATION_FAILED",message});
  if (!session || !canPerformAction(session.role,"allowance-approval")) return fail("근무 확인 권한이 없습니다.");
  const {month,key} = (input ?? {}) as {month?:unknown;key?:unknown};
  if (typeof month!=="string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
    typeof key!=="string" || !/^[a-f0-9]{64}$/.test(key)) return fail("근무월과 확인할 항목을 다시 선택하세요.");
  try {
    if ((input as {noPayment?:unknown}).noPayment === true) {
      const report = await getMonthCloseCheck(month,userDataPath);
      const item = report.missingPerformance?.find(row=>row.reviewKey===key);
      if (!item || workConfirmations(month).has(key)) {
        return fail("회신이나 확인 기록이 달라졌습니다. 다시 점검해 해당 직원의 실적을 확인하세요.");
      }
      const entry: WorkConfirmation = {
        key,confirmationId:randomUUID(),months:[month],noPaymentCode:item.code,
        label:month+" 지급 대상 없음",guide:item.name+" ("+item.code+") · "+item.previousMonth+" 품의 "+item.amount.toLocaleString("ko-KR")+"원",
        reviewerId:session.userId,reviewer:session.displayName || session.loginId,confirmedAt:new Date().toISOString()
      };
      saveWorkConfirmation(entry);
      return {ok:true as const,data:entry};
    }
    const pending = await listPerformanceOverview({scheduleMonth:month},
      getStoredAppSettingsSnapshot({userDataPath}),"stored-only");
    const latest = listLatestPerformanceApprovalsByLogicalKey();
    const approved = approvedWork(latest,[month]);
    const confirmed = workConfirmations(month);
    if (confirmed.has(key)) return fail("이미 확인한 근무입니다. 다시 조회하면 확인 이력을 볼 수 있습니다.");
    const reviewed = reviewWork([...approved.values()].filter(e=>e.workDate.startsWith(month)),
      approved.values(),listStoredEmployees({includeDeleted:true}),latest);
    const checks = [...Array.from(reviewed.values()).flat(),...pending.groups.flatMap(group=>
      group.rows.filter(row=>row.approvalStatus==="pending" || row.needsReapproval).flatMap(row=>row.workChecks ?? []))];
    const current = checks.find(item=>item.reviewKey===key && item.reviewMonths?.includes(month));
    if (!current?.reviewMonths) return fail("실적 내용이 달라졌습니다. 다시 조회하고 근무 시간을 확인하세요.");
    const entry: WorkConfirmation = {key,confirmationId:randomUUID(),months:current.reviewMonths,label:current.label,guide:current.guide,
      reviewerId:session.userId,reviewer:session.displayName || session.loginId,confirmedAt:new Date().toISOString()};
    saveWorkConfirmation(entry);
    return {ok:true as const,data:entry};
  } catch { return fail("확인 기록을 저장하지 못했습니다. 다시 조회한 후 시도하세요."); }
}

export function cancelWorkConfirmation(input: unknown, session: AuthSession) {
  const fail = (message:string) => ({ok:false as const,errorCode:"WORK_CANCELLATION_FAILED",message});
  if (!session || !canPerformAction(session.role,"allowance-approval")) return fail("근무 확인을 취소할 권한이 없습니다.");
  const {month, key, confirmationId} = (input ?? {}) as {month?:unknown; key?:unknown; confirmationId?:unknown};
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
      typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || typeof confirmationId !== "string" || !confirmationId) {
    return fail("취소할 확인 기록을 다시 선택하세요.");
  }
  try {
    const entry = archiveWorkConfirmation(month, key, confirmationId, {
      reviewerId:session.userId, reviewer:session.displayName || session.loginId, at:new Date().toISOString()
    });
    return entry ? {ok:true as const,data:entry} :
      fail("이미 취소했거나 확인 기록이 바뀌었습니다. 다시 조회하고 확인 이력을 살펴보세요.");
  } catch { return fail("확인 취소를 저장하지 못했습니다. 다시 조회하고 확인 이력을 살펴보세요."); }
}

export async function inspectMonth(month: string, settings: {pendingDir: string; approvedDir: string}) {
  const report: MonthCloseCheck = {month, checkedAt: new Date().toISOString(), sites: [], notices: []};
  const sites = new Map<string, MonthCloseSite>();
  const siteFor: SiteFor = name => {
    const label = name?.trim() || "근무지 미확인";
    if (!sites.has(label)) sites.set(label, {
      name: label, scheduled:false, exported:false, published:false, returned:false,
      pending:0, rejected:0, reapproval:0, approved:0, reviewPending:0, reviewRejected:0,
      awaitingProposal:0, finalized:0, documented:0, amount:0, finalizedAmount:0, issues:[]
    });
    return sites.get(label)!;
  };
  const receivedCodes = new Set<string>();
  const people = new Set<string>();
  const outstanding = new Map<MonthCloseSite,Set<string>>();
  const mark = (site:MonthCloseSite,code:string | undefined,amount?:number,rejected=false) => {
    const summary = site.outstanding ??= {people:0,amount:0,unpriced:0,rejected:0,unknown:0};
    if (code?.trim() && !isLegacyUnknownCode(code)) {
      const ids = outstanding.get(site) ?? new Set<string>();
      ids.add(code.trim()); people.add(code.trim()); outstanding.set(site,ids);
      summary.people=ids.size;
    } else summary.unknown++;
    if (rejected) summary.rejected++;
    else if (amount===undefined) summary.unpriced++;
    else summary.amount+=amount;
  };
  const pending = await listPerformanceOverview({scheduleMonth:month}, settings, "stored-only");
  const schedules = listStoredMonthlySchedules(undefined, {from:month,to:month});
  const history = listStoredSchedulePlanExports().filter(record => record.scheduleMonth === month);
  const allCalculations = listApprovedAllowanceCalculationResults();
  const calculations = allCalculations.filter(item => item.workDate.slice(0,7) === month);
  const proposals = listAllowanceProposalApprovalHistory();
  const outputs = listStoredAllowanceDocumentExports();
  for (const site of listStoredSites()) {
    if (site.status === "active" && site.createdAt.slice(0,7) <= month) siteFor(site.name).siteId = site.id;
  }
  for (const schedule of schedules) {
    const site = siteFor(schedule.siteName ?? "");
    // The storage query returns the newest version first for each site/month.
    if (!site.scheduleId) {
      site.siteId = schedule.siteId;
      site.scheduleId = schedule.id;
    }
    site.scheduled = true;
  }
  const posted = new Map<MonthCloseSite, typeof history[number]>();
  for (const record of history) {
    const site = siteFor(record.siteName);
    const last = posted.get(site);
    if (record.publishStatus === "published" && (!last ||
      (record.publishedAt ?? record.exportedAt) > (last.publishedAt ?? last.exportedAt))) posted.set(site,record);
    if (site.scheduleId && record.scheduleId !== site.scheduleId) continue;
    site.exported = true;
  }
  for (const [site, record] of posted) {
    site.published = !site.scheduleId || record.scheduleId === site.scheduleId;
    if (!site.published) site.otherVersionPublished = true;
  }
  for (const file of pending.distributionComparisons ?? []) {
    const site = siteFor(file.site);
    site.returned = true;
    if (site.scheduleId) {
      if (!file.baseline?.scheduleId || file.notice) site.currentReturn ??= "unknown";
      else if (file.baseline.scheduleId === site.scheduleId) site.currentReturn = "matched";
      else {
        if (site.currentReturn !== "matched") site.currentReturn = "other";
        issue(site, "performance", "회신 버전 확인",
          file.fileName + " · 마지막 저장본과 다른 근무표로 작성한 회신입니다. 실적 관리에서 조회 후 ‘배포본 비교’로 현장에 보낸 원본을 확인하세요.");
      }
    }
    const checks = file.rows.filter(row => row.change === "missing" || row.duplicate || row.issue).length;
    if (file.notice || !file.baseline || checks) {
      issue(site, "performance", checks ? "배포본 대조 " + checks + "건" : "배포본 확인",
        file.fileName + " · 실적 관리에서 조회 후 ‘배포본 비교’를 열어 누락·중복과 연결된 원본을 확인하세요.");
    }
  }
  for (const group of pending.groups) {
    for (const row of group.rows) if (row.entry.employeeCode) receivedCodes.add(row.entry.employeeCode.trim());
    const site = siteFor(group.siteName);
    site.returned = true;
    if (group.rows.some(r=>r.correctionPending) && !site.issues.some(i=>i.label==="회신 수정 요청 중"))
      issue(site,"performance","회신 수정 요청 중","실적 관리에서 조회를 누르고 ‘수정 요청 중’ 또는 ‘재확인 필요’ 행을 선택해 이전 회신과 비교하세요.");
    site.pending += group.rows.filter(row => row.approvalStatus === "pending" && !row.needsReapproval).length;
    site.rejected += group.rejectedCount;
    const payable = group.rows.filter(row => row.approvalStatus !== "non-payable");
    for (const row of payable) {
      if (row.approvalStatus==="pending" || row.needsReapproval || row.approvalStatus==="rejected")
        mark(site,row.entry.employeeCode,undefined,row.approvalStatus==="rejected");
      if (row.approvalStatus === "pending" || row.needsReapproval) {
        for (const check of row.workChecks ?? []) {
          if (!check.confirmed && !site.issues.some(i => check.reviewKey ? i.reviewKey===check.reviewKey : i.guide===check.guide)) site.issues.push({
            ...check, action:"performance", employeeCode:row.entry.employeeCode
          });
        }
      }
      if (row.overtimeConflicts?.length) issue(site, "performance", "기존 품의와 겹치는 연장근무",
        `${row.entry.employeeName} · ${row.entry.sourceRowNumber}행 · 실적 상세의 ‘조치하기’에서 중복 시간을 확인하세요.`);
    }
    if (payable.some(row => isLegacyUnknownCode(row.entry.employeeCode) || !row.entry.employeeCode)) {
      issue(site,"performance","사번 확인","실적 상세에서 이름과 사번을 확인하고 임시 사번이 맞는지 확인하세요.");
    }
    if (payable.some(row => row.entry.alerts.some(alert => alert.severity === "error"))) {
      issue(site,"performance","실적 오류","실적 상세의 오류 안내에서 근무시간, 배정과 적용 시급을 확인하세요.");
    }
  }
  for (const file of pending.reapprovalFiles) siteFor(file.siteName).reapproval++;
  const paid = new Set(calculations.map(item => item.snapshot.performanceApprovalId));
  const latest = listLatestPerformanceApprovalsByLogicalKey();
  const approved = approvedWork(latest,[month]);
  report.reviewHistory = workConfirmationHistory(month).sort((a,b)=>
    (b.cancelled?.at ?? b.confirmedAt).localeCompare(a.cancelled?.at ?? a.confirmedAt));
  const confirmations = new Map(report.reviewHistory.filter(entry=>!entry.cancelled).map(entry=>[entry.key,entry]));
  const employees=listStoredEmployees({includeDeleted:true});
  const checks = reviewWork([...approved.values()].filter(entry=>entry.workDate.startsWith(month)),
    approved.values(),employees,latest,confirmations,comparisonSources(approved,latest));
  for (const [entry, warnings] of checks) {
    const site = siteFor(entry.siteName);
    for (const check of warnings) {
      if (!check.confirmed && !site.issues.some(i => check.reviewKey ? i.reviewKey===check.reviewKey : i.guide===check.guide)) site.issues.push({
        ...check,action:"review",employeeCode:entry.employeeCode
      });
    }
  }
  for (const approval of latest) {
    if (approval.workDate.slice(0,7) !== month) continue;
    const entry = parsePerformanceApprovalSnapshot(approval.snapshotJson)?.entry;
    if (entry?.employeeCode) receivedCodes.add(entry.employeeCode.trim());
    if (approval.decision !== "approved") continue;
    if (!entry) {
      report.notices.push({action:"performance",label:"승인 원본 확인",guide:approval.fileName + " · 승인 시점의 실적 정보를 읽지 못했습니다. 승인완료 목록을 확인하세요."});
      continue;
    }
    const site = siteFor(entry.siteName);
    site.returned = true;
    if (isNonPayablePerformanceEntry(entry)) continue;
    site.approved++;
    if (!paid.has(approval.id)) mark(site,entry.employeeCode);
    if (!paid.has(approval.id)) issue(site,"review","수당 계산 누락","승인된 실적에 연결된 수당이 없습니다. 실적 승인 내역과 수당 산출 내역을 확인하세요.");
    if (isLegacyUnknownCode(entry.employeeCode)) issue(site,"performance","임시 사번 확인","승인된 실적에 임시 사번이 있습니다. 인력 관리에서 실제 사번과 대조하세요.");
  }

  const cache = listStoredPerformanceFileDetails({directoryTypes:["pending"],scheduleMonth:month},
    {resolveApprovalFields:false,resolveEntryApprovalStatus:false});
  const known = new Map(cache.map(file => [fileKey(file.filePath),file]));
  let unreadable = false;
  const {filePaths} = await listPendingPerformanceFilePaths({
    pendingDir:settings.pendingDir,scheduleMonth:month,onReadError:()=>{unreadable=true;}
  });
  if (unreadable) report.notices.push({action:"performance",label:"대기 폴더 확인 필요",
    guide:"승인대기 폴더를 모두 읽지 못했습니다. 실적 관리에서 조회 후 접수 현황과 폴더 위치를 확인하세요."});
  for (const file of filePaths) {
    // A root-level reply with no month in its name may already belong to a different month.
    const stored = known.get(fileKey(file)) ?? getStoredPerformanceFileDetailByPath(file, "pending",
      {resolveApprovalFields:false, resolveEntryApprovalStatus:false});
    const info = await stat(file).catch(() => null);
    if (!stored || !info || stored.status === "error" || stored.fileSize !== info.size ||
        Math.abs(stored.modifiedTimeMs - info.mtimeMs) >= 1) {
      report.notices.push({action:"performance",label:"회신 파일 확인",
        guide:path.basename(file) + " · 접수 기록과 일치하는지 확인이 필요합니다. 실적 관리에서 조회하세요. 이미 승인한 사본은 대기 폴더 밖에 따로 보관하세요."});
    }
  }
  await checkCloseDocuments(report, siteFor, calculations, proposals, outputs, allCalculations);
  for (const match of inspectOvertimeMonth(month, calculations)) {
    issue(siteFor(match.site), match.settled ? "documents" : "review", match.label, match.guide);
  }
  const missing = missingPerformance(month,allCalculations,receivedCodes,employees);
  report.missingPerformance=[];
  if (missing.length) {
    const files = getSqliteDatabase()?.prepare(
      "SELECT id, site_name, received_at, file_size, modified_time_ms, duplicate_key FROM performance_files WHERE schedule_month=?"
    ).all(month) ?? [];
    const peopleByCode = new Map(employees.map(person=>[person.employeeCode.trim(),person]));
    const previous = new Map<string,typeof allCalculations>();
    for (const record of allCalculations) {
      if (record.status!=="proposal-approved" || !record.workDate.startsWith(missing[0].previousMonth)) continue;
      const code = record.employeeCode.trim();
      const group = previous.get(code) ?? [];
      group.push(record);
      previous.set(code,group);
    }
    const sitesByCode = new Map<string,Set<string>>();
    for (const schedule of schedules) for (const row of schedule.items) {
      if (!row.employeeCode || !schedule.siteName) continue;
      const code=row.employeeCode.trim(), names=sitesByCode.get(code) ?? new Set<string>();
      names.add(schedule.siteName); sitesByCode.set(code,names);
    }
    const notes = [...confirmations.values()].filter(entry=>!!entry.noPaymentCode);
    report.confirmedNoPayment=[];
    for (const item of missing) {
      const staff=peopleByCode.get(item.code)!;
      const prior=previous.get(item.code) ?? [];
      const names=sitesByCode.get(item.code) ?? new Set<string>();
      for (const r of prior) names.add(r.siteName);
      if (staff.currentSiteName) names.add(staff.currentSiteName);
      const reviewKey=noPaymentReviewKey(month,staff.id,item.code,
        prior.map(r=>JSON.stringify([r.id,r.siteName,r.workDate,r.snapshot.totalAllowanceAmount])),
        files.filter(file=>names.has(String(file.site_name))).map(file=>JSON.stringify(file)));
      if (confirmations.get(reviewKey)?.noPaymentCode===item.code) report.confirmedNoPayment.push(reviewKey);
      else report.missingPerformance.push({...item,reviewKey,recheck:notes.some(entry=>entry.noPaymentCode===item.code)});
    }
  }
  const {changes} = payReview(allCalculations,calculations);
  if (changes.length) report.payChangeDetails = explainPayChanges(allCalculations,changes);
  for (const item of calculations) {
    const site=siteFor(item.siteName);
    if (item.status==="pending" || item.status==="approved" || item.status==="rejected")
      mark(site,item.employeeCode,item.snapshot.totalAllowanceAmount,item.status==="rejected");
    if (item.status!=="approved" && item.status!=="proposal-approved") continue;
    const change=changes.find(c=>c.code===item.employeeCode.trim());
    if (change && !site.payChanges?.includes(change)) (site.payChanges??=[]).push(change);
  }
  report.outstandingPeople=people.size;
  for (const site of sites.values()) summarize(site);
  report.sites = [...sites.values()].sort((a,b) => Number(!a.issues.length) - Number(!b.issues.length) || a.name.localeCompare(b.name,"ko"));
  return report;
}
