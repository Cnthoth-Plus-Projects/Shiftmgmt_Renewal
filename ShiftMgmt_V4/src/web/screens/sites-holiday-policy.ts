import { legacyPublicEvening } from "../../shared/domain/monthly-schedule-draft";
import { holidayDutyEnabled, HOLIDAY_CATEGORIES, parseHolidayPatternPolicy, validateHolidayPolicy } from "../../shared/domain/holiday-pattern";
import type { HolidayCategory, HolidayPatternPolicy, HolidayRule } from "../../shared/domain/holiday-pattern";
import type { PatternDraft } from "./sites-pattern-model";
import { getDutyCodes } from "./sites-pattern-model";
import { projectTeamPatterns, guiBaseDate } from "./sites-team-pattern";
import { WorkforceDialog } from "./workforce-dialog";

const labels: Record<HolidayCategory, string> = { public: "법정 공휴일", saturday: "토요일", sunday: "일요일" };
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
export function legacyEveningOff(draft:PatternDraft,category:HolidayCategory):boolean {
  if(category!=="public")return false;
  const cycles=draft.cycles.filter(c=>c.steps.some(s=>s.dutyCode==="E"));
  return !!cycles.length&&cycles.every(c=>c.holidayTimeMode==="split"&&c.weekdayPublicHolidayAsHoliday!==false
    &&c.steps.filter(s=>s.dutyCode==="E").every(legacyPublicEvening));
}
/** Owns a detached copy: Cancel/Escape never changes the wizard draft. */
export class SitesHolidayPolicyEditor {
  private dialog = new WorkforceDialog();
  private category: HolidayCategory = "public";
  private policy: HolidayPatternPolicy;
  private mount = el("div", "sites-holiday-editor");
  private paint = "D";
  private timeTeam = "";
  constructor(private draft: PatternDraft, private onApply: () => void) {
    this.policy = structuredClone(draft.holidayPolicy ?? { version: 1, rules: {} });
  }
  public destroy(): void { this.dialog.close(); }
  public open(category:HolidayCategory="public"): void {
    this.category=category;this.render();
    this.dialog.open({ id: "sites-holiday-policy-modal", title: "휴일·공휴일 근무 설정", width: "1120px", content: this.mount, initialFocusSelector: "input", buttons: [
      { id: "btn-holiday-cancel", label: "취소", onClick: () => this.dialog.close() },
      { id: "btn-holiday-apply", label: "초안에 적용", variant: "primary", onClick: () => {
        for (const input of Array.from(this.mount.querySelectorAll<HTMLInputElement>("input"))) if (!input.reportValidity()) return;
        const codes = getDutyCodes(this.draft.dutyTypes, this.draft.dutyCodes);
        for (const rule of Object.values(this.policy.rules)) if (rule.mode !== "off") {
          rule.times ??= {};
          for (const duty of this.draft.dutyTypes.filter(d => d.kind === "work")) rule.times[codes[duty.id]] ??= this.defaultTiming(duty);
        }
        const message = validateHolidayPolicy(this.policy, this.draft.teamSettings.filter(t => t.isActive !== false).map(t => t.teamLabel), Object.values(getDutyCodes(this.draft.dutyTypes, this.draft.dutyCodes)),this.draft.effectiveFrom);
        if (message) { this.showError(message); return; }
        this.draft.holidayPolicy = parseHolidayPatternPolicy(this.policy); this.dialog.close(); this.onApply();
      } }
    ] });
  }
  private showError(message: string): void { const box = this.mount.querySelector<HTMLElement>(".sites-editor-alert"); if (box) { box.textContent = message; box.hidden = false; } }
  private newRule(): HolidayRule {
    return { mode: "normal", excludedDutyCodes: legacyEveningOff(this.draft,this.category) ? ["E"] : [] };
  }

  private defaultTiming(duty: PatternDraft["dutyTypes"][number]) {
    // If an old blank evening is re-enabled, offer its actual weekday hours.
    const ordinary = legacyPublicEvening(duty) && getDutyCodes(this.draft.dutyTypes,this.draft.dutyCodes)[duty.id]==="E";
    return {
      startTime: (!ordinary && duty.holidayStartTime) || duty.startTime || "09:00",
      endTime: (!ordinary && duty.holidayEndTime) || duty.endTime || "18:00",
      breakMinutes: (ordinary ? undefined : duty.holidayBreakMinutes) ?? duty.breakMinutes ?? 0
    };
  }

