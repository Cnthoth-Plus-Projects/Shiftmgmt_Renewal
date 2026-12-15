import path from "node:path";
import { stat } from "node:fs/promises";
import type { MonthCloseCheck, MonthCloseSite, CloseIssue } from "../../shared/domain/month-close";
import type { AllowanceDocumentExportRecord } from "../../shared/domain/allowance-document";
import type { AllowanceProposalApprovalRecord } from "../../shared/domain/allowance-workflow";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import { isNonPayablePerformanceEntry } from "../../shared/domain/performance-file";
import { isLegacyUnknownCode } from "../../shared/domain/legacy-identity";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredSchedulePlanExports } from "./schedule-plan-export-history-service";
import { listStoredSites } from "./site-storage-service";
import { listPendingPerformanceFilePaths } from "./performance-file-intake-service";
import { listStoredPerformanceFileDetails } from "./performance-file-storage-service";
import { listPerformanceOverview } from "./performance-management-service";
import { listLatestPerformanceApprovalsByLogicalKey } from "./performance-approval-service";
import { parsePerformanceApprovalSnapshot } from "./performance-approval-snapshot-service";
import { listApprovedAllowanceCalculationResults } from "./approved-allowance-calculation-service";
import { listAllowanceProposalApprovalHistory } from "./allowance-proposal-approval-service";
import { listStoredAllowanceDocumentExports } from "./allowance-document-export-history-service";

const fileKey = (file: string) => path.resolve(file).toLowerCase();
const kinds = {proposal: "품의서", attachment1: "별첨 1", attachment2: "별첨 2"} as const;
const actions = ["schedule", "performance", "review", "proposal", "documents"];
type SiteFor = (name: string) => MonthCloseSite;
const issue = (site: MonthCloseSite, action: CloseIssue["action"], label: string, guide: string, status?: CloseIssue["status"]) => {
  if (!site.issues.some(item => item.label === label && item.guide === guide)) site.issues.push({action, label, guide, status});
};

async function missingDocuments(record: AllowanceDocumentExportRecord) {
  const paths = new Set<string>();
  const missing: string[] = [];
  for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) {
    const file = record[`${kind}Path`];
    const name = record[`${kind}FileName`];
    if (file && name && path.isAbsolute(file) && path.basename(file) === name && !paths.has(fileKey(file))) {
      paths.add(fileKey(file));
      try {
        const info = await stat(file);
        if (info.isFile() && info.size > 0) continue;
      } catch { /* An inaccessible, moved or absent file needs the same manual follow-up. */ }
    }
    missing.push(kinds[kind]);
  }
  return missing;
}

function matchesOutput(record: AllowanceDocumentExportRecord, ids: Set<string>, total: number) {
  return record.calculationCount === ids.size && record.calculationIds.length === ids.size &&
    new Set(record.calculationIds).size === ids.size && record.calculationIds.every(id => ids.has(id)) &&
    record.totalAllowanceAmount === total;
}

// An approval can include several sites. Reconcile the entire set before crediting any of them.
// Only a reprint of that same set and total may stand in for the original export.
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
      for (const site of sites) issue(site, "documents", "품의 건수·금액 확인",
        "결재된 수당의 대상, 건수 또는 금액이 산출 내역과 다릅니다. 같은 달의 품의 이력과 산출 내역을 대조하세요.");
      continue;
    }
    for (const item of linked) {
      const site = siteFor(item.siteName);
      site.finalized++;
      site.finalizedAmount += item.snapshot.totalAllowanceAmount;
    }
    const original = documents.find(doc => doc.id === record.exportRecordId);
    if (!original || !matchesOutput(original, ids, total)) {
      for (const site of sites) issue(site, "documents", "출력 이력 확인",
        "결재에 연결된 출력 이력이 없거나 대상·금액이 다릅니다. 품의 이력과 문서 상세를 확인하세요.");
      continue;
    }
    let missing = await missingDocuments(original);
    if (missing.length) {
      for (const doc of documents) {
        if (doc.id === original.id || doc.exportedAt < original.exportedAt || !matchesOutput(doc, ids, total)) continue;
        missing = await missingDocuments(doc);
        if (!missing.length) break;
      }
    }
    if (missing.length) {
      for (const site of sites) issue(site, "documents", missing.join("·") + " 확인",
        "출력 당시 경로에서 파일이 없거나 비어 있거나 열 수 없습니다. 문서 상세에서 경로를 확인하고 필요하면 같은 대상을 다시 출력하세요.");
    } else {
      for (const item of linked) siteFor(item.siteName).documented++;
    }
  }
}

