import type { WorkComparison, WorkComparisonLine } from "../../shared/domain/performance-file";
import { guideButton } from "./workflow-guide";

function element(tag:string, className:string, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function duration(minutes:number) {
  if (!Number.isFinite(minutes) || minutes < 0) return "확인 필요";
  const hours = Math.floor(minutes / 60);
  return [hours ? hours+"시간" : "", minutes%60 || !hours ? minutes%60+"분" : ""].filter(Boolean).join(" ");
}
const price = (amount:number) => amount.toLocaleString("ko-KR")+"원";
function time(value:number, day:string) {
  const stamp = new Date(value * 60000).toISOString();
  const date = stamp.slice(0,10);
  return (date === day ? "" : date < day ? "전날 " : "다음 날 ") + stamp.slice(11,16);
}
function bar(line:WorkComparisonLine, lines:WorkComparisonLine[], min:number, max:number) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("aria-hidden","true");
  svg.setAttribute("viewBox","0 0 "+(max-min)+" 10");
  svg.setAttribute("preserveAspectRatio","none");
  const segment = (from:number,to:number,kind:string) => {
    const rect = document.createElementNS(svg.namespaceURI,"rect");
    rect.setAttribute("class",kind);
    rect.setAttribute("x",String(from-min));
    rect.setAttribute("width",String(to-from));
    rect.setAttribute("height","10");
    svg.append(rect);
  };
  segment(line.start,line.end,"work-span");
  for (const other of lines) {
    if (line === other) continue;
    const start = Math.max(line.start,other.start);
    const end = Math.min(line.end,other.end);
    if (start < end) segment(start,end,"work-intersection");
  }
  return svg;
}

function showSources(section:HTMLElement, lines:WorkComparisonLine[]) {
  const sources = element("div","work-sources");
  sources.hidden = true;
  const toggle = guideButton("원본 실적 확인",()=>{
    sources.hidden = !sources.hidden;
    toggle.setAttribute("aria-expanded",String(!sources.hidden));
    toggle.textContent = sources.hidden ? "원본 실적 확인" : "원본 실적 접기";
  });
  toggle.setAttribute("aria-expanded","false");
  // The snapshot remains useful when a restored workbook no longer exists.
  const files = new Map<string,WorkComparisonLine[]>();
  for (const line of lines) {
    const key = line.fileId || line.fileName || "";
    const rows = files.get(key) ?? [];
    rows.push(line);
    files.set(key,rows);
  }
  for (const rows of files.values()) {
    const source = rows[0];
    const group = element("div","work-source-file");
    group.append(element("b","",source.fileName || "회신 원본"));
    for (const row of rows) {
      group.append(element("div",row.selected ? "is-current" : "",
        (row.row ? row.row+"행" : "행 번호 미기록")+" · "+row.site+" · "+row.workDate+" · "+row.type+" "+
        time(row.start,row.workDate)+"~"+time(row.end,row.workDate)+" · 휴게 "+duration(row.breakMinutes)+" · 실근무 "+duration(row.minutes)));
    }
    const fileId = source.fileId;
    const status = element("span","work-source-status");
    status.setAttribute("role","status");
    const missing = "회신 엑셀을 찾지 못했습니다. 위 행 번호와 시간을 보관 중인 회신표와 대조하세요.";
    if (fileId) {
      const open = guideButton("원본 엑셀 열기",async()=>{
        status.textContent = "파일 확인 중…";
        open.disabled = true;
        try {
          const result = await window.appBridge!.openPerformanceSourceFile(fileId);
          status.textContent = result.ok ? "원본을 열었습니다." : result.errorCode === "PERFORMANCE_FILE_MISSING" ||
            result.errorCode === "PERFORMANCE_FILE_NOT_FOUND" ? missing : result.message;
        } catch {
          status.textContent = "열지 못했습니다. 파일 위치와 프로그램 연결을 확인하세요.";
        } finally { open.disabled = false; }
      });
      group.append(open);
    } else status.textContent = missing;
    group.append(status);
    sources.append(group);
  }
  const actions = element("div","work-compare-actions");
  actions.append(toggle);
  section.append(actions,sources);
  return actions;
}

