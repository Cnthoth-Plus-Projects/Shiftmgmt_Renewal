import { NOC_GROUPS, parseNocRoster, type NocCycle, type NocRoster } from "../../shared/domain/noc-roster";
import type { EmployeeRecord } from "../../shared/domain/model";
import type { PatternDraft } from "./sites-pattern-model";
import { WorkforceDialog } from "./workforce-dialog";

const lanes = [
  ["weekday", "평일 주간", "기본조 · 월~금", "09:00", "18:00", "ABC, BCD, CDE"],
  ["weekend", "주말 주간", "주말조 · 토·일", "09:00", "18:00", "A, B, C, D, E, F, G, H"],
  ["night", "매일 야간", "기본조 · 매일", "18:00", "09:00", "D, E, F, A, B, C"],
  ["publicDay", "평일 공휴일 주간", "기본조 · 공휴일만", "09:00", "18:00", "A, B, C"]
] as const;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", cls = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  return node;
}

export function nocSummary(roster: NocRoster) {
  const summary = el("div", "", "sites-noc-summary");
  summary.append(el("strong", "기본조 " + roster.members.filter(m=>m.base).length + "명 · 주말조 " +
    roster.members.filter(m=>m.weekend).length + "명 · 실인원 " + roster.members.length + "명"));
  for (const [key,title,scope] of lanes) {
    const cycle = roster[key];
    if (!cycle) continue;
    const box = el("div");
    box.append(el("b", title + " · " + scope),
      el("p", cycle.startDate + "부터 " + cycle.order.join(" → ")),
      el("span", cycle.startTime + " ~ " + cycle.endTime + " · 휴게 " + cycle.breakMinutes + "분"));
    summary.append(box);
  }
  summary.append(el("p", roster.publicDay ? "평일 공휴일에는 공휴일 주간 순번만 진행합니다. 야간은 매일 이어집니다."
    : "월~금에 공휴일이 오면 평일 주간 순번을 그대로 사용합니다."));
  return summary;
}

export class NocRosterEditor {
  private dialog = new WorkforceDialog();
  destroy() { this.dialog.close(); }

