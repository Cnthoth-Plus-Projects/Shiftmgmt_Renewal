import { payday, workMonthsOf } from "../../shared/domain/allowance-payout";
import { overtimeSelectionError } from "./overtime-overlap-service";
import type { AllowanceDocumentExportInput } from "../../shared/bridge/contracts";
import { allowanceRateVersionFixtures } from "../../shared/domain/allowance-rate-fixtures";
import {
  allowanceRateCategoryLabels,
  allowanceRateCategoryOrder,
  buildAllowanceRateTable,
  resolveAllowanceSummaryCategory,
  type AllowanceRateAxis,
  type AllowanceRateCategoryCode,
  type AllowanceSummaryCategory
} from "../../shared/domain/allowance-rate-matrix";
import type { AllowanceCalculationResultRecord } from "../../shared/domain/allowance-service";
import type { AllowanceCalculationStatus } from "../../shared/domain/allowance-workflow";
import { normalizeEmployeeRank } from "../../shared/domain/employee-rank";
import type { AllowanceRateVersion } from "../../shared/domain/model";
import { roundUpWon } from "../../shared/domain/rounding";
import {
  listAllowanceCalculationHistory,
  listApprovedAllowanceCalculationResults
} from "./approved-allowance-calculation-service";
import { listStoredEmployees } from "./employee-storage-service";
import { listStoredAllowanceRateVersions, listStoredHolidayCalendars } from "./operations-storage-service";
import { listStoredSites } from "./site-storage-service";

export interface ResolvedAllowanceExportRow {
  calculation: AllowanceCalculationResultRecord;
  businessCategoryCode: AllowanceRateCategoryCode;
  businessCategoryLabel: string;
  summaryCategory: AllowanceSummaryCategory;
  earlyPayoutDate?: string;
  supplemental?: boolean;
  customerName?: string;
  employeeCode: string;
  employeeName: string;
  employeeRank?: string;
  department: string;
  workDate: string;
  hourlyRate: number;
  primaryMinutes: number;
  primaryMultiplier: number;
  primaryAmount: number;
  overtimeMinutes: number;
  overtimeMultiplier: number;
  overtimeAmount: number;
  nightMinutes: number;
  nightMultiplier: number;
  nightAmount: number;
  substituteAmount: number;
  summaryOvertimeAmount: number;
  holidayAmount: number;
  totalAllowanceAmount: number;
}

export interface AllowanceSiteSummary {
  customerName?: string;
  department: string;
  substituteAmount: number;
  overtimeAmount: number;
  holidayAmount: number;
  totalAmount: number;
}

interface AllowanceProposalExportSections {
  regularRows: ResolvedAllowanceExportRow[];
  earlyPayoutRows: ResolvedAllowanceExportRow[];
  regularTotalAllowanceAmount: number;
  earlyPayoutTotalAllowanceAmount: number;
}

interface ResolvedAllowanceDocumentContext {
  retirementsToCheck: string[];
  workMonth: string;
  results: AllowanceCalculationResultRecord[];
  exportRows: ResolvedAllowanceExportRow[];
  proposalSections: AllowanceProposalExportSections;
  totalAllowanceAmount: number;
  employeeCount: number;
  rankMissingEmployeeNames: string[];
  rateGuideEntries: AllowanceRateGuideEntry[];
  holidayNamesByDate: Map<string, string>;
}

interface ResolveAllowanceDocumentOptions {
  allowedStatuses?: AllowanceCalculationStatus[];
  statusErrorMessage?: string;
}

export interface AllowanceRateGuideLine {
  kind: "detail" | "applied" | "formula";
  text: string;
}

export interface AllowanceRateGuideEntry {
  categoryCode: AllowanceRateCategoryCode;
  label: string;
  lines: AllowanceRateGuideLine[];
  sequence: number;
}

