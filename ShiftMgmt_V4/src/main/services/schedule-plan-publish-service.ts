import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import { checkRoster, type PublicationReport } from "../../shared/domain/schedule-publication";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import {
  listStoredSchedulePlanExports,
  markStoredSchedulePlanExportPublished
} from "./schedule-plan-export-history-service";
import { listStoredHolidayCalendars } from "./operations-storage-service";
import { listStoredEmployees } from "./employee-storage-service";
import { listSiteAssignmentHistory } from "./employee-history-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import { listStoredShiftPatterns } from "./shift-pattern-storage-service";

function checkDestination(folder:string) {
  if (!path.isAbsolute(folder)) throw new Error();
  let root = folder;
  while (!existsSync(root) && path.dirname(root) !== root) root = path.dirname(root);
  if (!statSync(root).isDirectory()) throw new Error();
  const probe = path.join(root,".shiftmgmt-"+randomUUID()+".tmp");
  const file = openSync(probe,"wx");
  try { closeSync(file); } finally { unlinkSync(probe); }
}

// Only the checked bytes can be posted, even if Excel saves the source again during confirmation.
function readOriginal(file: SchedulePlanExportRecord) {
  if (!file.outputFileName || path.basename(file.outputPath)!==file.outputFileName ||
      !/\.xlsx$/i.test(file.outputFileName) || !path.isAbsolute(file.outputPath)) throw new Error();
  const info = statSync(file.outputPath);
  if (!info.isFile() || !info.size) throw new Error();
  if (!file.outputSha256) return "이전 버전에서 생성해 원본 여부를 확인할 수 없습니다. 엑셀을 새로 생성하세요.";
  const bytes = readFileSync(file.outputPath);
  if (createHash("sha256").update(bytes).digest("hex") !== file.outputSha256)
    return "생성한 뒤 엑셀이 달라졌습니다. 다른 근무표이거나 손상된 파일일 수 있습니다. 원본을 보관하고 엑셀을 새로 생성하세요.";
  return bytes;
}

function reviewPublication(exportId: string, directory: string,
  settings: ReturnType<typeof getStoredAppSettingsSnapshot>, holidays?:string[], history = listStoredSchedulePlanExports()) {
  const file = history.find(e=>e.id===exportId);
  if (!file) throw new Error("게시할 엑셀 이력이 없습니다. 근무표를 다시 생성하세요.");
  const month = file.scheduleMonth;
  const [year, number] = month.split("-").map(Number);
  const from = new Date(Date.UTC(year,number-2,1)).toISOString().slice(0,7);
  const to = new Date(Date.UTC(year,number,1)).toISOString().slice(0,7);
  const schedules = listStoredMonthlySchedules(undefined,{from,to,includeInactive:true});
  const saved = schedules.find(s=>s.id===file.scheduleId && s.scheduleMonth===month);
  if (!saved) throw new Error("저장한 근무표를 찾지 못했습니다. 저장본을 다시 선택하세요.");
  const pattern = listStoredShiftPatterns(saved.siteId).find(p=>p.id===saved.patternId);
  // Compare the last publication for each other site, never an unissued draft.
  // For this site's neighboring months keep the saved roster as a fallback.
  const published = new Map<string,string>();
  for (const entry of history) {
    if (entry.publishStatus !== "published" || entry.scheduleMonth < from || entry.scheduleMonth > to) continue;
    const at = entry.publishedAt ?? entry.exportedAt;
    if ((published.get(entry.scheduleId) ?? "") < at) published.set(entry.scheduleId,at);
  }
  const adjacent = new Map<string,typeof saved>();
  for (const candidate of schedules) {
    if (candidate.siteId === saved.siteId ? candidate.scheduleMonth === month : !published.has(candidate.id)) continue;
    const key = candidate.scheduleMonth + "/" + candidate.siteId;
    const current = adjacent.get(key);
    if (!current || (published.get(candidate.id) ?? "") > (published.get(current.id) ?? "")) adjacent.set(key,candidate);
  }
  const checks = checkRoster(saved,
    pattern, listStoredEmployees({includeDeleted:true}), listSiteAssignmentHistory(saved.siteId),
    holidays ?? listStoredHolidayCalendars().flatMap(c=>c.items.map(i=>i.holidayDate)), {
      consecutiveNightLimit: settings.scheduleConsecutiveNightLimit, minimumRestMinutes: settings.scheduleMinimumRestMinutes,
      requireWeeklyHoliday: settings.scheduleRequireWeeklyHoliday, weeklyMaxMinutes: settings.scheduleWeeklyMaxMinutes
    }, [...adjacent.values()]);
  const files = checks.find(c=>c.key==="folder")!;
  let bytes: Buffer | undefined;
  try {
    const result = readOriginal(file);
    if (typeof result === "string") files.details.push(result);
    else bytes = result;
  } catch { files.details.push("생성한 엑셀을 읽지 못했습니다. 원본 위치를 확인하거나 엑셀을 다시 생성하세요."); }
  if (!bytes) files.regenerate = true;
  try { checkDestination(directory); }
  catch { files.details.push("게시 폴더에 쓸 수 없습니다. 드라이브 연결과 폴더 권한을 확인하세요."); }
  files.blocked = files.details.length>0;
  return {report:{exportId, checks}, bytes};
}

export function inspectPublication(exportId: string, directory: string,
  settings: ReturnType<typeof getStoredAppSettingsSnapshot>, holidays?:string[]): PublicationReport {
  return reviewPublication(exportId,directory,settings,holidays).report;
}


export const resolveSchedulePlanPublishDirectory = (input: {
  userDataPath: string;
  env?: NodeJS.ProcessEnv;
}) => path.join(getStoredAppSettingsSnapshot(input).scheduleExportDir, "배포");

export const publishSchedulePlanExport = (input: {
  exportId: string;
  userDataPath: string;
  outputDir?: string;
  env?: NodeJS.ProcessEnv;
}): SchedulePlanExportRecord | null => {
  const history = listStoredSchedulePlanExports();
  const exportRecord = history.find((item) => item.id === input.exportId);

  if (!exportRecord) {
    return null;
  }

  const outputDir =
    input.outputDir ??
    resolveSchedulePlanPublishDirectory({
      userDataPath: input.userDataPath,
      env: input.env
    });
  const {report,bytes} = reviewPublication(input.exportId,outputDir,getStoredAppSettingsSnapshot(input),undefined,history);
  const failure = report.checks.find(check=>check.blocked);
  if (failure) throw new Error("배포 전 확인이 필요합니다. "+failure.details[0]);
  if (!bytes) throw new Error("엑셀을 새로 생성한 뒤 게시하세요.");
  mkdirSync(outputDir, { recursive: true });

  const extension = path.extname(exportRecord.outputFileName);
  const baseName = path.basename(exportRecord.outputFileName, extension);
  let publishedPath = path.resolve(outputDir, exportRecord.outputFileName);
  let duplicateIndex = 1;

  while (existsSync(publishedPath)) {
    publishedPath = path.resolve(
      outputDir,
      `${baseName}_dup${String(duplicateIndex).padStart(2, "0")}${extension}`
    );
    duplicateIndex += 1;
  }

  const fd = openSync(publishedPath,"wx");
  try {
    try { writeFileSync(fd,bytes); } finally { closeSync(fd); }
    const posted = markStoredSchedulePlanExportPublished({exportId:input.exportId,publishedPath});
    if (!posted) throw new Error("게시 이력을 저장하지 못했습니다. 다시 확인하세요.");
    return posted;
  } catch (error) {
    unlinkSync(publishedPath);
    throw error;
  }
};
