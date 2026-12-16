import { parseTimeToMinutes } from "./calculation";

const toDateOrdinal = (workDate: string) => {
  const matched = workDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (!matched) {
    return null;
  }

  return Math.floor(
    Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3])) / 86400000
  );
};

export const createEntryRange = (entry: { workDate: string; startTime?: string; endTime?: string }) => {
  if (!entry.startTime || !entry.endTime) {
    return null;
  }

  const dateOrdinal = toDateOrdinal(entry.workDate);

  if (dateOrdinal === null) {
    return null;
  }

  try {
    const startMinutes = parseTimeToMinutes(entry.startTime);
    const endMinutes = parseTimeToMinutes(entry.endTime);
    const dayStartMinutes = dateOrdinal * 24 * 60;
    const normalizedEndMinutes =
      endMinutes <= startMinutes ? endMinutes + 24 * 60 : endMinutes;

    return {
      start: dayStartMinutes + startMinutes,
      end: dayStartMinutes + normalizedEndMinutes
    };
  } catch {
    return null;
  }
};

export interface OvertimeConflict {
  workDate: string;
  siteName: string;
  sourceRow?: number;
  startTime?: string;
  endTime?: string;
  payoutDate?: string;
  amount: number;
  overlapStart?: string;
  overlapEnd?: string;
  overlapMinutes?: number;
}

export function overlapTimeText(item: OvertimeConflict) {
  if (!item.overlapStart || !item.overlapEnd) return "근무시간 정보 부족";
  const day = item.overlapStart.slice(0,10);
  const start = day === item.workDate ? item.overlapStart.slice(11) : item.overlapStart;
  const end = item.overlapEnd.slice(0,10) === day ? item.overlapEnd.slice(11) : item.overlapEnd;
  return `${start}~${end} (${item.overlapMinutes}분)`;
}

export function describeOvertimeConflict(item: OvertimeConflict) {
  const origin = item.siteName + (item.sourceRow ? " " + item.sourceRow + "행" : "");
  const time = item.startTime && item.endTime
    ? ` ${item.startTime}~${item.endTime}${item.endTime <= item.startTime ? " (다음 날)" : ""}` : "";
  const payment = item.payoutDate
    ? `기존 품의 · 지급일 ${item.payoutDate} · ${item.amount.toLocaleString("ko-KR")}원`
    : "함께 선택한 연장근무";
  const overlap = item.overlapStart && item.overlapEnd
    ? `${overlapTimeText(item)}이 겹칩니다.`
    : "원래 근무시간이 누락돼 중복 여부를 확인할 수 없습니다.";
  return `${payment} · ${origin} · ${item.workDate}${time}. ${overlap}`;
}