export function showComparison(panel:HTMLElement, comparison?: WorkComparison) {
  if (!comparison?.lines.length || panel.querySelector(".work-compare")) return;
  const {lines,day,person} = comparison;
  const min = Math.min(...lines.map(line=>line.start));
  const max = Math.max(...lines.map(line=>line.end));
  const total = lines.reduce((sum,line)=>sum+line.minutes,0);
  const frame = element("section","work-compare");
  const count = lines.filter(row=>row.selected).length;
  frame.append(element("b","work-caption",day+" · "+person+" · 근무 "+lines.length+"건"));
  const allKnown = lines.every(line=>Number.isFinite(line.amount));
  const combined = allKnown ? price(lines.reduce((sum,line)=>sum+line.amount!,0)) : "미산출 내역 포함";
  const summary = element("div","work-summary");
  summary.append(element("span","","시간 범위 "+duration(max-min)),element("span","","실근무 합계 "+duration(total)),
    element("span","","산출 수당 "+combined));
  frame.append(summary);
  const axis = element("div","work-axis");
  axis.append(element("span","",time(min,day)),element("span","",time(max,day)));
  frame.append(axis);
  for (const line of lines) {
    const row = element("div","work-line"+(line.selected ? " is-current" : ""));
    const label = element("b","",line.type+" · "+(line.row ? line.row+"행" : "행 미기록"));
    const info = element("span","work-clock",time(line.start,day)+"~"+time(line.end,day)+" · 실근무 "+duration(line.minutes));
    const fee = element("b","work-fee",Number.isFinite(line.amount) ? price(line.amount!) : "산출액 미확인");
    row.append(label,info,fee,bar(line,lines,min,max));
    frame.append(row);
  }
  frame.append(element("div","work-legend", (count > 1 ? "파란 배경 두 행이 이번 확인 대상입니다. " : "")+
    (frame.querySelector(".work-intersection") ? "빨간 막대는 시간이 겹친 구간입니다. 휴게시간과 실제 근무를 대조하세요." : "막대는 휴게시간이 포함된 시작·종료 구간입니다.")));
  const actions = showSources(frame,lines);
  const owner = panel.closest(".work-review-help, .close-check-help");
  const confirm = owner?.querySelector(".work-confirmation");
  const next = owner?.querySelector(".work-next");
  if (confirm) actions.append(confirm);
  if (next) actions.append(next);
  panel.prepend(frame);
}

// Keep navigation inside the current report. No new query and no implicit confirmation.
export function linkWorkSteps(root:HTMLElement) {
  const steps = Array.from(root.querySelectorAll<HTMLElement>("[data-work-step]"));
  if (steps.length < 2) return;
  for (const [index,step] of steps.entries()) {
    const panel = step.querySelector<HTMLElement>(".close-check-help, .work-review-help")!;
    const next = guideButton("다음 오류 확인",()=>{
      const target = steps[(index+1) % steps.length];
      const card = target.closest("details.close-check-site");
      if (card instanceof HTMLDetailsElement) card.open = true;
      const detail = target.querySelector<HTMLDetailsElement>(".work-review-help");
      if (detail) detail.open = true;
      const trigger = target.querySelector<HTMLElement>("[data-work-toggle], .work-review-help summary")!;
      if (trigger.getAttribute("aria-expanded")==="false") trigger.click();
      trigger.focus({preventScroll:true});
      target.scrollIntoView({block:"start"});
    });
    next.title = "현재 경고는 그대로 두고 다음 항목을 엽니다 ("+(index+1)+"/"+steps.length+")";
    next.classList.add("work-next");
    panel.append(next);
  }
}
