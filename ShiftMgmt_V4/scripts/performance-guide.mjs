// 사용 설명이나 인쇄 서식 수정 후 Node 24에서 node scripts/performance-guide.mjs 로 배포본 재생성.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { findChrome } from "./lib/find-chrome.mjs";
import { guideTopics, guidePage } from "../src/web/screens/performance-guide-content.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "src/web");
const css = await readFile(path.join(source, "performance-guide.css"), "utf8");
const fonts = await Promise.all(["Regular", "SemiBold", "Bold"].map(async (name, i) => {
  const bytes = await readFile(path.join(root, "node_modules/pretendard/dist/web/static/woff2", `Pretendard-${name}.woff2`));
  return `@font-face {font-family: Pretendard; font-weight: ${[400,600,700][i]}; src:url(data:font/woff2;base64,${bytes.toString("base64")}) format("woff2");}`;
}));

const browser = await chromium.launch({executablePath:findChrome().path, headless:true});
try {
  const page = await browser.newPage({viewport:{width:794,height:1123}});
  await page.emulateMedia({media:"print"});
  await page.setContent(`<!doctype html><html lang="ko"><meta charset="utf-8">
    <title>교대근무관리 시스템 · 현장대리인용 실적표 작성 가이드</title>
    <style>${fonts.join("\n")} @page {size:A4; margin:0} body{margin:0; font-family:Pretendard,sans-serif} ${css}</style>
    <body class="pg-print">${guideTopics.map((_,i)=>guidePage(i)).join("")}</body></html>`);
  const gaps = await page.evaluate(async () => {
    await document.fonts.ready;
    if ([...document.fonts].some(font=>font.status !== "loaded")) throw new Error("한글 글꼴을 확인하세요.");
    return [...document.querySelectorAll(".pg-sheet")].map(sheet => Math.floor(
      sheet.getBoundingClientRect().bottom - sheet.querySelector("aside").getBoundingClientRect().bottom
    ));
  });
  console.log("각 쪽 안내 상자 아래 여백(px)",gaps);
  if (gaps.some(gap=>gap < 95)) throw new Error("인쇄 영역을 넘는 쪽이 있습니다.");
  const pdf = await page.pdf({preferCSSPageSize:true, printBackground:true, displayHeaderFooter:false});
  await writeFile(path.join(source,"assets/performance-guide.pdf"),pdf);
  console.log(guideTopics.length,"pages",pdf.length,"bytes");
} finally {
  await browser.close();
}