  private quickSettings(): HTMLElement {
    const box=el("div","sites-duty-presets");
    const codes=getDutyCodes(this.draft.dutyTypes,this.draft.dutyCodes);
    const duties=this.draft.dutyTypes.filter(d=>d.kind==="work");
    const active=this.policy.rules[this.category];
    const button=(text:string,excluded:string[])=>{
      const b=el("button","btn-secondary",text);
      b.type="button";
      b.setAttribute("aria-pressed",String(!!active&&active.mode!=="off"&&active.excludedDutyCodes.length===excluded.length&&excluded.every(c=>active.excludedDutyCodes.includes(c))));
      b.addEventListener("click",()=>{
        const rule=this.policy.rules[this.category]??=this.newRule();
        if(rule.mode==="off")rule.mode="normal";
        rule.excludedDutyCodes=excluded;
        this.timeTeam="";
        this.render();
      });
      box.append(b);
    };
    box.append(el("strong","",labels[this.category]+" 공통 설정"));
    if(["D","E","N"].every(c=>Object.values(codes).includes(c))){
      const title=(c:string)=>duties.find(d=>codes[d.id]===c)!.label;
      button(title("D")+"·"+title("N")+"만",["E"]);
    }
    button("모든 유형 사용",[]);
    if(!active){
      const edit=el("button","btn-secondary","직접 설정");
      edit.type="button";
      edit.onclick=()=>{this.policy.rules[this.category]=this.newRule();this.render();};
      box.append(edit);
    }
    return box;
  }

