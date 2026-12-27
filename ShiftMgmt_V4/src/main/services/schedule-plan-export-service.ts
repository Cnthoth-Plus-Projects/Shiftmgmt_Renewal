import { DocumentOutputBatch } from "./document-output-batch";
import path from "node:path";

import type { SchedulePlanExportRecord } from "../../shared/domain/schedule-plan";
import { getStoredAppSettingsSnapshot } from "./app-settings-storage-service";
import { isPangyoNoc, NOC_TEMPLATE } from "../../shared/domain/noc-roster";
import { buildSchedulePlanCalendarDates, writeSchedulePlanWorkbook } from "./schedule-plan-adapter";
import { listStoredHolidayCalendars } from "./operations-storage-service";
import { saveStoredSchedulePlanExport } from "./schedule-plan-export-history-service";
import { previewMonthlySchedulePlan } from "./schedule-plan-preview-service";
import { listStoredMonthlySchedules } from "./monthly-schedule-storage-service";
import {
  resolveSchedulePlanTemplateLayout,
  scheduleTemplateForSite
} from "./schedule-plan-template-service";
import { resolveMonthlyDocumentOutputPath } from "./document-layout-excel-render-service";
import { getDocumentLayout } from "./document-layout-storage-service";
import { distributionReference } from "./performance-distribution-service";

const getRowNumber = (address: string) => Number(address.match(/\d+$/)?.[0] ?? 0);
const CALENDAR_DEFAULT_FILL = "FFFFFFFF";
const HOLIDAY_FILL = "FFFFD1D1";
const SCHEDULE_ODD_ROW_FILL = "FFF2F2F2";
const SCHEDULE_EVEN_ROW_FILL = "FFFFFFFF";

const createScheduleCellFillUpdates = async (input: {
  template: ReturnType<typeof scheduleTemplateForSite>;
  scheduleMonth: string;
}) => {
  const [yearText, monthText] = input.scheduleMonth.split("-");
  const year = Number(yearText);
  const month = Number(monthText);

  if (!Number.isInteger(year) || !Number.isInteger(month)) {
    return [];
  }

  const layout = await resolveSchedulePlanTemplateLayout(input.template);
  const calendarDates = buildSchedulePlanCalendarDates(input.scheduleMonth);
  const calendarYears = new Set(calendarDates.map((date) => Number(date.split("-")[0])));
  const holidayDates = new Set(
    Array.from(calendarYears)
      .flatMap((calendarYear) => listStoredHolidayCalendars(calendarYear))
      .flatMap((calendar) => calendar.items)
      .map((item) => item.holidayDate)
  );
  const cellFillMap = new Map<string, string>();
  let calendarIndex = 0;

  layout.weekBlocks.forEach((weekBlock) => {
    weekBlock.daySlots.forEach((daySlot) => {
      const workDate = calendarDates[calendarIndex];

      if (workDate) {
        cellFillMap.set(
          daySlot.dateAddress,
          holidayDates.has(workDate) ? HOLIDAY_FILL : CALENDAR_DEFAULT_FILL
        );
      }

      calendarIndex += 1;
    });
  });

  layout.rescheduleDateCells.forEach((dateAddress, index) => {
    if (index >= new Date(year, month, 0).getDate()) {
      return;
    }

    const workDate = `${input.scheduleMonth}-${String(index + 1).padStart(2, "0")}`;
    const rowNumber = getRowNumber(dateAddress);
    const rowFillColor = holidayDates.has(workDate)
      ? HOLIDAY_FILL
      : index % 2 === 0
        ? SCHEDULE_ODD_ROW_FILL
        : SCHEDULE_EVEN_ROW_FILL;
    cellFillMap.set(dateAddress, rowFillColor);

    layout.supportedWorkingDutyCodes.forEach((dutyCode) => {
      (layout.regularPlanColumns[dutyCode] ?? []).forEach((columnLetter) => {
        cellFillMap.set(`${columnLetter}${rowNumber}`, rowFillColor);
      });

      (layout.changedPlanColumns[dutyCode] ?? []).forEach((columnLetter) => {
        cellFillMap.set(`${columnLetter}${rowNumber}`, rowFillColor);
      });
    });

    (layout.changeReasonColumns ?? [layout.changeReasonColumn]).forEach((columnLetter) => {
      cellFillMap.set(`${columnLetter}${rowNumber}`, rowFillColor);
    });
  });

  return Array.from(cellFillMap.entries()).map(([address, colorArgb]) => ({
    address,
    colorArgb
  }));
};