interface AllowanceRateGuideVersionSource {
  effectiveFrom?: string;
  effectiveTo?: string;
  hideVersionLabelLine?: boolean;
  rateTableByCategory: Partial<
    Record<AllowanceRateCategoryCode, Record<AllowanceRateAxis, number>>
  >;
  sortKey: string;
  versionId: string;
  versionLabel: string;
}

interface SiteCustomerNameLookup {
  exact: Map<string, string | undefined>;
  loose: Map<string, string | undefined>;
}

export const summaryCategoryOrder: Record<AllowanceSummaryCategory, number> = {
  substitute: 0,
  overtime: 1,
  legalHoliday: 2
};

const summaryCategoryLabel: Record<AllowanceSummaryCategory, string> = {
  substitute: "대체근무",
  overtime: "연장근무",
  legalHoliday: "법정휴일근무"
};

const allowanceRateGuideDescriptions: Record<AllowanceRateCategoryCode, string> = {
  "legal-holiday": "법정공휴일, 공휴일, 휴일근로로 분류된 근무에 적용됩니다.",
  "weekday-substitute": "평일에 발생한 대체근무에 적용됩니다.",
  "holiday-substitute": "휴일에 발생한 대체근무에 적용됩니다.",
  "weekday-overtime": "평일 연장근무에 적용됩니다.",
  "holiday-overtime": "휴일 연장근무 분류용 기준이며 현재는 별도 지급 없이 x0 기준을 사용합니다."
};

const normalizeSiteCustomerLookupText = (value: unknown) => String(value ?? "").trim();

const normalizeSiteCustomerLookupKey = (value: unknown) =>
  normalizeSiteCustomerLookupText(value)
    .replace(/[\s_\-()/\\[\]{}.:]+/g, "")
    .toUpperCase();

const buildSiteCustomerNameLookup = (): SiteCustomerNameLookup => {
  const exact = new Map<string, string | undefined>();
  const looseCandidates = new Map<string, Set<string>>();

  listStoredSites({ includeDeleted: true }).forEach((site) => {
    const exactKey = normalizeSiteCustomerLookupText(site.name);

    if (!exactKey) {
      return;
    }

    const customerName = site.customerName?.trim() || undefined;
    exact.set(exactKey, customerName);

    const looseKey = normalizeSiteCustomerLookupKey(site.name);

    if (!looseKey) {
      return;
    }

    const bucket = looseCandidates.get(looseKey) ?? new Set<string>();
    bucket.add(customerName ?? "");
    looseCandidates.set(looseKey, bucket);
  });

  const loose = new Map<string, string | undefined>();

  looseCandidates.forEach((bucket, lookupKey) => {
    if (bucket.size !== 1) {
      return;
    }

    const [value] = Array.from(bucket);
    loose.set(lookupKey, value || undefined);
  });

  return {
    exact,
    loose
  };
};

const resolveSiteCustomerName = (lookup: SiteCustomerNameLookup, siteName: string) => {
  const exactKey = normalizeSiteCustomerLookupText(siteName);

  if (exactKey && lookup.exact.has(exactKey)) {
    return lookup.exact.get(exactKey);
  }

  const looseKey = normalizeSiteCustomerLookupKey(siteName);
  return looseKey ? lookup.loose.get(looseKey) : undefined;
};

const formatMultiplierText = (value: number) => {
  if (!Number.isFinite(value)) {
    return "x0";
  }

  const normalizedValue = Number.isInteger(value) ? value.toLocaleString("ko-KR") : value.toFixed(1);
  return `x${normalizedValue}`;
};

const formatAllowanceRateVersionLabel = (version: {
  versionLabel: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}) => {
  const formatDateLabel = (value?: string) => {
    if (!value) {
      return "미정";
    }

    const [year, month, day] = value.split("-");

    return `${year}.${Number(month)}.${Number(day)}`;
  };

  if (!version.effectiveFrom && !version.effectiveTo) {
    return version.versionLabel;
  }

  return `${version.versionLabel} (${formatDateLabel(version.effectiveFrom)} ~ ${formatDateLabel(
    version.effectiveTo
  )})`;
};

