import {describe, expect, it} from "vitest";
import {guideIds, guideSheet, type GuideDoc, type GuideInfo} from "../../shared/domain/guide";
import {books, bookFor, catalog, printableBook} from "./guide-books";

const sample=(id:string,title:string):GuideDoc=>({
  id,title,font:"Batang",size:21,chapters:[
    {label:"소개",key:"start",body:[{tag:"p",children:[{tag:"a",to:"step-1",children:["다음"]}]}]},
    {label:"확인",key:"step-1",body:["확인할 내용"]}
  ]
});
const info=(id:string,title:string):GuideInfo=>({id,title,version:3,note:"",author:"",edited:""});

describe("업무별 도움말과 목차",()=>{
  it("기본 원고를 각각 한 곳에 배치하고 메뉴별 진입점을 유지한다",()=>{
    expect(books.flatMap(b=>b.sections).sort()).toEqual([...guideIds].sort());
    expect(catalog([],"")).toHaveLength(5);
    expect(bookFor("schedule-simulation")).toBe(bookFor("schedule-create"));
    expect(bookFor("backup")).toBe(bookFor("editing"));
    expect(bookFor("performance-intake")?.sections).toEqual(["performance-intake"]);
  });

  it("단원 이름, 변경한 제목, 직접 추가한 가이드로 검색한다",()=>{
    const items=[info("schedule-simulation","조정 연습"),info("custom-abcdef0123456789","현장 교육")];
    expect(catalog(items,"")).toHaveLength(6);
    expect(catalog(items,"조정연습").map(b=>b.id)).toEqual(["schedule-simulation"]);
    expect(catalog(items,"시뮬레이션").map(b=>b.id)).toEqual(["schedule-simulation"]);
    expect(catalog(items,"현장교육")[0].custom).toBe(true);
    expect(catalog(items,"복원")[0].id).toBe("backup");
  });

  it("통합 출력용 복사본에서 단원 간 중복 키와 링크를 구분하고 글꼴과 크기를 보존한다",()=>{
    const originals=[sample("sites","근무지"),sample("workforce","인력")];
    const untouched=structuredClone(originals);
    const book=printableBook(originals,"업무 준비");
    expect(book.chapters).toHaveLength(5);
    expect(book.chapters[0].label).toBe("목차");
    const toc=guideSheet(book,0,true);
    expect(toc).toContain("전체 4개 주제");
    expect(toc).toContain("01   소개");
    expect(guideSheet(book,1,true)).toContain("주제 1 / 4");
    expect(guideSheet(book,4)).toContain("주제 4 / 4");
    for(const c of book.chapters.slice(1))expect(toc).toContain('href="#chapter-'+c.key+'"');
    for(const i of [1,3]){
      const sheet=guideSheet(book,i,true);
      expect(sheet).toContain('href="#chapter-'+book.chapters[i+1].key+'"');
      expect(sheet).toContain("font-family:Batang;font-size:21px");
    }
    expect(originals).toEqual(untouched);
    expect(guideSheet(originals[0],0,false,{number:3,total:4})).toContain("주제 3 / 4");
  });
  it("단독 배포용 실적표 가이드의 목차와 페이지를 변경하지 않는다",()=>{
    const field=sample("performance-intake","실적관리가이드");
    expect(printableBook([field],"실적 관리")).toEqual(field);
  });
});