function summarize(site: MonthCloseSite) {
  if (!site.scheduled) issue(site, "schedule", "근무표 없음", "근무지와 월을 고르고 근무표를 생성하세요. 해당 월에 운영한 근무지인지 먼저 확인하세요.");
  else if (!site.exported) issue(site, "schedule", "근무표 미출력", "생성한 근무표를 확인한 뒤 엑셀로 출력해 현장에 전달하세요.");
  else if (!site.published && !site.returned) issue(site, "schedule", "배포 확인", "엑셀 출력 이력만 있습니다. 근무표를 현장에 전달했는지 확인하세요.");
  if (site.exported && !site.returned) issue(site, "performance", "회신 미접수", "현장에서 받은 엑셀을 승인대기 폴더에 넣고 실적 관리에서 조회하세요.");
  if (site.pending) issue(site, "performance", "실적 승인 대기 " + site.pending + "건", "실적 관리에서 조회를 누른 뒤 근무일·근무자·시간과 시급을 확인하고 승인하세요.", "pending");
  if (site.rejected) issue(site, "performance", "실적 반려 " + site.rejected + "건", "실적 관리에서 조회를 누르세요. 반려 사유를 보고 수정한 회신을 다시 접수하세요.", "rejected");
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
  for (const record of history) {
    const site = siteFor(record.siteName);
    if (site.scheduleId && record.scheduleId !== site.scheduleId) continue;
    site.exported = true;
    site.published ||= record.publishStatus === "published";
  }
  for (const file of pending.distributionComparisons ?? []) {
    const site = siteFor(file.site);
    site.returned = true;
    const checks = file.rows.filter(row => row.change === "missing" || row.duplicate || row.issue).length;
    if (file.notice || !file.baseline || checks) {
      issue(site, "performance", checks ? "배포본 대조 " + checks + "건" : "배포본 확인",
        file.fileName + " · 실적 관리에서 조회 후 ‘배포본 비교’를 열어 누락·중복과 연결된 원본을 확인하세요.");
    }
  }
  for (const group of pending.groups) {
    const site = siteFor(group.siteName);
    site.returned = true;
    site.pending += group.rows.filter(row => row.approvalStatus === "pending" && !row.needsReapproval).length;
    site.rejected += group.rejectedCount;
    const payable = group.rows.filter(row => row.approvalStatus !== "non-payable");
    if (payable.some(row => isLegacyUnknownCode(row.entry.employeeCode) || !row.entry.employeeCode)) {
      issue(site,"performance","사번 확인","실적 상세에서 이름과 사번을 확인하고 임시 사번이 맞는지 확인하세요.");
    }
    if (payable.some(row => row.entry.alerts.some(alert => alert.severity === "error"))) {
      issue(site,"performance","실적 오류","실적 상세의 오류 안내에서 근무시간, 배정과 적용 시급을 확인하세요.");
    }
  }
  for (const file of pending.reapprovalFiles) siteFor(file.siteName).reapproval++;
  const paid = new Set(calculations.map(item => item.snapshot.performanceApprovalId));
  for (const approval of listLatestPerformanceApprovalsByLogicalKey()) {
    if (approval.workDate.slice(0,7) !== month || approval.decision !== "approved") continue;
    const entry = parsePerformanceApprovalSnapshot(approval.snapshotJson)?.entry;
    if (!entry) {
      report.notices.push({action:"performance",label:"승인 원본 확인",guide:approval.fileName + " · 승인 시점의 실적 정보를 읽지 못했습니다. 승인완료 목록을 확인하세요."});
      continue;
    }
    const site = siteFor(entry.siteName);
    site.returned = true;
    if (isNonPayablePerformanceEntry(entry)) continue;
    site.approved++;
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
    const stored = known.get(fileKey(file));
    const info = await stat(file).catch(() => null);
    if (!stored || !info || stored.status === "error" || stored.fileSize !== info.size ||
        Math.abs(stored.modifiedTimeMs - info.mtimeMs) >= 1) {
      report.notices.push({action:"performance",label:"회신 파일 확인",
        guide:path.basename(file) + " · 접수 기록과 일치하는지 확인이 필요합니다. 실적 관리에서 조회하세요. 이미 승인한 사본은 대기 폴더 밖에 따로 보관하세요."});
    }
  }
  await checkCloseDocuments(report, siteFor, calculations, proposals, outputs, allCalculations);
  for (const site of sites.values()) summarize(site);
  report.sites = [...sites.values()].sort((a,b) => Number(!a.issues.length) - Number(!b.issues.length) || a.name.localeCompare(b.name,"ko"));
  return report;
}
