import type { BridgeResult, SchedulePreparationContext } from "../../shared/bridge/contracts";
import type { AuthSession, MonthlyScheduleRecord, SiteRecord } from "../../shared/domain/model";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import { checkLabels, type PublicationReport, type CheckKey } from "../../shared/domain/schedule-publication";
import { createButton, el, sharedDialog, showConfirm, showNotice } from "./operations-ui";
import { isLegacyNoc, NOC_CAPACITY_NOTICE } from "../../shared/domain/noc-roster";
import type { SchedulePreviewResult } from "./schedule-model";
import type { SimPlan } from "../../shared/domain/schedule-simulation";

export interface ActionSnapshot {
  generationId: number;
  siteId: string;
  targetMonth: string;
  selectedScheduleId: string;
  actorKey: string;
  exportId: string | null;
}

export interface ScheduleActionsContext {
  missingHolidayYear?: number;
  snapshot: ActionSnapshot;
  isCurrent: (snapshot: ActionSnapshot) => boolean;
  isAlive: () => boolean;
  beginAction: () => number | null;
  endAction: (lease: number) => void;
  readResult: <T>(result: BridgeResult<T>, label: string) => T;
  resolveCheck: (key:CheckKey) => void;
  refreshContext: (exportId?:string) => Promise<SchedulePreparationContext | null>;
  site: SiteRecord | null;
  targetMonth: string;
  session: AuthSession | null;
  previewData: SchedulePreviewResult | null;
  selectedScheduleId: string;
  storedSchedules: MonthlyScheduleRecord[];
  currentExportRecord: SchedulePlanExportRecord | null;
  onScheduleCreated: (record: MonthlyScheduleRecord, simulation?:SimPlan) => Promise<ScheduleActionsContext | null>;
  onExportCompleted: (record: SchedulePlanExportRecord) => Promise<boolean>;
  onPublishCompleted: (record: SchedulePlanExportRecord) => Promise<boolean>;
}

function permitted(ctx: ScheduleActionsContext): boolean {
  return ctx.isCurrent(ctx.snapshot) && !!ctx.session &&
    (ctx.session.role === "admin" || ctx.session.role === "planner");
}

async function operate(ctx: ScheduleActionsContext, label: string, task: () => Promise<void>): Promise<void> {
  if (!permitted(ctx)) return;
  const lease = ctx.beginAction();
  if (lease === null) return;
  try { await task(); }
  catch (error) {
    if (ctx.isCurrent(ctx.snapshot)) showNotice(label, error instanceof Error ? error.message : "작업을 확인하지 못했습니다. 자료를 새로고침해 주세요.");
  } finally { ctx.endAction(lease); }
}

