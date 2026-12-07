import type { PerformanceStartupRecoveryStatusSnapshot } from "../../shared/domain/performance-file";
import { el, sharedDialog } from "./operations-ui";

export function showHomeRecoveryDetails(
  status: PerformanceStartupRecoveryStatusSnapshot,
  openScheduleFolderSettings?: () => void
): void {
  const content = el("div", "home-recovery-details");
  if (status.skippedScheduleCount > 0) {
    const action = openScheduleFolderSettings
      ? "근무표 파일을 찾지 못한 경우 아래 버튼으로 저장 폴더를 열고, 배포 엑셀이 있는 폴더를 지정하세요. 저장한 뒤 홈에서 ‘다시 복구’를 누르세요."
      : "근무표 파일을 찾지 못한 경우 관리자에게 배포 엑셀이 있는 폴더를 확인해 달라고 요청하세요.";
    content.append(el("p", "home-recovery-instructions", action));
  }

  const list = el("ul", "home-recovery-issues");
  for (const issue of status.issues ?? []) list.append(el("li", "", issue));
  if (status.approvedSyncIssueCount > 0) {
    list.append(el("li", "", `승인완료 실적 파일 ${status.approvedSyncIssueCount.toLocaleString("ko-KR")}건도 확인이 필요합니다. 실적 관리에서 접수 현황을 열어 주세요.`));
  }
  content.append(list);

  sharedDialog.open({
    id: "home-recovery-details-dialog",
    title: "자동 복구 내역",
    width: "720px",
    content,
    buttons: [
      ...(openScheduleFolderSettings && status.skippedScheduleCount > 0
        ? [{ id: "btn-home-recovery-schedule-folder", label: "근무표 저장 폴더 설정", variant: "primary" as const, onClick: () => {
          sharedDialog.close();
          openScheduleFolderSettings();
        } }]
        : []),
      { id: "btn-home-recovery-close", label: "닫기", variant: "secondary", onClick: () => sharedDialog.close() }
    ]
  });
}
