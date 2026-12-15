import { type GuideDoc, type PresetId, type Part, checkGuide, escapeGuide, fonts, guideTags } from "../../shared/domain/guide";
import { guideTopics } from "./performance-guide-content";

export const library:Record<PresetId,[string,string,string]> = {
  "performance-intake":["실적관리가이드","실적표 작성과 회신 방법 · 현장 배포용","fact_check"],
  home:["처음 시작하기","월별 업무 순서와 안전한 종료","home"],
  sites:["근무지 관리 가이드","근무지 등록과 근무 패턴","domain"],
  workforce:["인력 관리 가이드","인력 등록, 시급, 근무조 배정","badge"],
  "schedule-create":["근무표 생성·배포 가이드","월별 근무표와 엑셀 전달","calendar_month"],
  "schedule-simulation":["근무 시뮬레이션 가이드","맞교환·대체근무 연습, 예상 수당과 편성안 비교","swap_horiz"],
  "schedule-status":["근무표 배포 이력 가이드","게시한 근무표와 재배포 확인","history"],
  "allowance-calc":["수당 관리 가이드","실적 승인부터 금액 검토까지","calculate"],
  "proposal-export":["품의·문서 출력 가이드","품의, 별첨과 저장 폴더 확인","description"],
  dashboard:["대시보드 가이드","월별 집계와 보고서 출력","monitoring"],
  operations:["운영 관리 가이드","업무 폴더, 공휴일, 기준과 양식","settings"],
  backup:["백업·복원 가이드","백업 파일 보관, 복원과 임시 사번","backup"],
  "user-mgmt":["사용자 관리 가이드","사용자 등록과 계정 관리","manage_accounts"],
  "access-history":["활동 이력 가이드","작업 기록과 패치노트 확인","history"],
  editing:["가이드 편집 방법","글 수정, 그림, 변경 이력과 PDF","edit_note"]
};
type Lesson=[string,string,string[],string];
const lessons:Record<Exclude<PresetId,"performance-intake"|"schedule-simulation">,Lesson[]>={
  home:[
    ["업무 순서","처음이라면 근무지부터 준비하세요",[
      "홈에서 ‘첫 근무표 준비하기’를 여세요. 이미 준비한 근무지가 있으면 업무를 진행할 달과 근무지를 먼저 확인하세요.",
      "근무지 관리에서 근무조와 시간을 정합니다. 인력 관리에서 직원의 시급과 근무조를 등록합니다.",
      "근무표 생성·배포에서 달력을 확인하고 엑셀을 만들어 현장에 전달하세요. 실적표 작성 가이드도 함께 보내 주세요.",
      "현장에서 작성한 엑셀을 받으면 실적 관리에서 읽습니다. 이름과 시간을 확인한 뒤 승인하고 수당 관리에서 금액을 검토합니다.",
      "품의·문서 출력에서 대상자와 금액을 대조하고 문서를 만드세요. 대시보드에서 그 달의 전체 결과를 확인합니다."
    ],"어디서 시작할지 모르겠다면 화면 위 ‘도움말’을 누르세요. 지금 보고 있는 메뉴의 안내가 열립니다."],
    ["업무 마치기","자료를 보관하고 종료하세요",[
      "작성 중인 화면에서 먼저 ‘저장’을 누릅니다. 입력만 하고 저장하지 않은 내용은 백업에 포함되지 않습니다.",
      "오른쪽 위 ‘로그아웃’을 누르고 백업 여부를 선택하세요. 업무를 계속할 때는 ‘취소’를 누릅니다.",
      "로그아웃이 끝나면 실행기에서 ‘프로그램 종료’를 누릅니다."
    ],"백업이 실패했다면 저장 공간과 백업 폴더를 확인하세요. 운영 관리의 백업·복원에서 다시 백업할 수 있습니다."]
  ],
  sites:[["새 근무지","근무할 장소와 근무 방식을 정하세요",[
    "근무지 관리에서 등록할 장소 이름을 검색하세요. 이미 있다면 같은 이름으로 다시 만들지 말고 기존 설정을 여세요.",
    "새 근무지 등록 화면에서 이름과 설정 적용일을 정합니다. 적용일은 이 근무 방식으로 근무할 첫날입니다.",
    "근무조별로 주간·야간·비번이 반복되는 순서를 입력하고 시작·종료 시각과 쉬는 시간을 확인합니다.",
    "공휴일에 주간과 야간만 운영한다면 ‘근무시간 설정’에서 ‘휴일 설정’ 또는 ‘휴일·공휴일 근무 설정’을 누르세요. ‘법정 공휴일’에서 ‘주간·야간만’을 누르면 석간 차례가 비번으로 바뀝니다. 시간을 00:00으로 고칠 필요가 없습니다.",
    "특정 조만 다르면 ‘설정 대상’에서 조를 고르세요. 근무·제외를 정하고 출퇴근 시각과 쉬는 시간(분)을 넣으세요. ‘공통’은 모든 조에 정한 설정을 따릅니다. 토요일과 일요일도 따로 정할 수 있습니다.",
    "‘초안에 적용’ 후 달력에서 공휴일과 다음 날 근무를 확인하세요. 공휴일이 보이지 않으면 ‘운영 관리 → 공휴일’에 해당 날짜가 있는지 확인하세요.",
    "완료 전에 달력에서 각 조의 첫 근무일을 대조하고 저장하세요. 다음은 인력 관리에서 근무자를 배정할 차례입니다."
  ],"근무가 하루씩 밀리면 반복 순서와 시작일을 함께 확인하세요. 기존 근무지 변경 시 과거에 배포한 자료도 따로 보관하세요."]],
  workforce:[["직원 등록","이름과 사번을 먼저 검색하세요",[
    "인력 관리에서 이름이나 사번을 검색합니다. 퇴사자도 확인하려면 재직 상태 필터를 바꿔 보세요.",
    "새 직원은 ‘신규 인력 등록’을 눌러 이름·사번·입사일·고용형태를 확인하고 저장합니다.",
    "목록에서 직원을 열어 ‘시급 등록’으로 적용 시작일과 금액을 입력합니다. ‘배정’에서 근무지와 조, 배정 시작일을 확인하세요.",
    "근무월에 해당하는 시급과 배정이 있는지 직원 상세에서 다시 확인합니다."
  ],"위쪽 인력 요약은 정규직 기준입니다. BP 직원은 검색 목록에 표시되어도 집계에서 빠집니다. 이름이 같은 경우 사번을 대조하세요."]],
  "schedule-create":[["근무표 만들기","이번 달 근무표를 먼저 확인하세요",[
    "근무표 생성·배포에서 근무지와 연·월을 선택합니다. 왼쪽의 근무조를 체크해 달력에 표시합니다.",
    "구성원 이름을 검색하고 ‘선택 인원 상세’에서 근무일과 시간을 확인합니다. 누락된 직원은 인력 관리의 배정 시작일을 확인하세요.",
    "‘미리보기’를 눌러 첫날과 마지막 날, 야간 근무와 휴일 표시를 검토합니다. 내용이 맞으면 ‘근무표 생성’을 진행하세요.",
    "엑셀 파일을 열어 근무지와 월을 대조하세요. 현장에 보낼 때에는 실적관리가이드의 PDF도 전달합니다."
  ],"파일이 보이지 않으면 운영 관리 → 설정 → 업무 폴더에서 저장 위치를 확인하고 해당 연도·월 폴더를 여세요. 열어 둔 엑셀은 닫고 다시 시도하세요."]],
  "schedule-status":[["배포본 찾기","전달한 근무표를 확인하세요",[
    "근무표 배포 이력에서 근무지와 근무월을 선택합니다. 같은 달에 여러 번 생성했다면 처리 일시를 함께 확인하세요.",
    "생성과 게시 상태를 확인하고 실제 전달한 파일의 이름과 월을 비교하세요.",
    "다시 전달해야 한다면 근무표 생성·배포에서 대상 월과 근무자를 확인하고 수정본을 준비합니다. 어떤 파일이 최신인지 현장에 알려 주세요."
  ],"기존에 작성된 회신이 있다면 먼저 보관하세요. 생성 기록이 있어도 파일이 다른 PC에 있거나 이동됐을 수 있습니다."]],
  "allowance-calc":[["검토하기","실적과 수당을 차례로 대조하세요",[
    "수당 관리에서 근무월을 고르고 근무지와 상태를 확인합니다. 금액이 0원이면 먼저 필터를 초기화해 보세요.",
    "목록에서 직원을 열어 실제 근무한 날, 근무 구분, 인정 시간과 적용 시급을 대조합니다.",
    "금액이 다르면 인력 관리의 해당 날짜 시급과 실적 관리의 승인 내역을 확인하세요. 필요한 경우 반려 사유를 구체적으로 기록합니다.",
    "내용이 맞는 건을 선택하고 ‘검토 승인’을 누릅니다. 품의·문서 출력에서 대상 월과 총액을 확인합니다."
  ],"실적 승인과 수당 검토 승인은 서로 다른 단계입니다. 목록에 없으면 실적 관리에서 해당 월과 승인 상태부터 확인하세요."],
  ["퇴사자 조기지급과 추가 정산","급여일을 기준으로 대상자를 확인하세요",[
    "수당 관리에서 먼저 수당을 검토 승인합니다. ‘지급일 조정’을 열고 실제 지급할 날짜를 선택하세요. 평소에는 근무한 다음 달 25일입니다.",
    "예를 들어 11월 25일에는 10월 근무분을 지급합니다. 11월에 퇴사하는 직원에게 11월분까지 주려면 그 직원의 11월 근무분 옆 ‘11-25로 조정’을 누릅니다.",
    "사번, 근무월, 건수, 금액과 지급일 이후의 근무를 확인하고 ‘지급일 저장’을 누릅니다. 마감 전에는 ‘정규일 복귀’로 되돌릴 수 있습니다.",
    "이번에 품의할 직원 왼쪽을 체크합니다. ‘품의서 미리보기’에서 지급일과 정규·조기 금액을 확인하고 결재하세요. 이미 품의한 내역은 다시 선택할 수 없습니다.",
    "조기 지급 후 연장근무가 더 생기면 기존 회신 엑셀을 여세요. 이미 품의한 행은 그대로 두세요. 예를 들어 34행에 13일 근무가 있으면 26일 근무는 다음 빈 행인 35행에 적고 저장하세요.",
    "실적 관리에서 다시 읽고 새 행의 이름과 시간을 확인해 승인하세요. 수정 회신은 ‘파일 확정’을 누릅니다. 다음 달 25일의 ‘추가 정산’에는 새 금액만 표시됩니다. 품의 및 출력 이력의 ‘상세’에서 이전 근무일과 지급 예정일을 대조합니다."
  ],"퇴사일이 등록된 직원만 추천합니다. 실적이 없는 날은 예상 금액을 더하지 않습니다. 품의 후 실제 송금은 급여 담당자가 별도로 확인합니다."],
  ["월 마감 점검","누락된 업무를 근무지별로 확인하세요",[
    "홈의 월 정산 카드, 수당 관리 또는 품의·문서 출력에서 ‘월 마감 점검’을 누릅니다. 근무한 연도와 월을 선택하세요.",
    "‘확인할 근무지만’을 체크하고 근무지 이름을 누릅니다. 표시된 안내를 위에서부터 따라가세요.",
    "회신을 새로 넣었다면 ‘실적 확인’을 누르고 실적 관리에서 ‘조회’를 누릅니다. 배포본과 회신을 대조하고 승인 대기·반려·재승인 건을 확인하세요.",
    "‘검토 대기 보기’에서 금액을 확인하고, 검토 승인한 수당은 ‘품의 대상 보기’에서 확인하세요. 승인 권한이 없으면 승인 담당자에게 요청하세요.",
    "‘문서 이력 보기’에서 해당 월의 품의서와 별첨 두 개를 확인합니다. 작업을 마치면 ‘월 마감 점검’을 다시 열어 남은 항목을 확인하세요."
  ],"점검은 자료를 확인하는 기능입니다. 실제 승인이나 결재가 자동 진행되지는 않습니다."]],
  "proposal-export":[["품의하기","결재하기 전에 대상과 금액을 확인하세요",[
    "품의·문서 출력에서 근무월을 선택합니다. 품의할 수당의 왼쪽 칸을 체크합니다.",
    "‘품의서 미리보기’를 열고 근무월·대상 인원·건수·총액을 대조합니다. 별첨의 이름과 금액도 확인하세요.",
    "결재 전에 틀린 내용이 보이면 창을 닫고 수당 관리에서 검토하세요. 대상이 바뀌었다면 미리보기를 다시 엽니다.",
    "결재와 출력 후 ‘품의 및 출력 이력’에서 문서 상세를 엽니다. ‘폴더 열기’로 품의서와 별첨을 확인하세요."
  ],"출력 당시 폴더가 없으면 이전 자료를 보관한 위치를 찾으세요. ‘저장 폴더 설정’은 앞으로 만들 파일의 위치를 정합니다."]],
  dashboard:[["월별 보고서","조회 조건과 비교 기간을 먼저 보세요",[
    "대시보드에서 연도와 월을 선택합니다. 근무지, 구분, 인원 필터로 보고 싶은 범위를 정합니다.",
    "산출 수당 합계와 총 근로시간, 대상 인원과 산출 건수를 확인합니다. 바로 전 달과 비교할 때는 같은 조건을 사용하세요.",
    "그래프에서 차이가 큰 항목을 확인한 후 ‘보고서 Excel’ 또는 ‘보고서 PDF’를 누릅니다. 저장된 파일을 열어 대상 월을 확인하세요."
  ],"값이 비어 있으면 ‘초기화’ 후 연·월을 다시 선택하세요. 실적 승인 여부와 수당 산출 내역도 확인하세요."]],
  operations:[
    ["업무 폴더","서로 다른 용도의 폴더를 구분하세요",[
      "운영 관리 → 설정 → 업무 폴더를 엽니다. 실적 대기 폴더에는 현장에서 받은 엑셀을 넣습니다.",
      "승인 실적 보관 폴더는 처리한 원본을 보관하는 곳입니다. 대기 폴더와 구분해 지정하세요.",
      "근무표와 품의 문서의 저장 위치를 선택하고 ‘설정 저장’을 누릅니다. 연도·월 폴더까지 확인하세요."
    ],"주소가 바뀌어도 기존 문서가 자동으로 옮겨지지는 않습니다. 이전 자료와 새로 만든 파일을 모두 확인하세요."],
    ["업무 기준","공휴일과 적용일을 확인하세요",[
      "‘공휴일’에서 해당 연도와 휴일 날짜를 확인하세요. 배포 엑셀의 표시와 다를 때는 원본과 먼저 비교합니다.",
      "‘요율’과 설정의 ‘근무·수당 기준’에서 대상 날짜에 적용되는 기준을 확인하세요. 변경할 때는 적용일과 영향 범위를 읽어 보세요.",
      "‘양식 편집’에서 출력할 문서 모양을 점검하고 ‘근무지 이름’에서 표시되는 명칭을 확인합니다."
    ],"기준 변경 전에는 백업을 남기세요. 이미 승인·결재한 내역에 영향이 있는지 먼저 확인하세요."]
  ],
  backup:[["백업 보관","복원하기 전에 현재 데이터를 보관하세요",[
    "운영 관리 → 설정 → 백업·복원에서 백업 폴더와 저장 공간을 확인합니다. 자동 백업 간격과 시각을 바꾸면 설정을 저장하세요.",
    "즉시 백업을 실행합니다. 결과에서 만든 파일의 날짜와 경로를 확인하고 별도 위치에 사본을 보관합니다.",
    "원본 엑셀·품의서·별첨은 업무 폴더에서도 따로 복사해 두세요."
  ],"백업 파일에는 업무 정보가 들어 있습니다. 현장에 배포하는 가이드에 실제 사번이나 개인 정보가 담긴 그림을 넣지 마세요."],
  ["자료 복원","교체 전 미리보기에서 건수를 비교하세요",[
    "복원할 JSON 파일을 선택하고 검사 결과를 확인합니다. ‘변경 영향도 미리보기 생성’을 눌러 대상 월과 실적·수당 건수를 비교합니다.",
    "현재 자료를 교체해도 되는지 판단한 뒤 최종 교체를 진행하세요. 파일을 잘못 골랐거나 결과가 다르면 멈추세요.",
    "완료 안내를 확인한 다음 로그인합니다. 실적 관리에서 근무월을 골라 ‘조회’를 누르고 수당 관리의 금액도 대조합니다.",
    "임시 사번 안내가 있다면 백업·복원의 임시 사번 목록에서 지정된 번호를 확인하고 필요한 번호를 수정하세요."
  ],"백업에 원본 엑셀이 포함되지 않으면 실적 목록에서 원본이 보이지 않을 수 있습니다. 이전 PC나 별도 백업의 엑셀을 먼저 찾아보세요."]],
  "user-mgmt":[["계정 등록","실제 담당자에게 필요한 권한을 정하세요",[
    "사용자 관리에서 담당자를 검색합니다. 새 계정이 필요하면 ‘새 사용자 등록’을 누릅니다.",
    "아이디와 표시 이름을 확인하고 업무에 맞는 역할과 상태를 선택합니다. ‘등록’을 누른 뒤 목록에 표시되는지 확인합니다.",
    "사용자는 처음 로그인할 때 안내에 따라 비밀번호를 정합니다. 비밀번호 변경은 오른쪽 위 ‘내 계정’에서 진행합니다."
  ],"역할에 따라 보이는 메뉴와 가능한 작업이 다릅니다. 비밀번호와 복구키를 가이드나 공용 문서에 적지 마세요."]],
  "access-history":[["작업 확인","누가 언제 처리했는지 확인하세요",[
    "활동 이력에서 확인할 기간을 선택하고 관련 메뉴와 작업을 찾으세요.",
    "작업한 사용자와 시각, 작업 내용을 대조합니다. 목록이 비면 검색 조건을 줄이고 기간을 넓혀 보세요.",
    "프로그램의 변경 내용을 보려면 ‘패치노트’ 탭을 엽니다. 현재 버전은 화면 아래에서 확인할 수 있습니다."
  ],"활동 이력은 작업을 확인하는 곳입니다. 실제 근무시간과 수당은 실적 관리와 수당 관리에서 확인하세요."]],
  editing:[["내용 수정","가이드에서 고치고 싶은 글을 선택하세요",[
    "운영 관리 → 설정 → 가이드에서 업무를 고르세요. 목차에서 주제를 누르고 ‘이 단원 편집’ 또는 ‘편집’을 눌러 오른쪽 종이에 직접 입력합니다.",
    "한 부분만 꾸밀 때는 글을 드래그하고 글꼴과 크기를 고르세요. 전체 글꼴과 기본 크기는 ‘문서 설정’에서 바꿉니다.",
    "‘미리보기’에서 확인한 다음 ‘저장’을 누르세요. 편집기의 PDF에는 저장 전 내용도 들어갑니다. 저장 후 편집기를 닫으면 목차로 돌아갑니다. 여러 단원이 있으면 ‘가이드 전체’나 ‘현재 단원’을 골라 인쇄하거나 PDF를 저장하세요.",
    "‘변경 이력’에서 이전 내용을 불러올 수 있습니다. 복원한 내용을 확인한 뒤 다시 저장해야 다른 화면에 적용됩니다."
  ],"다른 PC에서 이어서 편집할 때는 ‘파일로 내보내기’로 저장한 가이드 파일을 사용하세요. 현장에 읽을 자료만 보낼 때는 PDF로 보내세요."]]
};