const formatAllowanceAppliedValues = (input: {
  baseMultiplier: number;
  nightMultiplier: number;
  overtimeMultiplier: number;
}) => [
  `기본 ${formatMultiplierText(input.baseMultiplier)}`,
  `연장 ${formatMultiplierText(input.overtimeMultiplier)}`,
  `야간 ${formatMultiplierText(input.nightMultiplier)}`
].join(" / ");

const formatAllowanceFormulaLines = (input: {
  baseMultiplier: number;
  nightMultiplier: number;
  overtimeMultiplier: number;
  prefix?: string;
}) => [
  `${input.prefix ?? ""}계산식 1: 기본수당 = 시급 x 기본시간 ${formatMultiplierText(input.baseMultiplier)}`,
  `${input.prefix ?? ""}계산식 2: 연장수당 = 시급 x 연장시간 ${formatMultiplierText(
    input.overtimeMultiplier
  )}`,
  `${input.prefix ?? ""}계산식 3: 야간수당 = 시급 x 야간시간 ${formatMultiplierText(input.nightMultiplier)}`
];

const shouldHideAllowanceRateVersionLine = (versionLabel: string) =>
  versionLabel.startsWith("Access 실적 이관 ");

const resolveHolidayNamesByWorkMonth = (workMonth: string) => {
  const year = Number(workMonth.slice(0, 4));

  return listStoredHolidayCalendars(year).reduce((map, calendar) => {
    calendar.items.forEach((item) => {
      const holidayName = item.name.trim() || "공휴일";
      const holidayLabel =
        item.isSubstitute && !holidayName.startsWith("대체공휴일")
          ? `대체공휴일(${holidayName})`
          : holidayName;

      map.set(item.holidayDate, holidayLabel);
    });

    return map;
  }, new Map<string, string>());
};

const getLineByCode = (
  result: AllowanceCalculationResultRecord,
  allowanceCode: string
) => result.snapshot.lines.find((line) => line.allowanceCode === allowanceCode) ?? null;

const resolveBusinessCategoryCode = (
  result: AllowanceCalculationResultRecord
): AllowanceRateCategoryCode => {
  if (typeof result.snapshot.businessCategoryCode === "string") {
    return result.snapshot.businessCategoryCode as AllowanceRateCategoryCode;
  }

  if (result.snapshot.breakdown.substituteMinutes > 0) {
    return "weekday-substitute";
  }

  if (result.snapshot.breakdown.holidayMinutes > 0) {
    return "legal-holiday";
  }

  return "weekday-overtime";
};

const createKnownAllowanceRateVersionIndex = (versions: AllowanceRateVersion[]) => {
  const versionIndex = new Map<string, AllowanceRateVersion>();

  allowanceRateVersionFixtures.forEach((version) => {
    versionIndex.set(version.id, version);
  });
  versions.forEach((version) => {
    versionIndex.set(version.id, version);
  });

  return versionIndex;
};