  open(draft: PatternDraft, people: EmployeeRecord[], changed:()=>void, previewMonth?:string) {
    const saved = draft.holidayPolicy?.nocRoster;
    const content = el("div", "", "sites-noc-editor");
    const message = el("div","","sites-editor-alert");
    message.hidden = true;
    message.setAttribute("role","alert");
    message.tabIndex = -1;
    content.append(message, el("h3", "1. 직원별로 기본조와 주말조를 선택하세요"),
      el("p", "평일 주간과 매일 야간은 기본조를 씁니다. 토·일 주간만 주말조를 씁니다. 한쪽에만 근무하면 다른 쪽은 ‘참여 안 함’으로 두세요."));
    if (!saved && people.length) content.append(el("p", "현재 배정된 " + people.length +
      "명을 불러왔습니다. 기본조는 기존 배정과 맞는지 확인하고, 주말조는 실제 편성표에 맞게 선택하세요. 한 사람이 양쪽에서 서로 다른 조에 속할 수 있습니다."));
    const scroll = el("div","","sites-noc-people");
    const table = el("table");
    const head = table.createTHead().insertRow();
    for (const title of ["이름 · 사번","기본조","주말조"]) head.append(el("th",title));
    const body = table.createTBody();
    const members = people.map(person=>{
      const prev = saved?.members.find(m=>m.employeeId===person.id);
      const row = body.insertRow();
      const name = person.name + " · " + person.employeeCode;
      row.insertCell().textContent = name;
      const group = (label:string, value:string) => {
        const select = el("select","","sites-form-select");
        select.setAttribute("aria-label", name + " " + label);
        select.add(new Option("참여 안 함",""));
        for(const letter of NOC_GROUPS) select.add(new Option(letter + "조",letter));
        select.value = value;
        row.insertCell().append(select);
        return select;
      };
      const base = group("기본조",prev?.base ?? /^([A-H])(?:조)?$/.exec(person.currentShiftGroup?.trim() ?? "")?.[1] ?? "");
      const weekend = group("주말조",prev?.weekend ?? "");
      return () => ({employeeId:person.id,base:base.value,weekend:weekend.value});
    });
    if (!people.length) scroll.append(el("p","먼저 인력 관리에서 판교NOC에 직원을 배정한 뒤 다시 열어 주세요."));
    else scroll.append(table);
    content.append(scroll,el("h3","2. 순서와 시간을 확인하세요"),
      el("p","쉼표로 날짜를 나누세요. 예를 들어 ABC, DEF는 첫날 A·B·C조가 함께 근무하고 다음 날 D·E·F조가 근무합니다. 쉬는 날은 - 로 적으세요."),
      el("p","기준일부터 처음 해당하는 날이 첫 순번입니다. 평일은 금요일 다음에 월요일, 주말은 일요일 다음에 토요일로 이어집니다. 야간은 공휴일에도 매일 한 칸씩 넘어갑니다."));
    const special = el("input");
    special.type = "checkbox";
    special.checked = !!saved?.publicDay;
    special.id = "noc-public-day";
    const read = new Map<string,()=>NocCycle>();
    for (const [key,title,scope,start,end,example] of lanes) {
      const cycle = saved?.[key];
      const line = el("div","","sites-noc-cycle");
      if (key==="publicDay") {
        const toggle = el("label","","sites-noc-toggle");
        toggle.append(special,document.createTextNode("월~금 공휴일 주간은 기본조로 별도 순서와 시간 적용"));
        content.append(toggle);
        line.hidden = !special.checked;
        special.onchange = () => { line.hidden = !special.checked; };
      }
      const heading = el("div");
      heading.append(el("b",title),el("small",scope));
      line.append(heading);
      const field = (caption:string,type:string,value:string,fieldName:string) => {
        const label = el("label",caption);
        const input = el("input","","sites-form-input");
        input.id = "noc-" + key + "-" + fieldName;
        input.type = type;
        input.value = value;
        input.setAttribute("aria-label",title+" "+caption);
        label.append(input);
        line.append(label);
        return input;
      };
      const anchor = field("기준일","date",cycle?.startDate ?? (previewMonth ? previewMonth+"-01" : draft.effectiveFrom ?? ""),"anchor");
      const order = field("조 순서","text",cycle?.order.join(", ") ?? "","order");
      order.placeholder = "예) " + example;
      const from = field("시작","time",cycle?.startTime ?? start,"from");
      const to = field("종료","time",cycle?.endTime ?? end,"to");
      const rest = field("휴게(분)","number",String(cycle?.breakMinutes ?? 60),"break");
      rest.min="0";
      read.set(key,()=>({startDate:anchor.value,order:order.value.toUpperCase().trim().split(/\s*[,，]\s*|\s+/),
        startTime:from.value,endTime:to.value,breakMinutes:rest.valueAsNumber}));
      content.append(line);
    }
    content.append(el("p","주간은 하루 12명, 야간은 4명까지 출력됩니다. 초안 적용 후 아래 달력에서 겹치는 근무를 확인하고 필요한 날만 ‘날짜·개인 예외’로 조정하세요."));
    const disable = el("input");
    if (saved) {
      const toggle = el("label","","sites-noc-toggle");
      disable.type = "checkbox";
      toggle.append(disable,document.createTextNode("이 초안의 전용 편성 초기화"));
      const warning = el("p","초기화하고 저장하면 다시 편성하기 전까지 판교NOC의 새 근무표를 만들 수 없습니다. 이미 저장한 근무표는 유지됩니다.","sites-editor-alert");
      warning.hidden = true;
      warning.setAttribute("role","alert");
      disable.onchange = () => {
        warning.hidden = !disable.checked;
        if (disable.checked) warning.scrollIntoView({ block: "nearest" });
      };
      content.append(toggle,warning);
    }
    this.dialog.open({id:"sites-noc-dialog",title:"판교NOC 조 편성",width:"1040px",content,buttons:[
      {id:"noc-cancel",label:"취소",onClick:()=>this.destroy()},
      {id:"noc-apply",label:"초안에 적용",variant:"primary",disabled:!people.length && !saved,onClick:()=>{
        try {
          const roster = disable.checked ? undefined : parseNocRoster({
            members:members.map(get=>get()),weekday:read.get("weekday")!(),weekend:read.get("weekend")!(),
            night:read.get("night")!(),publicDay:special.checked ? read.get("publicDay")!() : undefined
          });
          draft.holidayPolicy ??= {version:1,rules:{}};
          if (roster) draft.holidayPolicy.nocRoster=roster;
          else delete draft.holidayPolicy.nocRoster;
        } catch(error) {
          message.textContent = error instanceof Error ? error.message : "입력 내용을 확인하세요.";
          message.hidden = false;
          message.focus();
          return;
        }
        this.destroy();
        changed();
      }}
    ]});
  }
}
