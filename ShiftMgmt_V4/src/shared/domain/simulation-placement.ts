import { forbiddenAssignment, endMinute, materialize, pendingTime, startMinute, work, type Shift, type SimPlan, type Slot } from "./schedule-simulation";

export type Transfer = "swap" | "move" | "cover";
export type Way = Transfer | "extra";
export const ways:Way[] = ["swap","cover","move","extra"];
export const movable=(s:Shift)=>work(s)&&!s.original&&s.extra===undefined;
const key=(day:string,code:string)=>day+"/"+code;
type Span={start:number;end:number;row:Shift};
export type Availability=Record<Way,string>;
const blocked=(message:string):Availability=>({swap:message,move:message,cover:message,extra:message});

// One index per plan. Checking all the destinations must not run a month of
// pay calculations or clone the roster for every block under the cursor.
export function placementOptions(plan:SimPlan,others:Shift[]=[]) {
  const bySlot=new Map<string,Slot>();
  const duplicates=new Set<string>();
  for(const row of plan.items){
    const id=key(row.workDate,row.employeeCode);
    if(bySlot.has(id))duplicates.add(id);
    bySlot.set(id,row);
  }
  const replaced=new Set(plan.changes.covers.map(c=>key(c.date,c.original)));
  const hours=new Map<string,Span[]>();
  for(const row of [...materialize(plan),...others]){
    if(!work(row))continue;
    const list=hours.get(row.employeeCode)??[];
    list.push({start:startMinute(row),end:endMinute(row),row});
    hours.set(row.employeeCode,list);
  }
  const free=(row?:Slot)=>row&&!work(row)&&!pendingTime(row)&&!duplicates.has(key(row.workDate,row.employeeCode));
  const overlaps=(shift:Slot,day:string,code:string,removed?:Slot)=>{
    const item=shift.workDate===day?shift:{...shift,workDate:day};
    const start=startMinute(item),end=endMinute(item);
    return hours.get(code)?.some(span=>{
      const r=span.row;
      if(removed&&!r.outside&&!r.original&&r.extra===undefined&&r.workDate===removed.workDate&&r.employeeCode===removed.employeeCode)return false;
      return start<span.end&&end>span.start;
    });
  };
  return (src:Shift,day:string,to:string):Availability=>{
    const date=src.workDate,from=src.employeeCode,id=key(day,to),origin=key(date,from);
    const dest=bySlot.get(id),source=bySlot.get(origin);
    if(!dest||duplicates.has(id))return blocked("해당 날짜에 배정된 직원을 선택하세요.");
    if(pendingTime(dest))return blocked("이 날의 근무 시각을 먼저 확인하세요.");
    const why=blocked("");
    const midnight=Date.parse(day+"T00:00:00Z")/60000;
    if(hours.get(to)?.some(s=>s.start<=midnight&&s.end>=midnight+1440))why.extra="이 날은 추가로 배치할 시간이 없습니다.";
    const unavailable=!source||!movable(src)||!work(source)||duplicates.has(origin)?"원래 근무가 있는 블록을 선택하세요.":
      replaced.has(origin)||replaced.has(id)?"대체근무를 먼저 취소하세요.":"";
    if(unavailable)return {...blocked(unavailable),extra:why.extra};
    const same=day===date,other=to!==from;
    const busy="다른 근무와 시간이 겹칩니다. 야간근무와 다른 근무지도 확인하세요.";
    const self="다른 근무자를 선택하세요.";
    const conflict=overlaps(src,day,to);
    const unavailableDuty=forbiddenAssignment(plan,dest,src);
    why.move=work(dest)?"일반 재배치는 비번인 자리로만 옮길 수 있습니다.":unavailableDuty||(conflict?busy:"");
    why.cover=!same?"대체근무는 같은 날짜에서만 가능합니다.":!other?self:
      plan.changes.covers.length>=16?"대체근무는 16건까지 가능합니다.":unavailableDuty||(conflict?busy:"");
    if(!other)why.swap=self;
    else if(!work(dest))why.swap="두 사람 모두 근무가 있어야 맞교환할 수 있습니다.";
    else if(same&&src.dutyCode===dest.dutyCode&&src.startTime===dest.startTime&&src.endTime===dest.endTime&&src.breakMinutes===dest.breakMinutes)
      why.swap="두 근무가 같습니다. 다른 시간대나 날짜의 근무를 선택하세요.";
    else if(!same&&(!free(bySlot.get(key(date,to)))||!free(bySlot.get(key(day,from)))))
      why.swap="서로 상대 날짜에 배정되어 있고 비번이어야 합니다.";
    else why.swap=forbiddenAssignment(plan,bySlot.get(key(date,to)),src)
      ||forbiddenAssignment(plan,bySlot.get(key(day,from)),dest)
      ||(overlaps(src,date,to,dest)||overlaps(dest,day,from,src)?busy:"");
    return why;
  };
}
export function transfer(why:Availability):Transfer|undefined {
  return !why.swap?"swap":!why.move?"move":!why.cover?"cover":undefined;
}