const resolveAllowanceRateGuideVersionSources = (
  results: AllowanceCalculationResultRecord[],
  historyResults: AllowanceCalculationResultRecord[],
  versions: AllowanceRateVersion[]
): AllowanceRateGuideVersionSource[] => {
  const versionIndex = createKnownAllowanceRateVersionIndex(versions);
  const uniqueRateVersionIds = [...new Set(results.map((result) => result.rateVersionId))];

  return uniqueRateVersionIds
    .map((versionId) => {
      const matchedVersion = versionIndex.get(versionId);
      const referencedResults = historyResults.filter((result) => result.rateVersionId === versionId);
      const representativeResult =
        referencedResults[0] ?? results.find((result) => result.rateVersionId === versionId) ?? null;
      const rateTableByCategory: Partial<
        Record<AllowanceRateCategoryCode, Record<AllowanceRateAxis, number>>
      > = matchedVersion ? { ...buildAllowanceRateTable(matchedVersion) } : {};

      referencedResults.forEach((result) => {
        const categoryCode = resolveBusinessCategoryCode(result);
        const existingRate = rateTableByCategory[categoryCode] ?? {
          base: 0,
          overtime: 0,
          night: 0
        };

        rateTableByCategory[categoryCode] = {
          base: getLineByCode(result, "base")?.multiplier ?? existingRate.base,
          overtime: getLineByCode(result, "overtime")?.multiplier ?? existingRate.overtime,
          night: getLineByCode(result, "night")?.multiplier ?? existingRate.night
        };
      });

      return {
        effectiveFrom: matchedVersion?.effectiveFrom,
        effectiveTo: matchedVersion?.effectiveTo,
        hideVersionLabelLine: shouldHideAllowanceRateVersionLine(
          matchedVersion?.versionLabel ?? representativeResult?.rateVersionLabel ?? versionId
        ),
        rateTableByCategory,
        sortKey:
          matchedVersion?.effectiveFrom ??
          representativeResult?.workDate ??
          representativeResult?.snapshot.createdAt ??
          "",
        versionId,
        versionLabel: matchedVersion?.versionLabel ?? representativeResult?.rateVersionLabel ?? versionId
      } satisfies AllowanceRateGuideVersionSource;
    })
    .sort(
      (left, right) =>
        left.sortKey.localeCompare(right.sortKey) || left.versionLabel.localeCompare(right.versionLabel)
    );
};

const buildAllowanceRateGuideEntries = (
  results: AllowanceCalculationResultRecord[],
  options?: {
    historyResults?: AllowanceCalculationResultRecord[];
    knownVersions?: AllowanceRateVersion[];
  }
): AllowanceRateGuideEntry[] => {
  const storedVersions = options?.knownVersions ?? listStoredAllowanceRateVersions();
  const historyResults = options?.historyResults ?? listAllowanceCalculationHistory();
  const versionSources = resolveAllowanceRateGuideVersionSources(
    results,
    historyResults,
    storedVersions
  );

  return allowanceRateCategoryOrder.map((categoryCode, index) => {
    const lines: AllowanceRateGuideLine[] = [
      {
        kind: "detail",
        text:
          versionSources.length > 1
            ? `${allowanceRateGuideDescriptions[categoryCode]} 적용된 요율 버전별 계산식을 함께 표기합니다.`
            : allowanceRateGuideDescriptions[categoryCode]
      }
    ];

    versionSources.forEach((source, versionIndex) => {
      const rate = source.rateTableByCategory[categoryCode];
      const versionLabel = formatAllowanceRateVersionLabel(source);
      const lineSuffix = versionSources.length > 1 ? ` ${versionIndex + 1}` : "";
      const formulaPrefix = versionSources.length > 1 ? `[${source.versionLabel}] ` : "";

      if (!source.hideVersionLabelLine) {
        lines.push({
          kind: "applied",
          text: `적용 요율${lineSuffix}: ${versionLabel}`
        });
      }

      if (rate) {
        lines.push({
          kind: "applied",
          text: `적용 배수${lineSuffix}: ${formatAllowanceAppliedValues({
            baseMultiplier: rate.base,
            nightMultiplier: rate.night,
            overtimeMultiplier: rate.overtime
          })}`
        });
        formatAllowanceFormulaLines({
          baseMultiplier: rate.base,
          nightMultiplier: rate.night,
          overtimeMultiplier: rate.overtime,
          prefix: formulaPrefix
        }).forEach((formulaLine) => {
          lines.push({
            kind: "formula",
            text: formulaLine
          });
        });
        return;
      }

      lines.push({
        kind: "applied",
        text: `적용 배수${lineSuffix}: 해당 분류의 계산 이력을 찾지 못했습니다.`
      });
      [
        `${formulaPrefix}계산식 1: 기본수당 = 시급 x 기본시간 x 적용배수 확인 필요`,
        `${formulaPrefix}계산식 2: 연장수당 = 시급 x 연장시간 x 적용배수 확인 필요`,
        `${formulaPrefix}계산식 3: 야간수당 = 시급 x 야간시간 x 적용배수 확인 필요`
      ].forEach((formulaLine) => {
        lines.push({
          kind: "formula",
          text: formulaLine
        });
      });
    });

    return {
      categoryCode,
      label: allowanceRateCategoryLabels[categoryCode],
      lines,
      sequence: index + 1
    };
  });
};