export const exportMonthlySchedulePlan = async (input: {
  scheduleId: string;
  useNocCopy?: boolean;
  userDataPath: string;
  outputDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<SchedulePlanExportRecord | null> => {
  const preview = await previewMonthlySchedulePlan(input.scheduleId, input.useNocCopy);

  if (!preview) {
    return null;
  }

  const schedule = listStoredMonthlySchedules().find((item) => item.id === input.scheduleId);

  if (!schedule) {
    return null;
  }

  const template = scheduleTemplateForSite(schedule.siteName, schedule.templateVersionId, input.useNocCopy);
  const layout = await resolveSchedulePlanTemplateLayout(template);
  const documentLayoutVariant = layout.variant === "sample2" ? "template2" : "template1";
  const layoutSnapshot = getDocumentLayout({
    documentKind: "schedule-xlsx",
    variant: documentLayoutVariant
  });
  const definition = layoutSnapshot.definition;

  const [yearText, monthText] = preview.scheduleMonth.split("-");
  const year = Number(yearText);
  const monthNumber = Number(monthText);
  const month2 = monthText;

  const outputRootDir =
    input.outputDir ??
    getStoredAppSettingsSnapshot({
      userDataPath: input.userDataPath,
      env: input.env
    }).scheduleExportDir;

  const pattern =
    definition.outputs[0]?.outputFileNamePattern ??
    "{year}년/{monthNumber}월/{year}_{monthNumber}_{siteName}.xlsx";

  const outputPath = resolveMonthlyDocumentOutputPath(
    outputRootDir,
    pattern,
    {
      year,
      monthNumber,
      month2,
      siteName: preview.siteName
    }
  );
  const outputFileName = path.basename(outputPath);
  const cellFillUpdates = await createScheduleCellFillUpdates({
    template,
    scheduleMonth: preview.scheduleMonth
  });

  const batch = new DocumentOutputBatch();
  try {
    await writeSchedulePlanWorkbook({
      nocRosterAddress: isPangyoNoc(schedule.siteName) && template.id === NOC_TEMPLATE ? layout.rosterSummaryCell : undefined,
      distributionReference: distributionReference(schedule),
      variant: layout.variant,
      outputPath: batch.stage(outputPath),
      updates: preview.updates,
      simulatedSchedule: schedule.simulation ? schedule : undefined,
      cellFillUpdates,
      template,
      definition,
      layoutRevisionIdentity: {
        activeRevisionId: layoutSnapshot.activeRevisionId,
        usingBuiltInDefault: layoutSnapshot.usingBuiltInDefault,
        layoutKey: `schedule-xlsx/${documentLayoutVariant}`,
        definition
      }
    });

    return batch.save(() => saveStoredSchedulePlanExport({
      scheduleId: preview.scheduleId,
      scheduleMonth: preview.scheduleMonth,
      siteName: preview.siteName,
      patternName: preview.patternName,
      templateVersionId: template.id,
      templateVersionLabel: template.versionLabel,
      outputFileName,
      outputPath,
      outputSha256: batch.stagedHashes([outputPath])[0],
      updateCount: preview.updateCount,
      publishStatus: "draft",
      exportedAt: new Date().toISOString()
    }));
  } finally {
    batch.close();
  }
};