export async function executeCreateSchedule(ctx: ScheduleActionsContext, confirmedSimulation?:SimPlan, onRefused?:(message:string)=>void): Promise<void> {
  if (!permitted(ctx)) return;
  const { site, targetMonth } = ctx;
  const previewData=ctx.previewData;
  if (!site || !previewData?.pattern || previewData.fatalIssues.length || !previewData.items.length) {
    showNotice("생성 불가", "근무지와 생성 불가 사유를 확인한 후 미리보기를 다시 조회해 주세요."); return;
  }
  const pattern = previewData.pattern;
  const exists = ctx.storedSchedules.some(s => s.siteId === site.id && s.scheduleMonth === targetMonth);
  const save=() => operate(ctx, "저장 확인 실패", async () => {
      const bridge = window.appBridge;
      if (!bridge || !ctx.isCurrent(ctx.snapshot)) return;
      const response = await bridge.saveMonthlySchedule({
        siteId: site.id, scheduleMonth: targetMonth, patternId: pattern.id,
        generatedBy: ctx.session!.displayName || ctx.session!.loginId,
        simulation:confirmedSimulation?.changes,
        templateVersionId:confirmedSimulation?ctx.storedSchedules.find(s=>s.id===ctx.selectedScheduleId)?.templateVersionId:undefined,
        items: (confirmedSimulation?.items??previewData.items).map(it => ({ employeeCode: it.employeeCode, teamLabel: it.teamLabel, sortOrder: it.sortOrder, workDate: it.workDate, dutyCode: it.dutyCode, startTime: it.startTime, endTime: it.endTime, breakMinutes: it.breakMinutes })),
      });
      if (!ctx.isCurrent(ctx.snapshot)) return;
      if (!response.ok && onRefused) {
        onRefused(response.message);
        return;
      }
      const record = ctx.readResult(response, "근무표 저장");
      if (!record?.id || record.siteId !== site.id || record.scheduleMonth !== targetMonth || record.patternId !== pattern.id) throw new Error("저장 응답의 대상이 다릅니다. 다시 저장하지 말고 목록을 새로고침해 확인해 주세요.");
      const savedContext = await ctx.onScheduleCreated(record,confirmedSimulation);
      if (!savedContext) return;
      try {
        await exportSavedSchedule(savedContext, record);
      } catch (error) {
        if (savedContext.isCurrent(savedContext.snapshot)) {
          const reason = error instanceof Error ? error.message : "출력 결과를 확인할 수 없습니다.";
          showNotice("근무표 저장 완료 · Excel 확인 필요", `${reason}\n‘생성/게시 이력’에서 파일 경로를 먼저 확인하세요. 파일이 없으면 운영 관리의 업무 폴더를 확인하고, 지금 선택된 저장본에서 ‘엑셀 생성’을 누르세요.`, "warning");
        }
      }
    });
  const holidayWarning = ctx.missingHolidayYear ? ctx.missingHolidayYear +
    "년 공휴일이 등록되지 않았습니다. 평일 공휴일에도 일반 근무가 배정될 수 있습니다. ‘취소’ 후 공휴일을 먼저 확인하세요." : undefined;
  if (confirmedSimulation) {
    if (!holidayWarning) return save();
    // The simulation keeps its edits until this promise resolves.
    return new Promise<void>(resolve => {
      showConfirm({title:"공휴일을 확인하세요", message:holidayWarning, confirmLabel:"확인하고 저장",
        onConfirm:async()=>{try { await save(); } finally { resolve(); }},
        onCancel:()=>{ onRefused?.("공휴일을 등록한 뒤 근무표를 다시 열어 주세요."); resolve(); }});
    });
  }
  showConfirm({
    title: exists ? "같은 달 근무표 새로 저장" : "근무표 저장",
    subMessage: holidayWarning,
    message: `${site.name} · ${targetMonth} · ${new Set(previewData.rows.map(r => r.employeeCode)).size}명\n${exists ? "기존 근무표와 이력을 유지하고 새 기록으로 저장합니다." : "미리보기 내용을 근무표로 저장합니다."}\n운영 관리에서 선택한 폴더의 해당 연도·월에 Excel 파일도 만듭니다.`,
    confirmLabel: "저장하고 Excel 만들기", variant: "primary",onConfirm:save
  });
}

async function exportSavedSchedule(ctx: ScheduleActionsContext, saved: MonthlyScheduleRecord, useNocCopy = false): Promise<void> {
  const bridge = window.appBridge;
  if (!bridge || !ctx.isCurrent(ctx.snapshot)) return;
  const previewResponse = useNocCopy ? await bridge.previewMonthlySchedulePlan(saved.id, true) : await bridge.previewMonthlySchedulePlan(saved.id);
  if (!ctx.isCurrent(ctx.snapshot)) return;
  if (!previewResponse.ok && !useNocCopy && isLegacyNoc(saved) && previewResponse.message?.includes(NOC_CAPACITY_NOTICE)) {
    showConfirm({
      title: "모두 표시하려면 2번 양식이 필요합니다",
      message: previewResponse.message + "\n저장된 근무표와 기존 파일은 그대로 둡니다. 같은 배정으로 주간 12명까지 표시하는 새 엑셀 파일을 만들까요?",
      confirmLabel: "2번 양식으로 별도 출력", variant: "primary",
      onConfirm: () => operate(ctx, "엑셀 생성 확인 실패", () => exportSavedSchedule(ctx, saved, true))
    });
    return;
  }
  const preview = ctx.readResult(previewResponse, "엑셀 미리보기");
  if (!preview || preview.scheduleId !== saved.id) throw new Error("엑셀 미리보기를 확인하지 못했습니다. 저장본과 양식 설정을 확인해 주세요.");
  const response = useNocCopy ? await bridge.exportMonthlySchedulePlan(saved.id, true) : await bridge.exportMonthlySchedulePlan(saved.id);
  if (!ctx.isCurrent(ctx.snapshot)) return;
  const record = ctx.readResult(response, "엑셀 생성");
  if (!record?.id || record.scheduleId !== saved.id || record.scheduleMonth !== ctx.targetMonth || !record.outputPath) throw new Error("생성 파일의 대상을 확인하지 못했습니다. 이력을 새로고침해 확인해 주세요.");
  if (await ctx.onExportCompleted(record) && ctx.isAlive()) {
    showNotice("엑셀 생성 완료", `설정한 폴더에 근무표를 저장했습니다.\n${record.outputPath}\n‘생성/게시 이력’에서 이 경로를 다시 확인할 수 있습니다.`);
  }
}