export const buildAllowanceRateGuideEntriesForTest = (input: {
  results: AllowanceCalculationResultRecord[];
  historyResults?: AllowanceCalculationResultRecord[];
  knownVersions?: AllowanceRateVersion[];
}) => buildAllowanceRateGuideEntries(input.results, input);

const toDocumentMoneyAmount = (amount: number) => (amount > 0 ? roundUpWon(amount) : 0);

export const buildSiteSummaries = (rows: ResolvedAllowanceExportRow[]): AllowanceSiteSummary[] =>
  [...rows.reduce((accumulator, row) => {
    const current = accumulator.get(row.department) ?? {
      customerName: row.customerName,
      department: row.department,
      substituteAmount: 0,
      overtimeAmount: 0,
      holidayAmount: 0,
      totalAmount: 0
    };

    current.customerName = current.customerName || row.customerName;
    current.substituteAmount += row.substituteAmount;
    current.overtimeAmount += row.summaryOvertimeAmount;
    current.holidayAmount += row.holidayAmount;
    current.totalAmount += row.totalAllowanceAmount;
    accumulator.set(row.department, current);

    return accumulator;
  }, new Map<string, AllowanceSiteSummary>()).values()].sort(
    (left, right) =>
      (left.customerName || "").localeCompare(right.customerName || "", "ko") ||
      left.department.localeCompare(right.department, "ko")
  );

export const splitProposalExportSections = (
  rows: ResolvedAllowanceExportRow[]
): AllowanceProposalExportSections => {
  const regularRows = rows.filter((row) => !row.earlyPayoutDate);
  const earlyPayoutRows = rows.filter((row) => Boolean(row.earlyPayoutDate));

  return {
    regularRows,
    earlyPayoutRows,
    regularTotalAllowanceAmount: regularRows.reduce(
      (sum, row) => sum + row.totalAllowanceAmount,
      0
    ),
    earlyPayoutTotalAllowanceAmount: earlyPayoutRows.reduce(
      (sum, row) => sum + row.totalAllowanceAmount,
      0
    )
  };
};

// 실적에 실린 이름은 BP 인원이면 "BP(홍길동)" 꼴로 감싸져 온다. 직급 조회 전에 벗겨낸다.
const normalizeRankLookupName = (value: string | null | undefined) =>
  (value ?? "")
    .trim()
    .replace(/^BP\((.*)\)$/i, "$1")
    .trim();

// 대체근무 행은 사번이 비거나 "0"으로 들어오는 경우가 있어 사번만으로는 직급을 찾지 못한다.
// 이름으로도 찾되, 동명이인이면 누구의 직급인지 확정할 수 없으므로 아예 쓰지 않는다.
const buildUnambiguousRankByName = (
  employees: readonly { name: string; rank?: string }[]
) => {
  const rankByName = new Map<string, string | undefined>();
  const ambiguousNames = new Set<string>();

  employees.forEach((employee) => {
    const key = normalizeRankLookupName(employee.name);

    if (!key) {
      return;
    }

    if (rankByName.has(key)) {
      ambiguousNames.add(key);
      return;
    }

    rankByName.set(key, employee.rank);
  });

  ambiguousNames.forEach((name) => rankByName.delete(name));

  return new Map(
    Array.from(rankByName.entries()).filter((entry): entry is [string, string] =>
      Boolean(entry[1])
    )
  );
};