  private renderSummary(target:HTMLElement,rule:HolidayRule):void {
    const codes=getDutyCodes(this.draft.dutyTypes,this.draft.dutyCodes);
    const duties=this.draft.dutyTypes.filter(d=>d.kind==="work");
    const teams=this.draft.teamSettings.filter(t=>t.isActive!==false);
    target.replaceChildren(el("strong","",labels[this.category]+" 편성 미리보기"));
    const summary=el("div","sites-duty-outcome");
    for(const team of teams){
      const row=el("div"), name=el("b","",team.displayName||team.teamLabel);
      row.append(name);
      for(const duty of duties){
        const code=codes[duty.id];
        const enabled=holidayDutyEnabled(rule,team.teamLabel,code);
        const badge=el("span",enabled?"sites-summary-duty duty-"+code:"sites-duty-excluded",duty.label+(enabled?"":" 제외"));
        if(rule.teamDutyEnabled?.[team.teamLabel]?.[code]!==undefined||rule.teamTimes?.[team.teamLabel]?.[code]){
          badge.classList.add("is-local");
          badge.append(document.createTextNode(" · 개별"));
        }
        const t=rule.teamTimes?.[team.teamLabel]?.[code]??rule.times?.[code]??this.defaultTiming(duty);
        badge.title=enabled?t.startTime+"~"+t.endTime+" · 휴게 "+t.breakMinutes+"분":"이 차례는 비번으로 표시됩니다.";
        row.append(badge);
      }
      summary.append(row);
    }
    target.append(summary,el("p","sites-form-help","사용할 수 있는 유형입니다. 제외한 차례는 비번이 되고 다음 날 순서는 그대로 이어집니다. 실제 배치는 초안에 적용한 뒤 달력에서 확인하세요."));
  }
  private seedRows(rule: HolidayRule, length?: number): void {
    const rows = projectTeamPatterns(this.draft);
    const previous = rule.teamPatterns ?? {};
    const n = length ?? Object.values(previous)[0]?.length ?? rows[0]?.steps.length ?? 8;
    rule.startDate ||= guiBaseDate(this.draft);
    rule.teamPatterns = Object.fromEntries(rows.map(row => [row.teamLabel, Array.from({ length: n }, (_, i) => previous[row.teamLabel]?.[i] ?? row.steps[i % row.steps.length]?.dutyCode ?? "O")]));
  }
  private render(): void {
    this.mount.replaceChildren();
    this.mount.append(el("p","sites-holiday-guide","① 날짜 종류를 고르세요. ② 근무할 유형과 시간을 정하세요. ③ 초안에 적용한 뒤 달력을 확인하고 근무지 설정을 저장하세요."));
    const alert = el("div", "sites-editor-alert"); alert.hidden = true; alert.setAttribute("role", "alert"); this.mount.append(alert);
    const tabs = el("div", "sites-holiday-tabs");
    for (const c of HOLIDAY_CATEGORIES) {
      const box = el("div", c === this.category ? "active" : "");
      const check = el("input"); check.type = "checkbox"; check.checked = !!this.policy.rules[c]; check.dataset.category = c; check.setAttribute("aria-label", `${labels[c]} 별도 규칙 사용`);
      check.addEventListener("change", () => { this.category = c; this.timeTeam = ""; if (check.checked) this.policy.rules[c] = this.newRule(); else delete this.policy.rules[c]; this.render(); });
      const button = el("button", "", labels[c]); button.type = "button"; button.setAttribute("aria-pressed", String(c === this.category)); button.addEventListener("click", () => { this.category = c; this.timeTeam=""; this.render(); }); box.append(check, button); tabs.append(box);
    }
    this.mount.append(tabs);
    const priorityLabel = el("label", "sites-holiday-priority", "공휴일이 주말과 겹칠 때 근무편성 "), priority = el("select", "sites-form-input");
    priority.setAttribute("aria-label", "공휴일과 주말 우선순위");
    for (const [value, text] of [["public", "공휴일 근무편성 우선 (기본)"], ["weekend", "토·일요일 근무편성 우선"]]) { const option = el("option", "", text); option.value = value; priority.append(option); }
    priority.value = this.policy.overlapPriority ?? "public";
    priority.addEventListener("change", () => { this.policy.overlapPriority = priority.value as "public" | "weekend"; });
    priorityLabel.append(priority);
    const details=el("details","sites-holiday-details");
    details.append(el("summary","","공휴일과 주말이 겹칠 때 · "+(priority.value==="public"?"공휴일 우선":"주말 우선")),priorityLabel,
      el("p","sites-form-help","두 규칙을 켰을 때 근무 여부는 위 순서로 정하고 시간은 해당 토·일의 설정을 우선합니다. 공휴일은 ‘운영 관리 → 공휴일’에 등록된 날짜를 따릅니다. 토·일 설정만으로 휴일수당이 생기지 않습니다."));
    priority.addEventListener("change",()=>{details.querySelector("summary")!.textContent="공휴일과 주말이 겹칠 때 · "+(priority.value==="public"?"공휴일 우선":"주말 우선");});
    this.mount.append(details);
    const rule = this.policy.rules[this.category];
    this.mount.append(this.quickSettings());
    if (!rule) {
      const legacy=legacyEveningOff(this.draft,this.category);
      this.mount.append(el("p","sites-holiday-guide",legacy
        ?"기존 휴일 시간에 석간이 00:00~00:00으로 저장되어 공휴일에는 석간을 제외합니다. ‘직접 설정’에서 근무 여부와 시간을 바꿀 수 있습니다."
        :"현재 기본 패턴을 사용합니다. 위에서 한 가지를 고르면 이 날짜에만 적용할 규칙이 열립니다."));
      return;
    }
    const mode = el("div", "sites-holiday-modes");
    for (const [value, title, help] of [["normal", "기본 패턴 유지", "유형별로 근무 여부·시간을 선택"], ["off", "휴무로 대체", "해당 날짜만 휴무 · 기본 차례는 계속 진행"], ["separate", "휴일 근무 별도 지정", "평일과 순서가 다르면 조별로 직접 편성"]]) {
      const label = el("label"), radio = el("input"); radio.type = "radio"; radio.name = "holiday-mode"; radio.value = value; radio.checked = rule.mode === value;
      radio.addEventListener("change", () => { rule.mode = value as HolidayRule["mode"]; if (value === "separate") this.seedRows(rule); this.render(); });
      label.append(radio, el("b", "", title), el("small", "", help)); mode.append(label);
    }
    this.mount.append(mode);
    if (rule.mode === "off") { this.mount.append(el("p", "sites-holiday-guide", "이 날짜는 모든 조가 휴무입니다. 다음 날의 기본 근무는 원래 달력 날짜에 해당하는 차례로 이어집니다.")); return; }
    const layout=el("div","sites-holiday-rule-layout"),timePanel=el("section","sites-holiday-times"),cyclePanel=el("section","sites-holiday-cycle");layout.append(timePanel,cyclePanel);this.mount.append(layout);
    const scope=el("label","sites-holiday-time-scope","설정 대상 "),teamSelect=el("select","sites-form-input");teamSelect.setAttribute("aria-label","휴일 시간 적용 대상");
    for(const [value,text]of [["","모든 조 공통"],...this.draft.teamSettings.filter(t=>t.isActive!==false).map(t=>[t.teamLabel,`${t.displayName||t.teamLabel} 개별 설정`])]){const o=el("option","",text);o.value=value;teamSelect.append(o);}teamSelect.value=this.timeTeam;
    teamSelect.addEventListener("change",()=>{this.timeTeam=teamSelect.value;this.render();});scope.append(teamSelect);
    if(this.timeTeam){const reset=el("button","btn-secondary","공통 설정으로 되돌리기");reset.type="button";reset.addEventListener("click",()=>{if(rule.teamTimes)delete rule.teamTimes[this.timeTeam];if(rule.teamDutyEnabled)delete rule.teamDutyEnabled[this.timeTeam];this.render();});scope.append(reset);}
    timePanel.append(scope,el("p","sites-form-help",this.timeTeam?"‘공통’은 전체 설정을 따릅니다. 근무 또는 제외를 선택하면 이 조에서만 우선합니다.":"모든 조에 적용합니다. 조별로 따로 지정한 항목은 유지됩니다."));
    const summary=el("section","sites-duty-summary");
    summary.setAttribute("aria-live","polite");
    this.renderSummary(summary,rule);
    const codes = getDutyCodes(this.draft.dutyTypes, this.draft.dutyCodes), duties = this.draft.dutyTypes.filter(d => d.kind === "work");
    const table = el("table", "sites-holiday-time-table"); table.innerHTML = "<thead><tr><th>근무 여부</th><th>유형</th><th>시작</th><th>종료</th><th>휴게 (분)</th></tr></thead>";
    const tbody = el("tbody");
    for (const duty of duties) {
      const code = codes[duty.id], row = el("tr"), cell = el("td");
      const enabled=holidayDutyEnabled(rule,this.timeTeam,code);
      const common=!rule.excludedDutyCodes.includes(code);
      if(!this.timeTeam){
        const eligible=el("input");
        eligible.type="checkbox";eligible.checked=common;eligible.dataset.code=code;
        eligible.setAttribute("aria-label",labels[this.category]+" "+duty.label+" 적용");
        eligible.addEventListener("change",()=>{
          rule.excludedDutyCodes=rule.excludedDutyCodes.filter(c=>c!==code);
          if(!eligible.checked)rule.excludedDutyCodes.push(code);
          this.render();
        });
        const label=el("label","sites-duty-check");
        label.append(eligible,document.createTextNode(enabled?"근무":"제외"));
        cell.append(label);
      }else{
        const select=el("select","sites-form-input");
        select.setAttribute("aria-label",this.timeTeam+" "+labels[this.category]+" "+duty.label+" 근무 여부");
        const override=rule.teamDutyEnabled?.[this.timeTeam]?.[code];
        for(const [value,text] of [["",common?"공통 · 근무":"공통 · 제외"],["1","근무"],["0","제외"]]){
          const option=el("option","",text);
          option.value=value;select.append(option);
        }
        select.value=override===undefined?"":override?"1":"0";
        select.addEventListener("change",()=>{
          const map=rule.teamDutyEnabled??={};
          const settings=map[this.timeTeam]??={};
          if(select.value==="")delete settings[code];else settings[code]=select.value==="1";
          if(!Object.keys(settings).length)delete map[this.timeTeam];
          if(!Object.keys(map).length)delete rule.teamDutyEnabled;
          this.render();
        });
        cell.append(select);
      }
      row.classList.toggle("is-excluded",!enabled);
      const name=el("td");
      name.append(el("span","sites-summary-duty duty-"+code,duty.label));row.append(cell,name);
      const fallback = this.timeTeam ? rule.times?.[code] ?? this.defaultTiming(duty) : this.defaultTiming(duty);
      const current = this.timeTeam ? rule.teamTimes?.[this.timeTeam]?.[code] : rule.times?.[code];
      for (const field of ["startTime", "endTime", "breakMinutes"] as const) {
        const td = el("td"), input = el("input", "sites-form-input"); input.type = field === "breakMinutes" ? "number" : "time"; input.value = String(current?.[field] ?? fallback[field]); input.required = enabled; input.disabled = !enabled;
        if(!enabled)input.value="";
        if (field === "breakMinutes") { input.min = "0"; input.max = "1440"; input.step = "1"; }
        input.setAttribute("aria-label", `${labels[this.category]} ${duty.label} ${field === "startTime" ? "시작" : field === "endTime" ? "종료" : "휴게 분"}`);
        input.addEventListener("change", () => { if (!input.reportValidity()) return; rule.times ??= {}; const times=this.timeTeam?((rule.teamTimes??={})[this.timeTeam]??={}):rule.times;const timing = times[code] ?? { ...fallback }; if (field === "breakMinutes") timing.breakMinutes = Number(input.value); else timing[field] = input.value; times[code] = timing; this.renderSummary(summary,rule); }); td.append(input); row.append(td);
      }
      tbody.append(row);
    }
    table.append(tbody);
    timePanel.append(table,el("p","sites-form-help","근무하지 않는 유형은 체크를 풀거나 ‘제외’를 선택하세요. 야간은 시작 날짜가 기준입니다. 제외한 근무의 시간과 휴게는 계산에 넣지 않습니다."));
    if (rule.mode !== "separate") {
      layout.classList.add("normal-mode");cyclePanel.append(summary);
      return;
    }
    timePanel.append(summary);
    this.seedRows(rule);
    const controls = el("div", "sites-holiday-cycle-controls"), dateLabel = el("label", "", "휴일 사이클 시작일 "), date = el("input", "sites-form-input"); date.type = "date"; date.value = rule.startDate!; date.required = true; date.setAttribute("aria-label", "휴일 사이클 시작일"); date.addEventListener("change", () => { rule.startDate = date.value; }); dateLabel.append(date);
    const lengthLabel = el("label", "", "반복 칸 수 "), length = el("input", "sites-form-input"); length.type = "number"; length.min = "1"; length.max = "1000"; length.value = String(Object.values(rule.teamPatterns!)[0].length); length.setAttribute("aria-label", "휴일 사이클 반복 칸 수"); lengthLabel.append(length);
    const resize = el("button", "btn-secondary", "칸 수 적용"); resize.type = "button"; resize.addEventListener("click", () => { if (!length.reportValidity()) return; this.seedRows(rule, Number(length.value)); this.render(); }); controls.append(dateLabel, lengthLabel, resize); cyclePanel.append(controls);
    const paints = el("div", "sites-palette-bar");
    for (const duty of this.draft.dutyTypes) { const code = codes[duty.id], button = el("button", `sites-duty-choice duty-${code}`, duty.label); button.type = "button"; button.dataset.holidayPaint = code; button.setAttribute("aria-pressed", String(this.paint === code)); button.addEventListener("click", () => { this.paint = code; this.render(); }); paints.append(button); }
    cyclePanel.append(paints);
    for (const team of this.draft.teamSettings.filter(t => t.isActive !== false)) {
      const row = el("div", "sites-holiday-pattern-row"), cells = el("div", "sites-holiday-pattern-cells"); row.append(el("b", "", team.displayName || team.teamLabel));
      rule.teamPatterns![team.teamLabel].forEach((code, index) => {
        const active=holidayDutyEnabled(rule,team.teamLabel,code);
        const label = (this.draft.dutyTypes.find(d => codes[d.id] === code)?.label || code)+(active?"":" → 비번"), button = el("button", "sites-pattern-cell duty-"+(active?code:"O"), label); button.type = "button"; button.dataset.team = team.teamLabel; button.dataset.index = String(index); button.setAttribute("aria-label", `${team.displayName || team.teamLabel} 휴일 ${index + 1}일차 ${label}`);
        button.addEventListener("click", () => { if (!holidayDutyEnabled(rule,team.teamLabel,this.paint)) { this.showError("이 조에서 제외한 유형입니다. 먼저 근무 여부를 바꾸세요."); return; } rule.teamPatterns![team.teamLabel][index] = this.paint; this.render(); }); cells.append(button);
      }); row.append(cells); cyclePanel.append(row);
    }
  }
}