export async function executeExportExcel(ctx: ScheduleActionsContext): Promise<void> {
  if (!permitted(ctx)) return;
  const saved = ctx.storedSchedules.find(s => s.id === ctx.selectedScheduleId && s.siteId === ctx.snapshot.siteId && s.scheduleMonth === ctx.targetMonth);
  if (!saved) { showNotice("엑셀 생성 불가", "먼저 근무표를 저장하거나 저장본을 선택해 주세요."); return; }
  showConfirm({
    title: "엑셀 근무표 생성",
    message: `${ctx.site?.name || saved.siteName || ""} · ${ctx.targetMonth}\n저장된 레이아웃으로 엑셀 파일을 만듭니다. 같은 이름의 파일이 있으면 번호를 붙여 새 파일로 저장합니다.`,
    confirmLabel: "생성", variant: "primary",
    onConfirm: () => operate(ctx, "엑셀 생성 확인 실패", () => exportSavedSchedule(ctx, saved)),
  });
}

function confirmPublication(ctx:ScheduleActionsContext, report:PublicationReport, summary:string, publish:()=>Promise<void>) {
  const content = el("div","publish-review");
  const blocked = report.checks.some(c=>c.blocked);
  const issues = report.checks.filter(c=>c.details.length);
  content.append(el("p","publish-identity",summary), el("strong","",
    blocked ? "수정이 필요한 항목을 해결한 뒤 다시 게시하세요." :
    issues.length ? "확인할 항목이 "+issues.length+"개 있습니다. 내용을 검토한 뒤 게시하세요." : "일곱 가지 점검을 통과했습니다."));
  const labels:Record<CheckKey,string> = {assignment:"배정 수정",overlap:"근무표 확인",team:"인력 배정",
    employment:"배정 기간 확인",holiday:"공휴일 설정",hours:"시뮬레이션 열기",folder:"저장 폴더 설정"};
  for (const item of report.checks) {
    const row=el("div","publication-row");
    const state = !item.details.length ? "통과" : item.blocked ? "수정 필요" : "확인 권장";
    row.dataset.state=state;
    row.append(el("span","publication-state",state),el("strong","",checkLabels[item.key]));
    if (item.details.length) {
      if (item.regenerate) row.append(createButton("엑셀 다시 생성","secondary",()=>{
        sharedDialog.close();
        if (ctx.isCurrent(ctx.snapshot)) void executeExportExcel(ctx);
      }));
      else if ((item.key==="holiday" || item.key==="folder") && ctx.session?.role!=="admin")
        row.append(el("span","","관리자에게 "+labels[item.key]+" 요청"));
      else row.append(createButton(labels[item.key],"secondary",()=>{
        sharedDialog.close();
        if (ctx.isCurrent(ctx.snapshot)) ctx.resolveCheck(item.key);
      }));
      const info=el("details","");
      info.open=item.blocked;
      info.append(el("summary","",item.details[0]+(item.details.length>1 ? " 외 "+(item.details.length-1)+"건" : "")));
      for (const text of item.details.slice(1)) info.append(el("p","",text));
      info.append(el("p","",item.regenerate ? "‘엑셀 다시 생성’을 누르세요. 새 파일을 만든 다음 게시를 다시 눌러 주세요." :
        item.key==="folder" ? "위치를 확인한 뒤 다시 게시하세요." :
        "배정을 바꾸셨다면 근무표를 다시 저장하고 엑셀을 새로 생성하세요."));
      row.append(info);
    }
    content.append(row);
  }
  content.append(el("p","","같은 이름의 파일이 있으면 새 이름으로 게시합니다."));
  sharedDialog.open({title:"근무표 배포 전 점검",id:"schedule-publish-review",content,width:"720px",
    initialFocusSelector:"#publish-cancel",buttons:[
      {id:"publish-cancel",label:blocked?"닫기":"취소",variant:"secondary",onClick:()=>sharedDialog.close()},
      {id:"publish-confirm",label:blocked?"수정 후 게시":issues.length?"확인하고 게시":"게시",variant:"primary",
       disabled:blocked,onClick:async()=>{ if (blocked) return; sharedDialog.close(); await publish(); }}
    ]});
}