const resolveExportRows = (
  results: AllowanceCalculationResultRecord[]
): ResolvedAllowanceExportRow[] => {
  const customerNameBySiteName = buildSiteCustomerNameLookup();
  // 직급은 표시 전용이고, 문서는 과거 근무분을 다룬다. 그 사이 인력 정보가 삭제됐더라도
  // 그때 그 사람의 직급은 그대로 찍혀야 하므로 삭제분까지 포함해 조회한다.
  const storedEmployees = listStoredEmployees({ includeDeleted: true });
  // 사번은 양쪽 모두 공백을 털어 맞춘다(한쪽만 털면 뒤에 공백이 붙은 사번이 영영 안 맞는다).
  const employeeRankByCode = new Map(
    storedEmployees
      .filter((employee) => employee.rank)
      .map((employee) => [employee.employeeCode.trim(), employee.rank])
  );
  const employeeRankByName = buildUnambiguousRankByName(storedEmployees);

  return results
    .map((result) => {
      const baseLine = getLineByCode(result, "base");
      const overtimeLine = getLineByCode(result, "overtime");
      const nightLine = getLineByCode(result, "night");
      const businessCategoryCode = resolveBusinessCategoryCode(result);
      const summaryCategory = resolveAllowanceSummaryCategory(businessCategoryCode);
      const primaryLine = baseLine ?? null;
      const department = result.siteName?.trim() || "미분류";
      const employeeName = result.employeeName?.trim() || "미상";
      const employeeRank =
        normalizeEmployeeRank(result.employeeRank) ??
        employeeRankByCode.get(result.employeeCode.trim()) ??
        employeeRankByName.get(normalizeRankLookupName(result.employeeName));
      const workDate = result.workDate?.trim() || "미지정";
      const totalAllowanceAmount = toDocumentMoneyAmount(result.snapshot.totalAllowanceAmount);

      return {
        calculation: result,
        businessCategoryCode,
        businessCategoryLabel: summaryCategoryLabel[summaryCategory],
        summaryCategory,
        earlyPayoutDate: result.earlyPayoutDate,
        supplemental: result.supplemental,
        customerName: resolveSiteCustomerName(customerNameBySiteName, department),
        employeeCode: result.employeeCode,
        employeeName,
        employeeRank,
        department,
        workDate,
        hourlyRate: result.hourlyRate,
        primaryMinutes: primaryLine?.workMinutes ?? 0,
        primaryMultiplier: primaryLine?.multiplier ?? 0,
        primaryAmount: toDocumentMoneyAmount(primaryLine?.amount ?? 0),
        overtimeMinutes: overtimeLine?.workMinutes ?? 0,
        overtimeMultiplier: overtimeLine?.multiplier ?? 0,
        overtimeAmount: toDocumentMoneyAmount(overtimeLine?.amount ?? 0),
        nightMinutes: nightLine?.workMinutes ?? 0,
        nightMultiplier: nightLine?.multiplier ?? 0,
        nightAmount: toDocumentMoneyAmount(nightLine?.amount ?? 0),
        substituteAmount:
          summaryCategory === "substitute" ? totalAllowanceAmount : 0,
        summaryOvertimeAmount:
          summaryCategory === "overtime" ? totalAllowanceAmount : 0,
        holidayAmount:
          summaryCategory === "legalHoliday" ? totalAllowanceAmount : 0,
        totalAllowanceAmount
      };
    })
    .sort(
      (left, right) =>
        left.department.localeCompare(right.department, "ko") ||
        summaryCategoryOrder[left.summaryCategory] - summaryCategoryOrder[right.summaryCategory] ||
        left.workDate.localeCompare(right.workDate) ||
        left.employeeName.localeCompare(right.employeeName, "ko")
    );
};