export function captureParts(parent:Node):Part[] {
  const result:Part[]=[];
  for(const el of Array.from(parent.childNodes)){
    if(el.nodeType===Node.TEXT_NODE){ if(el.nodeValue) result.push(el.nodeValue); continue; }
    if(!(el instanceof HTMLElement)) continue;
    const tag=el.localName;
    const children=captureParts(el);
    if(!guideTags.has(tag)){result.push(...children);continue;}
    const style=el.style;
    const family=style.fontFamily.replace(/['"]/g,"");
    const width=parseInt(style.width,10);
    result.push({tag,children:children.length?children:undefined,
      kind:["pg-lead","pg-result","step-number"].find(c=>el.classList.contains(c)),
      font:Object.hasOwn(fonts,family)?family as keyof typeof fonts:undefined,
      weight:style.fontWeight||undefined,slant:style.fontStyle||undefined,lines:style.textDecorationLine||undefined,
      size:style.fontSize.endsWith("px")?parseInt(style.fontSize,10):undefined,
      ink:hex(style.color),fill:hex(style.backgroundColor),align:style.textAlign||undefined,
      to:tag==="a"?el.getAttribute("href")?.replace(/^#chapter-/,""):undefined,
      image:tag==="img"?el.getAttribute("src")??undefined:undefined,width:tag==="img"&&width?width:undefined});
  }
  return result;
}
function hex(color:string){
  const rgb=color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  if(rgb) return "#"+rgb.slice(1).map(s=>Number(s).toString(16).padStart(2,"0")).join("");
  return color.startsWith("#")?color:undefined;
}
export function showFormats(root:HTMLElement){
  root.querySelectorAll<HTMLElement>("[data-format]").forEach(el=>{
    for(const pair of el.dataset.format!.split(";")){
      const [k,v]=pair.split(":");
      el.style.setProperty(k,v);
    }
    el.removeAttribute("data-format");
  });
}
export async function original(id:PresetId):Promise<GuideDoc> {
  if (id === "schedule-simulation") {
    // Keep the illustrated manuscript out of the startup bundle.
    const result = await fetch("/web/assets/schedule-simulation.guide.json");
    if (!result.ok) throw new Error("근무 시뮬레이션 기본 원고를 불러올 수 없습니다. 프로그램을 다시 열어 주세요.");
    const doc = checkGuide(await result.json());
    if (doc.id !== id) throw new Error("근무 시뮬레이션 가이드 파일을 확인하세요.");
    return doc;
  }
  const chapters=(id==="performance-intake"?guideTopics:lessons[id].map(([label,title,steps,note],i)=>({
    label,title,key:"step-"+i,lead:library[id][1],body:`<ol>${steps.map(s=>`<li>${escapeGuide(s)}</li>`).join("")}</ol>
    <aside><strong>잠깐 확인하세요</strong><p>${escapeGuide(note)}</p></aside>`
  }))).map(({key,label,title,lead,body},index)=>{
    const root=document.createElement("div");
    root.innerHTML=`<h3>${escapeGuide(title)}</h3><p class="pg-lead">${escapeGuide(lead)}</p>${body}`;
    if(id==="performance-intake"){
      root.querySelectorAll("ol li > span[aria-hidden]").forEach(el=>el.remove());
      if(index===0)root.querySelectorAll("tbody tr").forEach((row,i)=>{
        const link=document.createElement("a");
        const target=guideTopics[[1,1,2,3,4,5][i]];
        link.href="#chapter-"+target.key;
        link.textContent=target.label;
        row.lastElementChild!.replaceChildren(link);
      });
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
      while(walker.nextNode()){
        const text=walker.currentNode as Text;
        text.data=text.data.replaceAll("4쪽","‘대체근무’ 주제");
      }
    }
    return {key,label,body:captureParts(root)};
  });
  return checkGuide({id,title:library[id][0],size:16,font:"Pretendard",chapters});
}