export async function executePublishSchedule(ctx: ScheduleActionsContext): Promise<void> {
  if (!permitted(ctx)) return;
  const record = ctx.currentExportRecord;
  const saved = ctx.storedSchedules.find(s => s.id === ctx.selectedScheduleId && s.siteId === ctx.snapshot.siteId && s.scheduleMonth === ctx.targetMonth);
  if (!saved || !record || record.scheduleId !== saved.id || record.scheduleMonth !== ctx.targetMonth) {
    showNotice("게시 불가", "현재 저장본을 선택하고 이 화면에서 엑셀을 새로 생성해 주세요."); return;
  }
  let context: SchedulePreparationContext | null;
  try { context = await ctx.refreshContext(record.id); }
  catch (error) { if (ctx.isCurrent(ctx.snapshot)) showNotice("게시 폴더 조회 실패", error instanceof Error ? error.message : "게시 폴더 설정을 확인해 주세요."); return; }
  if (!ctx.isCurrent(ctx.snapshot) || !context?.publishDirectory) return;
  const confirmedDirectory = context.publishDirectory;
  const report = context.publication;
  if (!report || report.exportId !== record.id) { showNotice("게시 보류","점검 결과를 확인하지 못했습니다. 다시 게시해 주세요."); return; }
  confirmPublication(ctx,report,(saved.siteName||record.siteName)+" · "+ctx.targetMonth+" · "+new Set(saved.items.map(it=>it.employeeId)).size+"명\n"+record.outputFileName+"\n"+confirmedDirectory, () => operate(ctx, "게시 확인 실패", async () => {
      const bridge = window.appBridge;
      if (!bridge || !ctx.isCurrent(ctx.snapshot)) return;
      const latest = await ctx.refreshContext(record.id);
      if (!ctx.isCurrent(ctx.snapshot)) return;
      if (!latest || latest.publishDirectory !== confirmedDirectory) throw new Error("게시 폴더 설정이 변경되었습니다. 대상을 다시 확인하고 게시해 주세요.");
      if (JSON.stringify(latest.publication)!==JSON.stringify(report)) throw new Error("점검 결과가 바뀌었습니다. 게시를 다시 눌러 변경된 내용을 확인하세요.");
      const response = await bridge.publishSchedulePlanExport(record.id);
      if (!ctx.isCurrent(ctx.snapshot)) return;
      const published = ctx.readResult(response, "게시");
      const repost = record.publishStatus === "published" && published?.id && published.publishedAt &&
        published.outputPath === record.outputPath && published.exportedAt === record.exportedAt &&
        published.outputSha256 === record.outputSha256 && published.scheduleMonth === record.scheduleMonth;
      if (!published || (!repost && published.id !== record.id) || published.scheduleId !== saved.id ||
        published.publishStatus !== "published" || !published.publishedPath) throw new Error("게시 결과를 확인하지 못했습니다. 이력을 새로고침해 확인해 주세요.");
      if (await ctx.onPublishCompleted(published) && ctx.isAlive()) showNotice("게시 완료", `게시 경로: ${published.publishedPath}\n생성·게시 이력에서 확인할 수 있습니다.`);
    }));
}