const resolveExportResults = (
  input: Pick<AllowanceDocumentExportInput, "calculationIds">,
  options?: ResolveAllowanceDocumentOptions
) => {
  if (input.calculationIds.length === 0) {
    throw new Error("문서로 출력할 수당 계산 결과가 없습니다.");
  }

  const calculationIdSet = new Set(input.calculationIds);
  if (calculationIdSet.size !== input.calculationIds.length) {
    throw new Error("중복 선택된 수당이 있습니다. 한 건씩만 선택하세요.");
  }
  const latestResults = listApprovedAllowanceCalculationResults();
  let results = latestResults.filter(item => calculationIdSet.has(item.id));
  if (results.length !== calculationIdSet.size) {
    // Historical data is available for reprinting only, never for a new approval.
    if (!options?.allowedStatuses?.includes("proposal-approved")) {
      throw new Error("최신 수당 산출 내역에서 품의할 건을 찾지 못했습니다. 다시 조회하세요.");
    }
    results = listAllowanceCalculationHistory().filter(item => calculationIdSet.has(item.id));
    if (results.length !== calculationIdSet.size) {
      throw new Error("일부 수당 계산 결과를 찾을 수 없습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.");
    }
  }
  const workMonths = workMonthsOf(results);
  if (workMonths.length > 1 && !results.every(row => payday(row) === payday(results[0]))) {
    throw new Error("근무월이 다르면 지급일이 같은 수당만 함께 품의할 수 있습니다. 지급일 조정에서 날짜를 확인하세요.");
  }
  const allowedStatuses = options?.allowedStatuses ?? ["approved", "proposal-approved"];
  const allowedStatusSet = new Set<AllowanceCalculationStatus>(allowedStatuses);
  const invalidStatusRows = results.filter((item) => !allowedStatusSet.has(item.status));

  if (invalidStatusRows.length > 0) {
    throw new Error(
      options?.statusErrorMessage ?? "승인된 수당만 문서로 출력할 수 있습니다. 먼저 수당 승인을 진행해 주세요."
    );
  }

  const salaryMonths = new Set(results.map(row => payday(row).slice(0, 7)));
  const retirementsToCheck = [...new Set(latestResults.filter(row => row.status === "approved" && row.retirementDue &&
    !row.supplemental && !row.earlyPayoutDate && !calculationIdSet.has(row.id) && salaryMonths.has(row.workDate.slice(0, 7)))
    .map(row => `${row.employeeName} (${row.employeeCode} · ${row.workDate.slice(0, 7)} 근무분)`))].sort();
  return {
    workMonth: workMonths[0] as string,
    retirementsToCheck,
    results
  };
};

export const buildResolvedAllowanceDocumentContext = (
  input: Pick<AllowanceDocumentExportInput, "calculationIds">,
  options?: ResolveAllowanceDocumentOptions
): ResolvedAllowanceDocumentContext => {
  const { workMonth, results, retirementsToCheck } = resolveExportResults(input, options);
  const conflict = overtimeSelectionError(results);
  if (conflict) throw new Error(conflict);
  const exportRows = resolveExportRows(results);
  const proposalSections = splitProposalExportSections(exportRows);

  return {
    workMonth,
    retirementsToCheck,
    results,
    exportRows,
    proposalSections,
    totalAllowanceAmount: exportRows.reduce((sum, row) => sum + row.totalAllowanceAmount, 0),
    employeeCount: new Set(exportRows.map((row) => `${row.employeeCode}:${row.employeeName}`)).size,
    // 직급이 "-"로 찍히는 인원을 모아 출력 완료 안내에 알려준다. 인력 정보에 직급이 없거나
    // 그 행의 사번/이름으로 인력을 찾지 못한 경우다.
    rankMissingEmployeeNames: Array.from(
      new Set(exportRows.filter((row) => !row.employeeRank).map((row) => row.employeeName))
    ).sort((left, right) => left.localeCompare(right, "ko-KR")),
    rateGuideEntries: buildAllowanceRateGuideEntries(results),
    holidayNamesByDate: new Map(workMonthsOf(results).flatMap(month => [...resolveHolidayNamesByWorkMonth(month)]))
  };
};
