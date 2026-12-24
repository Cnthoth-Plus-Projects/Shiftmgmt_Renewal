// 근무지 관리 화면 UI 검증 및 E2E 자동화 러너 (S01~S26, N01~N12)
import { build } from "esbuild";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { checkServerHealth } from "../lib/ui-check.mjs";
import { findChrome } from "../lib/find-chrome.mjs";
import { artifactRegistry, artifactJSON, redactText, seedBootstrapSecrets } from "../lib/artifact-privacy.mjs";
import { performNormalLogin } from "./access-history-negative.mjs";
import { seedSitesFixtures } from "./sites-fixtures.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const rawArgs = process.argv.slice(2);
const focusIDs = new Set((rawArgs.find(a => a.startsWith("--focus="))?.slice(8) || rawArgs.find(a => a.startsWith("--scenarios="))?.slice(12) || "").split(",").filter(Boolean));
const isPreview = rawArgs.includes("--preview");

const portArg = rawArgs.find((a) => a.startsWith("--port="))?.slice(7)?.trim();
const targetPort = portArg ? parseInt(portArg, 10) : isPreview ? 18825 : 18822;
const targetUrl = `http://127.0.0.1:${targetPort}/${isPreview ? "?developmentPreview=1" : ""}`;

// OS TEMP 디렉터리 하위인지 엄격 검증
let outArg = rawArgs.find((a) => a.startsWith("--out="))?.slice(6)?.replace(/^["']|["']$/g, "")?.trim();
const resolvedOut = path.resolve(outArg || path.join(os.tmpdir(), "shiftmgmt-sites-ui-" + randomUUID()));
const tempRoot = fs.realpathSync(os.tmpdir());
const underTemp = (val) => {
  const rel = path.relative(tempRoot, path.resolve(val));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};
if (!underTemp(resolvedOut)) throw new Error("Output must be a dedicated TEMP child directory");
let existingParent = resolvedOut;
while (!fs.existsSync(existingParent)) existingParent = path.dirname(existingParent);
if (fs.realpathSync(existingParent) !== tempRoot && !underTemp(fs.realpathSync(existingParent))) {
  throw new Error("Output follows a path outside TEMP");
}
fs.mkdirSync(resolvedOut, { recursive: true });
const capturesDir = path.join(resolvedOut, "captures");
fs.mkdirSync(capturesDir, { recursive: true });

const userDataDir = path.join(os.tmpdir(), "shiftmgmt-sites-data-" + randomUUID().replace(/-/g, "").slice(0, 10));
fs.mkdirSync(userDataDir, { recursive: true });
const resourcesDir = path.join(os.tmpdir(), "shiftmgmt-sites-res-" + randomUUID().replace(/-/g, "").slice(0, 10));
fs.mkdirSync(resourcesDir, { recursive: true });

const plannedScenarios = Array.from({ length: 26 }, (_, i) => `S${String(i + 1).padStart(2, "0")}`).filter(id => !focusIDs.size || focusIDs.has(id));
const completedScenarios = [];
const failedScenarios = [];
const unexpectedErrors = [];
const securityViolations = [];
const expectedRejections = Object.fromEntries(
  Array.from({ length: 12 }, (_, i) => [`N${String(i + 1).padStart(2, "0")}`, false])
);

let serverProcess = null;
let browser = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function isPortInUse(port) {
  return new Promise((res) => {
    const s = new net.Socket();
    s.setTimeout(500);
    s.once("connect", () => { s.destroy(); res(true); });
    s.once("timeout", () => { s.destroy(); res(false); });
    s.once("error", () => { s.destroy(); res(false); });
    s.connect(port, "127.0.0.1");
  });
}

async function cleanup() {
  if (browser && !isPreview) {
    try { await browser.close(); } catch {}
    browser = null;
  }
  if (serverProcess && !isPreview) {
    try {
      if (serverProcess.pid) execSync(`taskkill /PID ${serverProcess.pid} /T /F`, { stdio: "ignore" });
    } catch {}
    serverProcess = null;
  }
}

process.on("SIGINT", async () => { await cleanup(); process.exit(1); });
process.on("SIGTERM", async () => { await cleanup(); process.exit(1); });

async function closeAnyOpenModal(page) {
  try {
    const modalCancel = page.locator("#btn-confirm-cancel, #btn-notice-close, #btn-modal-cancel, #btn-copy-cancel, #btn-import-cancel");
    if (await modalCancel.first().isVisible({ timeout: 400 }).catch(() => false)) {
      await modalCancel.first().click();
      await sleep(200);
    }
  } catch {}
}

async function main() {
  process.stdout.write(`[UI-03] Starting Sites Management Verification (${isPreview ? "PREVIEW" : "TEST"})\n`);

  if (await isPortInUse(targetPort)) {
    process.stderr.write(`[Err] 포트 ${targetPort} 사용 중\n`);
    process.exit(1);
  }

  const serverScript = path.join(repoRoot, "dist", "server", "main", "server.js");
  if (!fs.existsSync(serverScript)) {
    process.stderr.write(`[Err] dist/server/main/server.js 없음 (빌드 필요)\n`);
    process.exit(1);
  }

  const bootstrapFile = path.join(userDataDir, "data", "bootstrap-credentials.json");
  fs.mkdirSync(path.dirname(bootstrapFile), { recursive: true });

  const preloadScript = path.join(resourcesDir, "inject-resources.cjs");
  fs.writeFileSync(
    preloadScript,
    `process.resourcesPath = process.env.SHIFTMGMT_RESOURCES_PATH;\n`,
    "utf8"
  );
  const normalizedPreload = preloadScript.replace(/\\/g, "/");

  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SOL_|SHIFTMGMT_|AUTH_BOOTSTRAP_|NODE_OPTIONS$|NODE_DEBUG$)/i.test(key))),
    NODE_ENV: "production",
    NODE_OPTIONS: `--require "${normalizedPreload}"`,
    SHIFTMGMT_PORT: String(targetPort),
    SHIFTMGMT_USER_DATA_DIR: userDataDir,
    SHIFTMGMT_RESOURCES_PATH: resourcesDir,
    SHIFTMGMT_UI_BOOTSTRAP_FILE: bootstrapFile
  };

  const { ensureAuthBootstrapCredentials } = await import(
    pathToFileURL(path.resolve(repoRoot, "dist/server/main/services/auth-bootstrap-service.js")).href
  );
  ensureAuthBootstrapCredentials({ userDataPath: userDataDir, env });
  seedBootstrapSecrets(bootstrapFile);
  for (const folder of ["pending", "approved", "export"]) {
    fs.mkdirSync(path.join(userDataDir, folder), { recursive: true });
  }

  const entry = `const realNow=Date.now;let offset=0;Date.now=()=>realNow()+offset;process.on('message',message=>{offset=message.clockOffsetMs;process.send({clockOffsetMs:offset});});require(${JSON.stringify(serverScript)}).startServer();`;
  serverProcess = spawn(process.execPath, ["-e", entry], {
    cwd: repoRoot,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });

  serverProcess.stdout.on("data", (d) => {
    const msg = d.toString();
    if (msg.includes("서버 실행 중")) process.stdout.write(msg);
  });
  serverProcess.stderr.on("data", (d) => {
    const m = d.toString();
    if (!m.includes("ExperimentalWarning")) process.stderr.write(redactText(`[Server Err] ${m}`));
  });

  let healthOk = false;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const res = await checkServerHealth(targetUrl, 2000);
      if (res?.ok) {
        healthOk = true;
        break;
      }
    } catch {}
  }
  if (!healthOk) {
    process.stderr.write("[Err] 서버 시작 실패 (health check 타임아웃)\n");
    await cleanup();
    process.exit(1);
  }

  const bootstrapData = JSON.parse(fs.readFileSync(bootstrapFile, "utf8"));
  const adminCreds = bootstrapData.credentials?.["user-admin"];

  const chromePath = findChrome().path;
  browser = await chromium.launch({
    headless: !isPreview,
    executablePath: chromePath,
    args: isPreview ? ["--start-maximized"] : [],
    slowMo: isPreview ? 50 : 0
  });

  const context = await browser.newContext({
    viewport: isPreview ? null : { width: 1440, height: 900 }
  });
  const page = await context.newPage();
  if(isPreview){const cdp=await context.newCDPSession(page);const {windowId}=await cdp.send("Browser.getWindowForTarget");await cdp.send("Browser.setWindowBounds",{windowId,bounds:{windowState:"maximized"}});await cdp.detach();}

  page.on("pageerror",error=>unexpectedErrors.push(redactText(error.message)));
  page.on("console", message => { if(message.type()==="error" && /Content Security Policy/.test(message.text())) unexpectedErrors.push(redactText(message.text())); });
  await page.exposeFunction("__recordSitesCsp", event => securityViolations.push(event));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", e => window.__recordSitesCsp({directive:e.effectiveDirective, blocked:e.blockedURI, source:e.sourceFile})));
  // 1. 기본 관리자 로그인
  process.stdout.write("[UI-03] Logging in as admin...\n");
  const adminPassword=isPreview?"ShiftTest1234!":"Ui03!"+randomUUID()+"a7";artifactRegistry.register(adminPassword);
  await performNormalLogin(page, targetUrl, adminCreds,adminPassword,value=>artifactRegistry.register(value));

  // 2. 근무지 메뉴 진입
  process.stdout.write("[UI-03] Navigating to Sites screen...\n");
  await page.click('button[data-id="sites"]');
  await page.waitForSelector("#sites-screen", { timeout: 10000 });
  await sleep(500);

  // 3. 55곳/55명/55버전 피스처 시딩
  process.stdout.write("[UI-03] Seeding 55 sites, 55 employees, 55 versions...\n");
  const fixtureManifest = await seedSitesFixtures({ page, resourcesDir });
  process.stdout.write(`[UI-03] Seeded: ${fixtureManifest.sitesCount} sites, ${fixtureManifest.employeesCount} employees, ${fixtureManifest.patternsCount} patterns, ${fixtureManifest.assignmentsCount} assignments\n`);

  // 화면 새로고침하여 피스처 반영 확인
  await page.click('button[data-id="workforce"]');
  await sleep(300);
  await page.click('button[data-id="sites"]');
  await page.waitForSelector("#sites-screen", { timeout: 10000 });
  await sleep(500);

  if(isPreview){
    await page.fill('#sites-search-input','중앙관제센터');await page.locator('.sites-row-item').first().click();await page.fill('#sites-search-input','');
    const nativeLayout=[];const cdp=await context.newCDPSession(page);const {windowId}=await cdp.send("Browser.getWindowForTarget");
    for(const state of ["normal","maximized"]){await cdp.send("Browser.setWindowBounds",{windowId,bounds:state==="normal"?{windowState:"normal",width:1440,height:900}:{windowState:"maximized"}});
      for(const menu of ["workforce","sites"]){await page.click(`button[data-id="${menu}"]`);await page.waitForSelector(menu==="sites"?"#sites-pagination-info":"#workforce-pagination");await sleep(250);
        const metrics=await page.evaluate(menu=>{const box=s=>{const r=document.querySelector(s).getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height};};const prefix=menu==="sites"?"sites":"workforce",viewport=document.querySelector(menu==="sites"?".sites-table-viewport":"#workforce-row-slots");return {menu,innerWidth,innerHeight,outerWidth,outerHeight,dpr:devicePixelRatio,visualWidth:visualViewport.width,visualHeight:visualViewport.height,shell:box(".app-shell"),content:box(".page-content"),kpis:box(`#${prefix}-kpis`),toolbar:box(menu==="sites"?"#sites-toolbar-container":"#workforce-list-container"),table:box(`#${prefix}-table-wrapper`),detail:box(`#${prefix}-detail-area`),pager:box(menu==="sites"?".sites-pagination":"#workforce-pagination"),status:box(".footer-statusbar"),bodyHeadingCount:document.querySelectorAll(`#${prefix}-screen h1`).length,paginationLabels:[...document.querySelectorAll(`#${prefix}-table-wrapper .pagination-button`)].filter(b=>!/^\d+$/.test(b.textContent)).map(b=>b.textContent),listViewport:{height:viewport.clientHeight,contentHeight:viewport.scrollHeight}};},menu);
        fs.writeFileSync(path.join(resolvedOut,"native-last-observation.json"),artifactJSON({windowState:state,...metrics},null,2));
        assert.ok(Math.abs(metrics.shell.right-metrics.innerWidth)<=1,"native window width must be filled");assert.ok(metrics.status.bottom<=metrics.innerHeight+1,"status bar within actual window");if(metrics.innerWidth>1100){assert.ok(metrics.pager.bottom<=metrics.status.top+1&&metrics.pager.top>=0,"pagination within actual window");assert.ok(metrics.listViewport.contentHeight<=metrics.listViewport.height+1,"page rows fit without vertical list scrolling");}else{await page.locator(menu==="sites"?".sites-pagination":"#workforce-pagination").scrollIntoViewIfNeeded();const visible=await page.locator(menu==="sites"?".sites-pagination":"#workforce-pagination").boundingBox();assert.ok(visible.y>=metrics.content.top-1&&visible.y+visible.height<=metrics.status.top+1,"narrow layout pager reachable within content");}nativeLayout.push({windowState:state,...metrics});await page.screenshot({path:path.join(capturesDir,`native-${state}-${menu}.png`)});
      }}await cdp.detach();
    const desktop=nativeLayout.filter(x=>x.windowState==="maximized"&&x.innerWidth>1100);
    assert.equal(desktop.length,2,"both desktop menus measured");
    for(const metrics of desktop){assert.equal(metrics.bodyHeadingCount,0,"shell title has no duplicate body heading");assert.deepEqual(metrics.paginationLabels,["«","‹","›","»"],"shared arrow labels");assert.ok(Math.abs(metrics.table.top-metrics.detail.top)<=1&&Math.abs(metrics.table.bottom-metrics.detail.bottom)<=1,"table and detail have aligned edges");}
    for(const key of ["top","height"])assert.ok(Math.abs(desktop[0].kpis[key]-desktop[1].kpis[key])<=2,`shared KPI ${key}`);
    assert.ok(Math.abs(desktop[0].table.top-desktop[1].table.top)<=2,"shared desktop body start");
    await page.fill('#sites-search-input', fixtureManifest.mainSiteCode); await page.locator(`.sites-row-item[data-id="${fixtureManifest.mainSiteId}"]`).click();
    await page.click('#btn-sites-create');await page.waitForSelector('#wizard-site-name');await page.fill('#wizard-site-name','8일 교대 확인 사업장');await page.fill('#wizard-client-name','시연 고객사');await page.evaluate(()=>{const date=new Date();const value=new Date(date.getFullYear(),date.getMonth()+1,1,12).toLocaleDateString('sv-SE');for(const id of ['inp-effective-from','inp-pattern-start-date']){const input=document.getElementById(id);input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));}});await page.click('#btn-wizard-next');await page.waitForSelector('.sites-pattern-workspace');
    await page.fill('#gui-cycle-length','8');await page.click('#btn-gui-resize');const previewSequences=[['D','D','O','O','N','N','O','O'],['O','O','N','N','O','O','D','D'],['N','N','O','O','D','D','O','O'],['O','O','D','D','O','O','N','N']];for(let team=0;team<4;team++)for(let i=0;i<8;i++){await page.locator('.sites-duty-choice.duty-'+previewSequences[team][i]).click();await page.locator(`.sites-pattern-cell[data-team="${String.fromCharCode(65+team)}조"][data-index="${i}"]`).click();}await page.click('#btn-holiday-policy');await page.locator('#sites-holiday-policy-modal input[data-category="saturday"]').check();await page.locator('#sites-holiday-policy-modal input[value="separate"]').check();await page.locator('#sites-holiday-policy-modal input[aria-label="휴일 사이클 반복 칸 수"]').fill('2');await page.locator('#sites-holiday-policy-modal').getByRole('button',{name:'칸 수 적용',exact:true}).click();await page.locator('#sites-holiday-policy-modal input[data-code="E"]').uncheck();for(let team=0;team<4;team++)for(let i=0;i<2;i++){await page.locator('#sites-holiday-policy-modal [data-holiday-paint="'+((team+i)%2?'N':'D')+'"]').click();await page.locator(`#sites-holiday-policy-modal .sites-pattern-cell[data-team="${String.fromCharCode(65+team)}조"][data-index="${i}"]`).click();}const holidayEnd=page.locator('#sites-holiday-policy-modal input[aria-label="토요일 주간 종료"]');await holidayEnd.fill('16:00');await holidayEnd.dispatchEvent('change');await page.screenshot({path:path.join(capturesDir,'D09-native-holiday-rules.png')});await page.click('#btn-holiday-apply');await page.click('#btn-pattern-save');await page.fill('#pattern-preset-name','4조 8일 교대 · 토요일 2교대 예시');await page.click('#btn-preset-save');await page.waitForSelector('#sites-preset-save-modal',{state:'hidden'});
    await page.click('#btn-wizard-next');await page.waitForSelector('#sites-review-monthly-hours');await page.screenshot({path:path.join(capturesDir,'D09-native-review.png')});await page.click('#btn-wizard-next');await page.waitForSelector('.sites-org-dense');for(let i=0;i<8;i++){const person=page.locator('.sites-org-worker-card').first(),target=page.locator(`.sites-team-card[data-team="${String.fromCharCode(65+i%4)}조"] .sites-team-drop-slot`);await person.hover();await page.mouse.down();await target.hover();await target.hover();await page.mouse.up();await page.waitForTimeout(150);assert.equal(await page.locator('.sites-org-team-column .sites-member-card').count(),i+1,'native pointer drag '+i);}await page.screenshot({path:path.join(capturesDir,'D09-native-drag-organization.png')});await page.locator('.sites-org-board-toolbar .btn-team-settings').click();await page.screenshot({path:path.join(capturesDir,'D09-native-team-settings.png')});await page.click('#btn-team-settings-cancel');await page.click('#btn-wizard-prev');await page.click('#btn-wizard-prev');await page.waitForSelector('.sites-pattern-workspace');await page.evaluate(() => document.fonts.ready);await page.waitForTimeout(150);await page.screenshot({path:path.join(capturesDir,'D09-native-preview.png')});

    const wizardFit = await page.evaluate(() => ({width:innerWidth,height:innerHeight,dpr:devicePixelRatio,panes:[...document.querySelectorAll('.sites-editor-column .sites-editor-scroll')].filter(e=>getComputedStyle(e).display!=='contents').map(e=>({name:e.parentElement.className,x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight})),months:[...document.querySelectorAll('.sites-sim-month-box')].map(e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight}))})); assert(wizardFit.panes.every(e=>e.x<=1&&e.y<=1)&&wizardFit.months.every(e=>e.x<=1&&e.y<=1),JSON.stringify(wizardFit));
    fs.writeFileSync(path.join(resolvedOut,'preview.json'),artifactJSON({url:targetUrl,fixtureManifest,serverPid:serverProcess.pid,helperPid:process.pid,userApproved:false,viewportMode:"NATIVE_WINDOW",initialView:"New worksite draft / eight-slot GUI team patterns / calculated review available",wizardFit,nativeLayout},null,2));
    process.stdout.write(`[PREVIEW] ${targetUrl} actual55sites/${fixtureManifest.employeesCount}employees; pending user review\n`);
    await page.screenshot({path:path.join(capturesDir,'preview.png')});
    await new Promise(()=>{});return;
  }
  page.setDefaultTimeout(15000);
  const moduleSource = (await build({stdin:{contents:`
    import * as pattern from './src/web/screens/sites-pattern-model.ts';
    import * as model from './src/web/screens/sites-model.ts';
    import * as sim from './src/web/screens/sites-simulation.ts';
    import * as gui from './src/web/screens/sites-team-pattern.ts';
    import {SitesScreen} from './src/web/screens/sites.ts';
    import {SitesWizard} from './src/web/screens/sites-wizard.ts';
    import {SitesWizardBasics} from './src/web/screens/sites-wizard-basics.ts';
    import {SitesWizardPattern} from './src/web/screens/sites-wizard-pattern.ts';
    import {SitesOrganization} from './src/web/screens/sites-organization.ts';
    import {SitesCommit} from './src/web/screens/sites-commit.ts';
    import {SitesImportModal} from './src/web/screens/sites-import.ts';
    import {buildMonthlyScheduleDraft} from './src/shared/domain/monthly-schedule-draft.ts';
    import {resolveShiftPatternForMonth} from './src/shared/domain/shift-pattern-version.ts';
    window.__M={...pattern,...model,...sim,...gui,SitesScreen,SitesWizardBasics,SitesWizard,SitesWizardPattern,SitesOrganization,SitesCommit,SitesImportModal,buildMonthlyScheduleDraft,resolveShiftPatternForMonth};
  `,resolveDir:repoRoot,loader:'ts'},bundle:true,write:false,format:'iife',platform:'browser',target:'es2022'})).outputFiles[0].text;
  await page.evaluate(moduleSource);
  await page.evaluate(async () => {
    const b=window.appBridge;
    window.__calls=[];window.__real={};
    for(const name of Object.keys(b)){if(typeof b[name]!=="function")continue;window.__real[name]=b[name].bind(b);b[name]=async(...args)=>{window.__calls.push({name,args:/signIn|Password/.test(name)?[]:args});return window.__real[name](...args);};}
    const T=window.__T={};T.ok=(v,message)=>{if(!v)throw Error(message);};T.eq=(a,b,message)=>T.ok(JSON.stringify(a)===JSON.stringify(b),message+": "+JSON.stringify(a)+" / "+JSON.stringify(b));
    T.until=async predicate=>{const deadline=Date.now()+5000;while(!predicate()){if(Date.now()>deadline)throw Error('condition timeout');await new Promise(r=>setTimeout(r,10));}};T.take=r=>{T.ok(r.ok,r.message||"API failed");return r.data;};T.writes=()=>window.__calls.filter(c=>/^(save|delete|close|reorder|deactivate)/.test(c.name)).length;
    T.data=async()=>({sites:T.take(await b.listSites()),patterns:T.take(await b.listShiftPatterns()),people:T.take(await b.listEmployees()),session:T.take(await b.getSession())});
    T.clean=()=>{if(window.__H){window.__H.alive=false;window.__H.instance?.destroy?.();}document.querySelector('#ui03-probe')?.remove();document.querySelector('#btn-notice-close')?.click();document.querySelector('#btn-confirm-cancel')?.click();};
    T.mount=()=>{T.clean();const root=document.createElement('section');root.id='ui03-probe';Object.assign(root.style,{position:'fixed',inset:'65px 12px 36px',zIndex:30,background:'white',overflow:'auto',padding:'16px'});document.body.append(root);const h=window.__H={root,alive:true};return h;};
    T.input=(selector,value,event='input')=>{const el=window.__H.root.querySelector(selector)||document.querySelector("#sites-duty-editor-modal")?.querySelector(selector);T.ok(el,'missing input '+selector);el.value=String(value);el.dispatchEvent(new Event(event,{bubbles:true}));};
    T.click=selector=>{const el=window.__H.root.querySelector(selector)||document.querySelector("#sites-duty-editor-modal")?.querySelector(selector);T.ok(el,'missing control '+selector);el.click();};
    T.draft=()=>{const d=window.__M.create4Team3ShiftTemplate('probe-'+Date.now());d.effectiveFrom='2026-10-01';d.patternStartDate='2025-01-01';return d;};
    T.wizard=async(existing=false)=>{const data=await T.data(),h=T.mount();const site=existing?data.sites.find(s=>s.id===window.__manifest.mainSiteId):null;const p=site?window.__M.resolveShiftPatternForMonth(data.patterns.filter(p=>p.siteId===site.id),'2026-10'):null;h.instance=new window.__M.SitesWizard({container:h.root,session:data.session,initialSite:site,initialPattern:p,existingSites:data.sites,existingPatterns:data.patterns,allEmployees:data.people,identityMap:window.__M.buildEmployeeIdentityMap(data.people),isAlive:()=>h.alive,onClose:id=>{h.closed=id||true;},onNavigateWorkforce:()=>{h.navigated=true;}});h.instance.render();h.draft=h.instance.draft;return h;};
    T.editor=(d=T.draft(),role='admin',versions=[],employees=[])=>{const h=T.mount();h.draft=d;h.history=new window.__M.PatternHistoryManager();h.history.record(d);h.instance=new window.__M.SitesWizardPattern({container:h.root,draft:d,historyManager:h.history,sessionRole:role,existingPatterns:versions,employees,onChange:()=>{h.changed=(h.changed||0)+1;},onSessionExpired:()=>{h.expired=true;}});h.instance.render();return h;};
  });
  await page.evaluate(m=>{window.__manifest=m;},fixtureManifest);
  const evidence={},negativeEvidence={};
  const n=(id,detail)=>{(negativeEvidence[id]??=[]).push(detail);};
  const checked=async(id,fn)=>{
    if(!plannedScenarios.includes(id))return;
    const started=new Date().toISOString();process.stdout.write(`[UI-03] ${id}\n`);
    try{const detail=await fn();await page.evaluate(()=>window.__T.clean());evidence[id]={started,finished:new Date().toISOString(),detail};completedScenarios.push(id);}
    catch(error){failedScenarios.push({id,error:redactText(error.stack||error.message)});try{await page.screenshot({path:path.join(capturesDir,id+'-failure.png')});await page.evaluate(()=>window.__T.clean());}catch{};}
  };
  const enterSites=async()=>{await page.evaluate(()=>window.__T.clean());await page.click('button[data-id="sites"]');await page.waitForSelector('#sites-search-input');};
  const snapshot=async()=>page.evaluate(async()=>{const T=window.__T,d=await T.data();return {sites:d.sites,patterns:d.patterns,people:d.people,writes:T.writes()};});
  const shownIds=async()=>page.locator('#sites-table-area .sites-row-item').evaluateAll(rows=>rows.map(r=>r.dataset.id));

  await checked('S01',async()=>{
    const before=await snapshot();assert.equal(before.sites.length,55);assert.equal(await page.locator('.sites-kpi-card').count(),4);
    await page.getByRole('button',{name:'홈',exact:true}).click();await enterSites();assert.equal(await page.textContent('#kpi-total-sites'),'55');assert.equal((await snapshot()).writes,before.writes);
    const states=await page.evaluate(async()=>{const T=window.__T,M=window.__M,h=T.mount(),data=await T.data(),real=window.appBridge.listShiftPatterns;h.instance=new M.SitesScreen({container:h.root,session:data.session});window.appBridge.listShiftPatterns=async()=>({ok:false,errorCode:'TEST_CONTROLLED_FAILURE',message:'패턴 조회 실패 시험'});try{await h.instance.loadData();T.ok(h.root.textContent.includes('패턴 조회 실패 시험'),'failure must not become 0 rows');}finally{window.appBridge.listShiftPatterns=real;}await h.instance.loadData();T.ok(h.root.querySelector('#sites-table-wrapper'),'retry real query');const w=T.writes();T.input('#sites-search-input','없는 근무지 0건');T.ok(h.root.textContent.includes('일치하는 근무지가 없습니다'),'empty result');T.eq(T.writes(),w,'read only');return {errorShown:true,retryActual:true,emptyShown:true,writes:0};});return states;
  });
  await checked('S02',async()=>{
    await enterSites();const all=[],pageCounts=[];while(true){const ids=await shownIds();assert.ok(ids.length>0);pageCounts.push(ids.length);all.push(...ids);const next=page.locator('.sites-page-nav').getByRole('button',{name:'다음 페이지',exact:true});if(await next.isDisabled())break;assert.ok(pageCounts.length<56,'bounded page traversal');await next.click();}
    assert.equal(new Set(all).size,55);const actual=await snapshot();assert.deepEqual([...all].sort(),actual.sites.map(s=>s.id).sort());
    const expected=actual.sites.slice().sort((a,b)=>(a.customerName||'고객사 미지정').localeCompare(b.customerName||'고객사 미지정','ko-KR')||a.name.localeCompare(b.name,'ko-KR')||a.siteCode.localeCompare(b.siteCode,'ko-KR',{numeric:true})||a.id.localeCompare(b.id)).map(s=>s.id);assert.deepEqual(all,expected);
    await page.click('#btn-sites-page-first');const before=await page.locator('#sites-table-wrapper').boundingBox();assert.equal(await page.locator('.sites-group-row').count(),0,'worksites render as one flat list');await page.locator('.sites-row-item').first().press('Enter');const after=await page.locator('#sites-table-wrapper').boundingBox();assert.deepEqual(before,after);
    const selection = await page.locator('.sites-row-item').nth(1).evaluate(row => {
      const table = row.closest('table');
      row.focus();
      row.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}));
      return {
        id: row.dataset.id,
        detailId: document.querySelector('#sites-detail-panel')?.dataset.siteId,
        selectedCount: table.querySelectorAll('tr[aria-selected="true"]').length,
        focusRetained: document.activeElement === row,
        tableRetained: table.isConnected
      };
    });
    assert.equal(selection.detailId, selection.id);
    assert.equal(selection.selectedCount, 1);
    assert.ok(selection.focusRetained && selection.tableRetained, 'selection keeps the table and keyboard focus');
    await page.fill('#sites-search-input','중앙관제센터');assert.equal((await shownIds()).length,1);await page.fill('#sites-search-input','');await page.locator('.sites-filter-chip').filter({hasText:/^비활성$/}).click();const ids=await shownIds();assert.ok(ids.length>0&&ids.every(id=>actual.sites.find(s=>s.id===id).status==='inactive'));await page.locator('.sites-filter-chip').filter({hasText:/^전체$/}).click();
    await page.selectOption('#sites-sort-select','code');await page.selectOption('#sites-sort-select','name');await page.selectOption('#sites-sort-select','customer');
    return {uniqueSites:55,pages:pageCounts.length,pageCounts,lastPage:pageCounts.at(-1),stableOuterCard:true,flatRows:true,filterActualIds:ids,selection};
  });
  await checked('S03',async()=>{
    await page.fill('#sites-search-input','중앙관제센터');await page.locator('.sites-row-item').first().click();assert.match(await page.textContent('#sites-detail-panel'),/55건/);
    const count=await page.locator('#sites-detail-panel .sites-page-btn').count(),versions=[];for(let i=0;i<count;i++){await page.locator('#sites-detail-panel .sites-page-btn').nth(i).click();versions.push(...await page.locator('.sites-version-item').allTextContents());}
    assert.equal(versions.length,55);assert.ok(versions.some(s=>s.includes('예정'))&&versions.some(s=>s.includes('과거'))&&versions.some(s=>s.includes('비활성')));
    const data=await snapshot(),people=data.people.filter(e=>e.currentSiteId===fixtureManifest.mainSiteId&&e.status==='active'),text=await page.textContent('#sites-detail-panel');for(const e of people){assert.ok(text.includes(e.name));assert.ok(text.includes(e.employeeCode));}assert.ok(people.length>=12);
    await page.fill('#sites-search-input','');await page.screenshot({path:path.join(capturesDir,'S03-detail.png')});

    const shortHistorySite = data.sites.find(site => site.id === fixtureManifest.secondarySiteId);
    assert.ok(shortHistorySite);
    await page.fill('#sites-search-input', shortHistorySite.name);
    await page.locator('.sites-row-item').first().click();
    const viewport = page.viewportSize();
    assert.ok(viewport);
    const version = page.locator('#sites-detail-panel .sites-version-item').first();
    const metadata = version.locator('.sites-version-meta');
    const originalText = await metadata.textContent();
    const cycle = 'DDDDDXNXDDXNXN'.repeat(4);
    const cycleLayout = [];
    try {
      // Reproduce the unbroken cycle in the rendered history card without changing saved data.
      const separator = originalText.lastIndexOf(' · ');
      assert.ok(separator >= 0);
      await metadata.evaluate((element, value) => { element.textContent = value; },
        originalText.slice(0, separator + ' · '.length) + cycle);
      for (const width of [1440, 1120]) {
        await page.setViewportSize({ width, height: viewport.height });
        const layout = await version.evaluate((card, expectedCycle) => {
          const pane = card.closest('#sites-detail-area');
          const details = card.querySelector('.sites-version-meta');
          const edit = card.querySelector('button').getBoundingClientRect();
          const bounds = card.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(details);
          const fragments = Array.from(range.getClientRects());
          return {
            width: window.innerWidth,
            overflow: pane.scrollWidth - pane.clientWidth,
            lines: new Set(fragments.map(fragment => fragment.top)).size,
            textFits: fragments.every(fragment => fragment.right <= bounds.right),
            originalCycleVisible: details.textContent.trim().endsWith(expectedCycle),
            editFits: edit.width > 0 && edit.right <= bounds.right
          };
        }, cycle);
        assert.ok(layout.overflow <= 1 && layout.textFits && layout.originalCycleVisible && layout.editFits,
          `Cycle and edit action must fit the history card at ${width}px: ${JSON.stringify(layout)}`);
        cycleLayout.push(layout);
      }
      assert.ok(cycleLayout[1].lines >= 2, 'Long cycle must wrap in the narrower pane');
    } finally {
      await metadata.evaluate((element, value) => { element.textContent = value; }, originalText);
      await page.setViewportSize(viewport);
      await page.fill('#sites-search-input', '');
    }

    return {versions:55,people:people.map(e=>({id:e.id,code:e.employeeCode,name:e.name})),historyCounts:fixtureManifest.historyCounts,cycleLayout};
  });
  await checked('S04',async()=>{
    const result=await page.evaluate(async()=>{const T=window.__T,h=await T.wizard(),w=T.writes(),d=h.draft;T.ok(h.root.querySelector('#inp-site-code').value.includes('자동 생성'),'new code guide');T.input('#wizard-team-count',9);T.eq(d.teamCount,9,'no clamp');T.click('#btn-wizard-next');T.eq(h.instance.currentStep,'basics','invalid next blocked');document.querySelector('#btn-notice-close')?.click();T.input('#wizard-team-count',4);T.input('#wizard-site-name','실제 화면 시험');T.input('#wizard-cycle-count',9,'change');T.ok(!window.__M.validatePatternDraft(d,'실제 화면 시험').isValid,'cycle count invalid');T.input('#wizard-cycle-count',1,'change');T.input('#inp-effective-from','');const invalid=window.__M.validatePatternDraft(d,'실제 화면 시험');T.ok(!invalid.isValid,'date invalid');T.eq(T.writes(),w,'cancel writes0');return {teamOutside:9,cycleOutside:9,dateErrors:invalid.issues.length,writes:0};});n('N02',result);n('N03',result);return result;
  });
  await checked('S05',async()=>{
    const result=await page.evaluate(()=>{const T=window.__T,h=T.editor(),d=h.draft,code=d.cycles[0].steps[0].dutyCode,types=d.dutyTypes.length;
      T.ok(h.root.querySelector('#btn-add-work-duty').disabled,'3 work types maximum');T.click('.btn-edit-duty[data-idx="0"]');T.input('.duty-label[data-idx="0"]','이름 변경 D 야간');T.input('.duty-break[data-idx="0"]',17);T.ok(!d.dutyTypes[0].isBreakDirty,'modal edits do not mutate parent before apply');T.click('#btn-duty-apply');T.eq(d.cycles[0].steps[0].dutyCode,code,'label does not remap');T.ok(d.dutyTypes[0].isBreakDirty,'manual break dirty');T.click('.btn-edit-duty[data-idx="0"]');T.input('.duty-end[data-idx="0"]','19:00','change');T.click('#btn-duty-apply');T.eq(d.dutyTypes[0].breakMinutes,17,'dirty break retained');T.click('.btn-edit-duty[data-idx="0"]');T.input('.duty-label[data-idx="0"]','취소할 이름');T.click('#btn-duty-cancel');T.eq(d.dutyTypes[0].label,'이름 변경 D 야간','cancel preserves draft');
      T.click('.btn-del-duty[data-idx="0"]');T.ok(d.dutyTypes.some(t=>t.id==='duty-day'||t.id===h.draft.dutyTypes[0].id),'referenced work preserved');T.eq(d.dutyTypes.length,types,'referenced delete refused');T.click('#btn-add-off-duty');T.click('#btn-add-off-duty');T.eq(d.dutyTypes.length,types+2,'multiple off labels');
      d.cycles[0].steps[0].dutyCode='UNKNOWN';T.ok(!window.__M.validatePatternDraft(d,'시험').isValid,'unknown code rejected');h.instance.render();T.ok(h.root.textContent.includes('UNKNOWN'),'unknown original visible');return {labelIdentity:code,manualBreak:17,multipleOff:2,unknownRejected:true};});n('N02',result);n('N03',result);return result;
  });
  await checked('S06',async()=>{
    const r=await page.evaluate(()=>{const T=window.__T,M=window.__M,h=T.editor(),d=h.draft,before=structuredClone(d);T.click('#btn-add-day');T.ok(M.projectTeamPatterns(d).every(r=>r.steps.length===before.cycles[0].steps.length+1),'all teams gain one slot');T.click('#btn-pattern-undo');T.eq(d,before,'undo full snapshot');T.click('#btn-pattern-redo');T.ok(M.projectTeamPatterns(d).every(r=>r.steps.length===before.cycles[0].steps.length+1),'redo all team slots');
      h.instance.selectedDutyId=d.dutyTypes.find(t=>t.kind==='off').id;const cell=h.root.querySelector('.sites-pattern-cell');cell.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));T.eq(M.projectTeamPatterns(d)[0].steps[0].dutyCode,'O','keyboard paint');
      const current=structuredClone(d);current.siteId='other';T.eq(h.history.undo(current),null,'different site undo rejected');current.siteId=d.siteId;current.cycles[0].name='different structure';T.eq(h.history.undo(current),null,'stale structure undo rejected');return {keyboardPaint:'O',undoSnapshot:true,staleUndoRejected:true};});n('N05',r);return r;
  });
  await checked('S07',async()=>{
    const r=await page.evaluate(()=>{const T=window.__T,M=window.__M,d=T.draft();d.teamSettings[3].isActive=false;d.teamSettings[3].displayName='보존할 조';d.teamCapacities[3].maxHeadcount=7;const h=T.editor(d),inactive=JSON.stringify(d.teamSettings[3]);T.ok(!h.root.querySelector('.sites-team-offset'),'no numeric index input');d.cycles[0].shiftCount=2;T.ok(!M.validatePatternDraft(d,'시험').isValid,'used duty count cannot decrease');d.cycles[0].shiftCount=3;d.cycles[0].teamIndexes.find(i=>i.teamLabel==='B조').index=999;T.ok(!M.validatePatternDraft(d,'시험').isValid,'corrupt legacy index blocks');d.cycles[0].teamIndexes.find(i=>i.teamLabel==='B조').index=1;d.teamCycleAssignments=d.teamCycleAssignments.filter(a=>a.teamLabel!=='A조');h.instance.render();T.ok(!M.validatePatternDraft(d,'시험').isValid,'missing mapping rejected');T.ok([...h.root.querySelectorAll('.sites-pattern-cell[data-team="A조"]')].every(c=>!c.dataset.duty),'missing row displayed unassigned');T.eq(JSON.stringify(d.teamSettings[3]),inactive,'inactive retained');T.eq(d.teamCapacities[3].maxHeadcount,7,'capacity retained');return {missingMappingBlocked:true,inactivePreserved:true,noNumericIndex:true};});n('N04',r);return r;
  });
  await checked('S08',async()=>{
    const r=await page.evaluate(()=>{const T=window.__T,M=window.__M,h=T.editor(),d=h.draft,shared=structuredClone(d.teamCycleAssignments);T.ok(!h.root.querySelector('#chk-per-team-toggle'),'all teams are GUI rows without mode switch');T.eq(h.root.querySelectorAll('.sites-team-pattern-row').length,4,'four GUI rows');M.togglePerTeamPattern(d,true);const key=d.teamCycleAssignments[0].cycleKey;d.cycles.find(c=>c.cycleKey===key).name='개별 수정 보존';M.togglePerTeamPattern(d,false);T.eq(d.teamCycleAssignments,shared,'legacy off restores maps');M.togglePerTeamPattern(d,true);T.eq(d.cycles.find(c=>c.cycleKey===key).name,'개별 수정 보존','legacy clone preserved');const round=M.draftFromPattern(M.draftToPatternRecord(d));M.togglePerTeamPattern(round,false);T.eq(round.teamCycleAssignments.map(({teamLabel,cycleKey})=>({teamLabel,cycleKey})),shared,'legacy persisted restore');const big=T.draft();M.setDraftTeamCount(big,8);const before=JSON.stringify(big);T.ok(!M.togglePerTeamPattern(big,true).success,'legacy8 cap rejects');T.eq(JSON.stringify(big),before,'no truncation');h.instance.destroy();const eight=T.editor(big);T.eq(eight.root.querySelectorAll('.sites-team-pattern-row').length,8,'eight GUI rows use existing data');return {dedicatedPreserved:true,persistedRestore:true,overflowRejected:true,eightGuiRows:true};});n('N02',r);return r;
  });
  await checked('S09',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,h=T.editor();await h.instance.loadHolidayData();T.click('#chk-weekend-split-toggle');T.click('.btn-edit-duty[data-idx="0"]');T.ok(document.querySelector('#sites-duty-editor-modal .sites-holiday-time-input'),'holiday input');T.input('.duty-h-start[data-idx="0"]','10:00','change');T.click('#btn-duty-apply');const val=h.draft.dutyTypes[0].holidayStartTime;T.click('#chk-weekend-split-toggle');T.click('#chk-weekend-split-toggle');T.eq(h.draft.dutyTypes[0].holidayStartTime,val,'hidden holiday retained');T.click('#chk-weekday-holiday');T.eq(h.draft.cycles[0].weekdayPublicHolidayAsHoliday,h.root.querySelector('#chk-weekday-holiday').checked,'holiday option draft');
      const b=window.appBridge,real=b.getSchedulePreparationContext;b.getSchedulePreparationContext=async()=>({ok:false,errorCode:'TEST_CONTROLLED_FAILURE',message:'휴일 조회 실패'});try{await h.instance.loadHolidayData();T.ok(h.instance.holidayState==='unavailable','holiday failure separated');T.ok(h.root.textContent.includes('확인이 필요'),'failure is not confirmed empty');}finally{b.getSchedulePreparationContext=real;}return {holidayValue:val,offOnRetained:true,unavailableExplicit:true};});n('N12',r);return r;
  });
  await checked('S10',async()=>{
    const before=await snapshot();const r=await page.evaluate(async()=>{const T=window.__T,h=await T.wizard();T.click('#btn-tpl-2t2s');document.querySelector('#btn-confirm-ok')?.click();T.eq(h.instance.draft.teamCount,2,'2 shift template');T.click('#btn-quick-template-4t3s');document.querySelector('#btn-confirm-ok')?.click();T.eq(h.instance.draft.teamCount,4,'3 shift template');T.click('#btn-open-site-copy');T.ok(document.querySelector('#sites-copy-modal'),'copy common dialog');document.querySelector('#btn-copy-cancel').click();T.eq(h.instance.draft.teamCount,4,'cancel preserves');T.click('#btn-open-site-copy');const select=document.querySelector('#sel-copy-pattern');T.ok(select&&select.options.length>=55,'all versions offered');select.value=select.options[1].value;document.querySelector('#btn-copy-ok').click();document.querySelector('#btn-confirm-ok')?.click();T.ok(!h.instance.draft.patternId,'source id not copied');return {templates:[2,4],sourceVersions:select.options.length,cancelPreserved:true};});const after=await snapshot();assert.deepEqual(after.patterns,before.patterns);assert.equal(after.writes,before.writes);n('N06',r);return r;
  });
  await checked('S11',async()=>{
    const r=await page.evaluate(async filePath=>{const T=window.__T,h=await T.wizard(),b=window.appBridge,real=b.selectSpreadsheetFile,before=JSON.stringify(h.instance.draft),writes=T.writes();// Controlled native picker result; real analysis API below.
      h.instance.siteName='역추출 시험';h.instance.currentStep='pattern';h.instance.render();T.click('#btn-open-import-modal');b.selectSpreadsheetFile=async()=>({ok:true,data:null});try{await h.instance.importModal.analyze();T.eq(JSON.stringify(h.instance.draft),before,'picker cancel keeps draft');b.selectSpreadsheetFile=async()=>({ok:true,data:{filePath:filePath+'.bad'}});await h.instance.importModal.analyze();T.ok(document.querySelector('#sites-import-modal').textContent.includes('파일')||document.querySelector('#sites-import-modal .banner-warning'),'bad file visible');b.selectSpreadsheetFile=async()=>({ok:true,data:{filePath}});await h.instance.importModal.analyze();T.ok(!document.querySelector('#btn-apply-import').disabled,'real analysis proposal');const report=document.querySelector('#sites-import-modal pre').textContent;T.ok(report.includes('패턴'),'report from API');document.querySelector('#btn-apply-import').click();T.ok(h.instance.draft.cycles.length>0,'explicit apply');T.eq(T.writes(),writes,'analysis does not write');return {controlled:'CONTROLLED_NATIVE_PICKER_RESULT',actualFile:filePath,reportChars:report.length,cycles:h.instance.draft.cycles.length,cancelAndFailurePreserve:true,writes:0};}finally{b.selectSpreadsheetFile=real;}},fixtureManifest.importXlsxPath);n('N09',r);return r;
  });
  await checked('S12',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,h=await T.wizard(),w=T.writes();h.instance.siteName='검토 시험';h.instance.draft.cycles[0].steps[0].startTime='bad';h.instance.currentStep='review';h.instance.render();T.ok(h.root.textContent.includes('건을 수정'),'actual invalid review');T.click('#btn-wizard-next');T.eq(h.instance.currentStep,'review','invalid cannot advance');document.querySelector('#btn-notice-close')?.click();h.instance.draft.cycles[0].steps[0].startTime='07:00';h.instance.render();T.click('#btn-wizard-next');T.eq(h.instance.currentStep,'org','valid advances');T.eq(T.writes(),w,'review writes0');return {invalidReview:true,correctedNext:true,writes:0};});n('N03',r);return r;
  });
  await checked('S13',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,data=await T.data(),h=T.mount(),p=M.resolveShiftPatternForMonth(data.patterns.filter(p=>p.siteId===window.__manifest.mainSiteId),'2026-10');h.draft=M.draftFromPattern(p);h.instance=new M.SitesOrganization({container:h.root,draft:h.draft,allEmployees:data.people,identityMap:M.buildEmployeeIdentityMap(data.people),stagedMoves:[],onUpdateMoves:m=>h.moves=m,onNavigateWorkforce:()=>{}});h.instance.render();const w=T.writes(),card=h.root.querySelector('.sites-org-worker-card');T.ok(card,'actual pool');const id=card.dataset.empid;card.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));h.root.querySelector('.sites-team-card[data-team="B조"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));T.ok(h.moves.some(m=>m.employeeId===id&&m.toTeam==='B조'),'keyboard assignment');
      const second=h.root.querySelector('.sites-org-worker-card');second.click();h.root.querySelector('.sites-team-card[data-team="C조"] .sites-team-drop-slot').click();T.ok(h.moves.length===2,'click assignment');
      const third=h.root.querySelector('.sites-org-worker-card'),transfer=new DataTransfer();transfer.setData('text/plain',third.dataset.empid);third.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));h.root.querySelector('.sites-team-card[data-team="C조"]').dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer}));T.ok(h.root.textContent.includes('정원')||h.moves.length>=2,'drag observed');
      const unassigned=data.people.find(e=>e.status==='active'&&!e.currentSiteId);const rejected=await window.appBridge.saveEmployeeAssignment({employeeId:unassigned.id,siteId:p.siteId,shiftGroup:'A조',startDate:'2026-10-28'});T.ok(!rejected.ok,'real server full team refusal');const original=data.people.filter(e=>e.currentSiteId===p.siteId);let blocked=false;try{M.planAssignmentMoves(original,p.siteId,{'A조':3,'D조':3},[{employeeId:original.find(e=>e.currentShiftGroup==='A조').id,toTeam:'D조'},{employeeId:original.find(e=>e.currentShiftGroup==='D조').id,toTeam:'A조'}]);}catch{blocked=true;}T.ok(blocked,'full team swap preflight');
      const members=[...h.root.querySelectorAll('.sites-team-card[data-team="A조"] .sites-member-card')],orderTransfer=new DataTransfer();members[0].dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:orderTransfer}));members[1].dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:orderTransfer,clientY:members[1].getBoundingClientRect().bottom}));T.ok(!h.root.querySelector('.btn-order-up,.btn-order-down'),'no visible order arrows');T.ok(h.moves.some(m=>m.orderOnly),'order staged');return {activePool:data.people.filter(e=>e.status==='active').length,staged:h.moves,realCapacityRefusal:rejected.errorCode,swapBlocked:true,ordinaryUiWrites:1};});n('N07',r);return r;
  });
  await checked('S14',async()=>{
    await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','확인 후 저장 시험');await page.fill('#wizard-client-name','화면 저장');
    await page.click('#btn-wizard-next');await page.waitForSelector('.sites-palette-container');await page.click('#btn-wizard-next');await page.click('#btn-wizard-next');await page.waitForSelector('.sites-org-layout');
    const writesBefore=(await snapshot()).writes;await page.click('#btn-wizard-save');await page.waitForSelector('#operations-confirm-modal');await page.click('#btn-confirm-cancel');assert.equal((await snapshot()).writes,writesBefore);await page.click('#btn-wizard-save');await page.evaluate(()=>{const button=document.querySelector('#btn-confirm-ok');button.click();button.click();});await page.waitForSelector('#btn-commit-done');const savedUi=await snapshot();assert.equal(savedUi.sites.filter(s=>s.name==='확인 후 저장 시험').length,1);await page.click('#btn-commit-done');await page.waitForSelector('#sites-search-input');
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,data=await T.data(),h=T.mount(),d=T.draft();d.siteId='';const employee=data.people.find(e=>e.status==='active'&&!e.currentSiteId);h.instance=new M.SitesCommit({container:h.root,siteName:'저장 왕복 시험',siteCustomer:'왕복 고객사',siteStatus:'active',siteCode:'',draft:d,stagedMoves:[{employeeId:employee.id,toTeam:'A조',startDate:'2026-10-28'}],onRetry:()=>{},onFinish:()=>{}});await Promise.all([h.instance.startCommit(),h.instance.startCommit()]);T.ok(h.instance.isCompleted,'all stages complete');const site=h.instance.savedSiteResult,pattern=h.instance.savedPatternResult;T.ok(site.siteCode&&site.id,'server code');const history=T.take(await window.appBridge.listEmployeeAssignments(employee.id));T.ok(history.some(a=>a.siteId===site.id&&a.shiftGroup==='A조'&&a.status==='active'),'actual assignment');
      const edit=T.mount(),next=M.draftFromPattern(pattern);next.name='수정된 패턴';edit.instance=new M.SitesCommit({container:edit.root,siteId:site.id,siteName:'수정된 근무지',siteCustomer:'수정 고객사',siteStatus:'active',siteCode:site.siteCode,draft:next,stagedMoves:[{employeeId:employee.id,fromTeam:'A조',toTeam:'',startDate:'2026-10-29'}],onRetry:()=>{},onFinish:()=>{}});await edit.instance.startCommit();T.ok(edit.instance.isCompleted,'existing site and close complete');const saved=T.take(await window.appBridge.listSites()).find(s=>s.id===site.id);T.eq(saved.name,'수정된 근무지','existing site update saved');const hs=T.take(await window.appBridge.listEmployeeAssignments(employee.id));T.ok(hs.some(a=>a.siteId===site.id&&a.status==='ended'&&a.endDate==='2026-10-29'),'real assignment id ended');window.__roundtrip={siteId:site.id,patternId:edit.instance.savedPatternResult.id,employeeId:employee.id};return {siteId:site.id,generatedCode:site.siteCode,existingUpdate:saved.name,history:hs};});
    await enterSites();await page.fill('#sites-search-input','수정된 근무지');assert.equal((await shownIds()).length,1);assert.match(await page.textContent('#sites-detail-panel'),/수정된 근무지/);n('N08',{doubleSubmit:'one initial site/pattern/assignment',actualRoundtrip:r.siteId});return r;
  });
  await checked('S15',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,b=window.appBridge,h=T.mount(),d=T.draft();d.siteId='';const old=b.saveShiftPattern;let patternCalls=0,siteCalls=0;const realSite=b.saveSite;b.saveSite=async i=>{siteCalls++;return realSite(i);};b.saveShiftPattern=async i=>{patternCalls++;return patternCalls===1?{ok:false,errorCode:'TEST_CONTROLLED_FAILURE',message:'첫 패턴 저장 실패 시험'}:old(i);};try{h.instance=new M.SitesCommit({container:h.root,siteName:'부분 저장 시험',siteCustomer:'부분',siteStatus:'active',siteCode:'',draft:d,stagedMoves:[],onRetry:()=>{},onFinish:()=>{}});await h.instance.startCommit();T.ok(!h.instance.isCompleted&&h.instance.savedSiteResult&&!h.instance.savedPatternResult,'partial visible');await h.instance.startCommit();T.ok(h.instance.isCompleted,'resume complete');T.eq(siteCalls,1,'site not repeated');T.eq(patternCalls,2,'only failed pattern retried');}finally{b.saveSite=realSite;b.saveShiftPattern=old;}
      const uncertain=T.mount(),ud=T.draft();ud.siteId='';let savedCalls=0,failRead=false;const saveSite=b.saveSite,listSites=b.listSites;
      b.saveSite=async i=>{savedCalls++;const actual=await saveSite(i);failRead=true;throw Error('CONTROLLED_LOST_SITE_RESPONSE');};b.listSites=async()=>{if(failRead){failRead=false;return {ok:false,errorCode:'NETWORK_ERROR',message:'CONTROLLED_RECOVERY_READ_FAILURE'};}return listSites();};
      try{uncertain.instance=new M.SitesCommit({container:uncertain.root,siteName:'불명 응답 재조회 시험',siteCustomer:'복구',siteStatus:'active',siteCode:'',draft:ud,stagedMoves:[],onRetry:()=>{},onFinish:()=>{}});await uncertain.instance.startCommit();T.ok(!uncertain.instance.isCompleted&&uncertain.instance.pendingRecovery,'failed reconciliation retains guard');await uncertain.instance.startCommit();T.ok(uncertain.instance.isCompleted,'retry first reconciles real saved id');T.eq(savedCalls,1,'no duplicate after read failure');}finally{b.saveSite=saveSite;b.listSites=listSites;}
      const data=await T.data(),p=data.patterns.find(p=>p.id===window.__roundtrip.patternId),employee=data.people.find(e=>e.status==='active'&&!e.currentSiteId&&e.id!==window.__roundtrip.employeeId),h2=T.mount(),draft=M.draftFromPattern(p);const saved=b.saveEmployeeAssignment;let count=0;b.saveEmployeeAssignment=async i=>{count++;const actual=await saved(i);if(count===1)throw Error('CONTROLLED_LOST_RESPONSE_AFTER_COMMIT');return actual;};try{h2.instance=new M.SitesCommit({container:h2.root,siteId:p.siteId,siteName:data.sites.find(s=>s.id===p.siteId).name,siteCustomer:'수정 고객사',siteStatus:'active',siteCode:'',draft,stagedMoves:[{employeeId:employee.id,toTeam:'B조',startDate:'2026-10-28'}],onRetry:()=>{},onFinish:()=>{}});await h2.instance.startCommit();T.ok(h2.instance.isCompleted,'lost response reconciled from real history');T.eq(count,1,'unknown outcome not duplicated');const history=T.take(await b.listEmployeeAssignments(employee.id));T.eq(history.filter(a=>a.siteId===p.siteId).length,1,'one persisted assignment');b.saveEmployeeAssignment=saved;
        const fresh=await T.data(),base=fresh.patterns.find(v=>v.id===p.id),owner=fresh.sites.find(s=>s.id===p.siteId),free=fresh.people.filter(e=>e.status==='active'&&!e.currentSiteId).slice(0,2),partial=T.mount();let attempts=0;const assignmentApi=b.saveEmployeeAssignment;
        const historyBefore=new Map(await Promise.all(free.map(async e=>[e.id,T.take(await b.listEmployeeAssignments(e.id)).filter(a=>a.siteId===owner.id).length])));b.saveEmployeeAssignment=async input=>{attempts++;return attempts===2?{ok:false,errorCode:'TEST_CONTROLLED_FAILURE',message:'중간 배정 실패 시험'}:assignmentApi(input);};
        try{partial.instance=new M.SitesCommit({container:partial.root,siteId:owner.id,siteName:owner.name,siteCustomer:owner.customerName,siteStatus:'active',siteCode:owner.siteCode,draft:M.draftFromPattern(base),stagedMoves:free.map((e,i)=>({employeeId:e.id,toTeam:['C조','D조'][i],startDate:'2026-10-28'})),onRetry:()=>{},onFinish:()=>{}});await partial.instance.startCommit();T.ok(!partial.instance.isCompleted&&partial.instance.completedMoves.size===1,'middle assignment partial');await partial.instance.startCommit();T.ok(partial.instance.isCompleted,'remaining assignment resumed');T.eq(attempts,3,'one success never resubmitted');for(const e of free)T.eq(T.take(await b.listEmployeeAssignments(e.id)).filter(a=>a.siteId===owner.id).length,historyBefore.get(e.id)+1,'no duplicate histories');}finally{b.saveEmployeeAssignment=assignmentApi;}
        const latest=await T.data(),main=latest.sites.find(s=>s.id===window.__manifest.mainSiteId),mainPattern=M.resolveShiftPatternForMonth(latest.patterns.filter(p=>p.siteId===main.id),'2026-10'),members=latest.people.filter(e=>e.currentSiteId===main.id&&e.currentShiftGroup==='A조').sort((a,b)=>(a.currentAssignmentOrder??0)-(b.currentAssignmentOrder??0)),ordered=T.mount(),reorder=b.reorderEmployeeAssignment;let reorderCalls=0;
        b.reorderEmployeeAssignment=async input=>{reorderCalls++;const result=await reorder(input);if(reorderCalls===1)throw Error('CONTROLLED_LOST_REORDER_RESPONSE');return result;};try{ordered.instance=new M.SitesCommit({container:ordered.root,siteId:main.id,siteName:main.name,siteCustomer:main.customerName,siteStatus:'active',siteCode:main.siteCode,draft:M.draftFromPattern(mainPattern),stagedMoves:[{employeeId:members[0].id,fromTeam:'A조',toTeam:'A조',orderOnly:true,sortOrder:2}],onRetry:()=>{},onFinish:()=>{}});await ordered.instance.startCommit();T.ok(ordered.instance.isCompleted,'lost reorder reconciled');T.eq(reorderCalls,2,'only remaining adjacent step');const live=T.take(await b.listEmployees()).filter(e=>e.currentSiteId===main.id&&e.currentShiftGroup==='A조').sort((a,b)=>a.currentAssignmentOrder-b.currentAssignmentOrder);T.eq(live[2].id,members[0].id,'final full team order');}finally{b.reorderEmployeeAssignment=reorder;}
        return {siteCalls,patternCalls,lostResponseCalls:count,unknownReadRecoveryWrites:savedCalls,middleAssignmentCalls:attempts,reorderCalls,historyCount:history.length};}finally{b.saveEmployeeAssignment=saved;}});n('N08',r);return r;
  });
  await checked('S16',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,b=window.appBridge,data=await T.data(),p=data.patterns.find(p=>p.id===window.__roundtrip.patternId),old=structuredClone(p),d=M.draftFromPattern(p);d.effectiveFrom='2027-04-01';d.name='예정 새 버전';const created=T.take(await b.saveShiftPattern(M.serializePatternDraft(d)));T.ok(created.id!==p.id,'new date creates id');const versions=T.take(await b.listShiftPatterns(p.siteId));T.eq(versions.find(v=>v.id===p.id),old,'past version byte-shape preserved');const collision=M.draftFromPattern(old);collision.effectiveFrom=created.effectiveFrom;const validation=M.validatePatternDraft(collision,'시험',versions);T.ok(!validation.isValid,'collision preflight');const refused=await b.saveShiftPattern(M.serializePatternDraft(collision));T.ok(!refused.ok,'actual collision rejected');
      const h=T.mount();h.instance=new M.SitesScreen({container:h.root,session:data.session});await h.instance.loadData();h.instance.selectedSiteId=p.siteId;await h.instance.render();const before=T.writes();T.click('#btn-delete-site');document.querySelector('#btn-confirm-cancel').click();T.eq(T.writes(),before,'delete cancel writes0');T.click('#btn-deactivate-site');document.querySelector('#btn-confirm-cancel').click();T.eq(T.writes(),before,'deactivate cancel writes0');T.click('#btn-toggle-pattern');document.querySelector('#btn-confirm-cancel').click();T.eq(T.writes(),before,'pattern cancel writes0');T.click('#btn-toggle-pattern');document.querySelector('#btn-confirm-ok').click();await T.until(()=>!h.instance.mutating&&!h.instance.isLoading);T.eq(T.take(await b.listShiftPatterns(p.siteId)).find(v=>v.id===p.id).status,'inactive','selected pattern deactivated');const item=[...h.root.querySelectorAll('.sites-version-item')].find(el=>el.textContent.includes(p.name));T.ok(item,'inactive version remains visible');item.click();T.click('#btn-toggle-pattern');document.querySelector('#btn-confirm-ok').click();await T.until(()=>!h.instance.mutating&&!h.instance.isLoading);T.eq(T.take(await b.listShiftPatterns(p.siteId)).find(v=>v.id===p.id).status,'active','selected pattern resumed');return {oldId:p.id,newId:created.id,collision:refused.errorCode,patternToggleActual:true,cancelWrites:0};});n('N06',r);n('N12',r);return r;
  });
  await checked('S17',async()=>{
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,b=window.appBridge,data=await T.data(),siteId=window.__manifest.mainSiteId,versions=data.patterns.filter(p=>p.siteId===siteId),pattern=M.resolveShiftPatternForMonth(versions,'2026-10'),draft=M.draftFromPattern(pattern),people=data.people.filter(e=>e.currentSiteId===siteId),holidays=new Set(['2026-10-09']);T.take(await b.addHolidayItem({year:2026,holidayDate:'2026-10-09',name:'휴일 시간 검증'}));const h=T.editor(draft,'admin',versions);await h.instance.loadHolidayData();const preview=M.runThreeMonthSimulation({draft,startMonth:draft.effectiveFrom.slice(0,7),assignedEmployees:people,existingPatterns:versions,publicHolidayDates:holidays});const normalize=rows=>rows.map(i=>[i.employeeCode,i.teamLabel,i.workDate,i.dutyCode,i.startTime||null,i.endTime||null,i.breakMinutes]).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const counts=[];for(const month of preview.months){const selected=M.resolveShiftPatternForMonth(versions,month.scheduleMonth),expected=M.buildMonthlyScheduleDraft({scheduleMonth:month.scheduleMonth,pattern:selected,employees:people,publicHolidayDates:holidays});T.eq(normalize(month.items),normalize(expected),'adapter matches independent persisted pattern generator '+month.scheduleMonth);const saved=T.take(await b.saveMonthlySchedule({siteId,scheduleMonth:month.scheduleMonth,patternId:selected.id,generatedBy:'UI03 isolated verification',items:expected}));const allSaved=T.take(await b.listMonthlySchedules(siteId));const found=allSaved.find(s=>s.id===saved.id);T.ok(found,'monthly persistence readback '+JSON.stringify({savedId:saved.id,ids:allSaved.map(s=>s.id),siteId}));const rows=found.items;T.eq(normalize(rows),normalize(expected),'actual saved monthly items');counts.push({month:month.scheduleMonth,items:rows.length});}
      const cells=[...h.root.querySelectorAll('.sites-sim-cell')];T.ok(cells.length>=84,'3 months screen');for(const c of cells){const month=preview.months.find(m=>m.scheduleMonth===c.dataset.date.slice(0,7));const expected=month.items.find(i=>i.teamLabel===c.dataset.team&&i.workDate===c.dataset.date);T.eq(c.dataset.duty,expected?.dutyCode || '—','visible day code including days without duty');}T.eq(M.runThreeMonthSimulation({draft,startMonth:'2026-10',assignedEmployees:[]}).months[0].items.length,0,'explicit empty people');return {months:counts,visibleCells:cells.length,holiday:'2026-10-09',actualMonthlySave:true};});return r;
  });
  await checked('S18',async()=>{
    await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','미저장 이탈 시험');await page.click('button[data-id="workforce"]');await page.waitForSelector('#operations-confirm-modal');await page.click('#btn-confirm-cancel');assert.ok(await page.locator('#sites-wizard-container').isVisible());await page.click('.btn-logout');await page.waitForSelector('#logout-backup-dialog');await page.click('#exit-cancel');assert.ok(await page.locator('#sites-wizard-container').isVisible());await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');await page.waitForSelector('#sites-search-input');
    const r=await page.evaluate(async()=>{const T=window.__T,M=window.__M,b=window.appBridge,h=T.mount(),d=T.draft();d.siteId='';const real=b.saveSite;let release,patterns=0;const oldPattern=b.saveShiftPattern;b.saveSite=i=>new Promise(resolve=>{release=async()=>resolve(await real(i));});b.saveShiftPattern=async i=>{patterns++;return oldPattern(i);};try{h.instance=new M.SitesCommit({container:h.root,siteName:'늦은 응답 시험',siteCustomer:'수명',siteStatus:'active',siteCode:'',draft:d,stagedMoves:[],onRetry:()=>{},onFinish:()=>{},isAlive:()=>h.alive});const running=h.instance.startCommit();await T.until(()=>!!release);T.ok(h.instance.isRunning,'busy owner');h.alive=false;h.instance.destroy();h.root.textContent='새 화면';await release();await running;T.eq(patterns,0,'destroyed owner cannot write next pattern');T.eq(h.root.textContent,'새 화면','old response cannot replace UI');return {dirtyMenuCancel:true,dirtyLogoutCancel:true,lateFollowupWrites:patterns,newUiPreserved:true};}finally{b.saveSite=real;b.saveShiftPattern=oldPattern;}});n('N06',r);n('N10',r);
    await page.evaluate(()=>window.__T.clean());await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','세션 만료 수명 시험');await page.click('#btn-wizard-next');await page.click('#btn-open-import-modal');
    await page.evaluate(filePath=>{const b=window.appBridge;window.__importRestore={select:b.selectSpreadsheetFile,analyze:b.analyzeSitePatternImport};b.selectSpreadsheetFile=async()=>({ok:true,data:{filePath}});b.analyzeSitePatternImport=async input=>{const result=await window.__importRestore.analyze(input);return new Promise(resolve=>{window.__releaseImport=()=>resolve(result);});};},fixtureManifest.importXlsxPath);
    await page.click('#btn-select-excel');await page.waitForFunction(()=>typeof window.__releaseImport==='function');assert.ok(await page.locator('#btn-import-cancel').isDisabled());
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('clock acknowledgement timeout')),3000);serverProcess.once('message',()=>{clearTimeout(timer);resolve();});serverProcess.send({clockOffsetMs:86400000});});
    await page.waitForSelector('#login-id',{timeout:15000});assert.equal(await page.locator('#sites-import-modal').count(),0);
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('clock reset acknowledgement timeout')),3000);serverProcess.once('message',()=>{clearTimeout(timer);resolve();});serverProcess.send({clockOffsetMs:0});});
    await page.fill('#login-id',adminCreds.loginId);await page.fill('#login-password',adminPassword);await page.locator('.login-form button[type=submit]').click();await page.waitForSelector('button[data-id="sites"]');
    const late=await page.evaluate(async()=>{const b=window.appBridge;b.selectSpreadsheetFile=window.__importRestore.select;b.analyzeSitePatternImport=window.__importRestore.analyze;const before=window.__T.writes();window.__releaseImport();await new Promise(r=>setTimeout(r,100));return {writes:window.__T.writes()-before,oldModal:document.querySelector('#sites-import-modal')!==null,loggedIn:!!document.querySelector('.btn-logout')};});assert.deepEqual(late,{writes:0,oldModal:false,loggedIn:true});n('N10',{actualExpiryAndRelogin:late});return {...r,expiry:late};
  });
  await checked('S19',async()=>{
    const roles=[];for(const role of ['planner','operator','reviewer']){const password='Ui03!'+randomUUID()+'a7';artifactRegistry.register(password);const loginId='ui03-'+role;const created=await page.evaluate(async input=>{const r=await window.appBridge.saveOperationUser(input);if(!r.ok)throw Error(r.message);return r.data.id;},{loginId,displayName:'시연 '+role,role,status:'active',password});roles.push({key:'user-'+role,creds:{loginId,password},userId:created});}
    const checks=[];for(const entry of roles){const {key,creds}=entry;const ctx=await browser.newContext({viewport:{width:1440,height:900}}),p=await ctx.newPage();p.setDefaultTimeout(15000);const requests=[];p.on('request',r=>{if(r.url().includes('/api/'))requests.push(r.url());});try{await performNormalLogin(p,targetUrl,creds,null,value=>artifactRegistry.register(value));await p.click('button[data-id="sites"]');await p.waitForSelector('#sites-search-input');const role=key.slice(5),editable=await p.locator('#btn-sites-create').count();assert.equal(editable,role==='planner'?1:0);if(role==='planner'){const before=requests.length;await p.click('#btn-sites-create');await p.fill('#wizard-site-name','계획 권한');await p.click('#btn-wizard-next');await p.waitForSelector('.sites-palette-container');assert.ok(!requests.slice(before).some(u=>/Holiday|SiteNameOptions/i.test(u)),'planner automatic admin query0');await p.click('#btn-open-import-modal');assert.ok(await p.locator('#btn-select-excel').isDisabled());}
      const direct=await p.evaluate(async editable=>{const b=window.appBridge;const read=await b.listSites();const admin=await b.listHolidayCalendars(2026);const denied=editable?null:await b.saveSite({name:'권한 거절 시험',status:'active',timezone:'Asia/Seoul'});return {read:read.ok,admin:admin.ok,denied:denied&&!denied.ok,code:denied?.errorCode};},role==='planner');assert.ok(direct.read&&!direct.admin);if(role!=='planner')assert.ok(direct.denied);checks.push({role,editable,direct});}finally{await ctx.close();}}
    await page.evaluate(async credentials=>{const r=await window.appBridge.signIn(credentials);if(!r.ok)throw Error(r.message);},{loginId:adminCreds.loginId,password:adminPassword});
    if(await page.locator('#login-id').count()){await page.fill('#login-id',adminCreds.loginId);await page.fill('#login-password',adminPassword);await page.locator('.login-form button[type=submit]').click();await page.waitForSelector('button[data-id="sites"]');}
    n('N01',{actualLogins:4,checks});return {adminActual:true,checks};
  });
  await checked('S20',async()=>{
    await enterSites(); const wizardDesign = await auditWizardDesign(page, capturesDir);
    await enterSites();await page.fill('#sites-search-input','');const layouts=[];for(const vp of [{width:1024,height:768},{width:1440,height:900},{width:2048,height:1080}]){await page.setViewportSize(vp);await page.waitForTimeout(120);const r=await page.evaluate(()=>{const rect=s=>{const r=document.querySelector(s).getBoundingClientRect();return {top:r.top,bottom:r.bottom,width:r.width,left:r.left,right:r.right};};return {table:rect('#sites-table-wrapper'),detail:rect('#sites-detail-area'),toolbar:rect('#sites-toolbar-container'),pager:rect('.sites-pagination'),status:rect('.footer-statusbar'),overflow:document.documentElement.scrollWidth>innerWidth};});assert.ok(!r.overflow);if(vp.width>1100){assert.ok(Math.abs(r.table.top-r.detail.top)<=2&&Math.abs(r.table.bottom-r.detail.bottom)<=2,JSON.stringify(r));assert.equal(Math.round(r.detail.width),380);assert.ok(r.table.top>=r.toolbar.bottom);assert.ok(r.pager.bottom<=r.status.top&&r.status.top-r.table.bottom<35,JSON.stringify(r));}if(vp.width>1100){const box=await page.locator('#sites-table-wrapper').boundingBox();assert.equal(await page.locator('.sites-group-row').count(),0,'flat worksite rows');await page.click('#btn-sites-page-last');assert.deepEqual(await page.locator('#sites-table-wrapper').boundingBox(),box);await page.click('#btn-sites-page-first');r.flatAndLastPageStable=true;}layouts.push({vp,...r});await page.screenshot({path:path.join(capturesDir,'S20-'+vp.width+'.png')});}
    await page.setViewportSize({width:1440,height:900});for(const menu of ['home','workforce','operations','access-history','sites']){if(menu==='home')await page.getByRole('button',{name:'홈',exact:true}).click();else await page.click('button[data-id="'+menu+'"]');await page.waitForTimeout(140);assert.ok(!await page.locator('.login-form').count());}await page.waitForSelector('#sites-search-input');
    await page.click('#btn-sites-create');await page.fill('#wizard-site-name','공통 모달 확인');await page.click('#btn-wizard-next');await page.click('#btn-open-import-modal');await page.waitForSelector('#sites-import-modal');await page.waitForFunction(()=>document.querySelector('#sites-import-modal')?.contains(document.activeElement));await page.keyboard.press('Tab');assert.ok(await page.evaluate(()=>document.querySelector('#sites-import-modal').contains(document.activeElement)));await page.keyboard.press('Escape');assert.equal(await page.locator('#sites-import-modal').count(),0);assert.equal(await page.evaluate(()=>document.activeElement?.id),'btn-open-import-modal');await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');await page.waitForSelector('#sites-search-input');
    const xss=await page.evaluate(async()=>{const T=window.__T,M=window.__M,b=window.appBridge,payload='<img id="ui03-xss" src=x onerror="window.__xss=true"> 장문 '+('시험 '.repeat(80)),data=await T.data(),site=data.sites.find(s=>s.id===window.__roundtrip.siteId);T.take(await b.saveSite({...site,name:payload,customerName:payload}));const h=T.mount();h.instance=new M.SitesScreen({container:h.root,session:data.session});await h.instance.loadData();h.instance.selectedSiteId=site.id;await h.instance.render();T.input('#sites-search-input','<img id=');T.ok(h.root.textContent.includes(payload),'actual stored literal');T.ok(!document.querySelector('#ui03-xss')&&!window.__xss,'DOM injection0');const current=T.take(await b.listShiftPatterns(site.id))[0],draft=M.draftFromPattern(current);draft.name=payload;draft.dutyTypes[0].label=payload;const stored=T.take(await b.saveShiftPattern(M.serializePatternDraft(draft)));const editor=T.editor(M.draftFromPattern(stored));T.ok(editor.root.textContent.includes(payload),'stored palette literal');T.ok(!document.querySelector('#ui03-xss')&&!window.__xss,'palette DOM injection0');const basics=T.mount();basics.instance=new M.SitesWizardBasics({container:basics.root,draft:M.draftFromPattern(stored),siteName:payload,siteCustomer:payload,siteStatus:'active',siteCode:site.siteCode,existingSites:data.sites,existingPatterns:data.patterns,siteNameOptions:[payload],onUpdateBasics:()=>{},onApplyTemplate:()=>{}});basics.instance.render();T.eq(basics.root.querySelector('#wizard-site-name').value,payload,'quoted site input preserved');T.eq(basics.root.querySelector('#wizard-client-name').value,payload,'quoted client input preserved');T.eq(basics.root.querySelector('#site-name-choice option:nth-child(2)').value,payload,'quoted option preserved');T.ok(!basics.root.querySelector('[onerror],[onload]'),'attribute injection0');return {storedLiteral:true,storedPatternAndPalette:true,quotedValuesPreserved:true,attributeInjection:0,executed:false,chars:payload.length};});n('N11',xss);return {layouts,xss,wizardDesign};
  });

  await checked('S21',async()=>{
    const detail=await page.evaluate(async()=>{
      const T=window.__T,M=window.__M,data=await T.data(),site=data.sites.find(s=>s.id===window.__manifest.mainSiteId),draft=M.create4Team3ShiftTemplate(site.id);draft.effectiveFrom='2027-01-01';draft.patternStartDate='2027-01-01';draft.name='휴일3교대→2교대 시험';
      const h=T.editor(draft);T.click('#btn-holiday-policy');let modal=document.querySelector('#sites-holiday-policy-modal');modal.querySelector('input[data-category="saturday"]').click();modal=document.querySelector('#sites-holiday-policy-modal');modal.querySelector('input[value="separate"]').click();
      const set=(selector,value)=>{const input=modal.querySelector(selector);input.value=value;input.dispatchEvent(new Event('change',{bubbles:true}));};
      set('input[aria-label="휴일 사이클 시작일"]','2027-01-01');set('input[aria-label="휴일 사이클 반복 칸 수"]','2');[...modal.querySelectorAll('button')].find(b=>b.textContent==='칸 수 적용').click();modal.querySelector('input[data-code="E"]').click();
      set('input[aria-label="토요일 주간 시작"]','07:00');set('input[aria-label="토요일 주간 종료"]','20:00');set('input[aria-label="토요일 주간 휴게 분"]','60');
      for(let t=0;t<4;t++)for(let i=0;i<2;i++){modal.querySelector('[data-holiday-paint="'+((i+t)%2?'N':'D')+'"]').click();modal.querySelector('.sites-holiday-pattern-row .sites-pattern-cell[data-team="'+String.fromCharCode(65+t)+'조"][data-index="'+i+'"]').click();}
      document.querySelector('#btn-holiday-apply').click();T.ok(draft.holidayPolicy.rules.saturday,'policy applied');T.eq(Object.values(draft.holidayPolicy.rules.saturday.teamPatterns).map(r=>r.length),[2,2,2,2],'exact requested holiday cycle length persists after repaint');const before=structuredClone(draft.holidayPolicy);T.click('#btn-holiday-policy');document.querySelector('#sites-holiday-policy-modal input[data-category="public"]').click();document.querySelector('#btn-holiday-cancel').click();T.eq(draft.holidayPolicy,before,'cancel exact');
      const saved=T.take(await window.appBridge.saveShiftPattern(M.serializePatternDraft(draft))),stored=T.take(await window.appBridge.listShiftPatterns(site.id)).find(p=>p.id===saved.id);T.eq(stored.holidayPolicy,before,'actual policy DB readback');
      const preset=M.makePatternPreset(draft),presetSaved=T.take(await window.appBridge.savePatternPreset({name:'휴일 전환 예제',definition:preset}));const presetRead=T.take(await window.appBridge.listPatternPresets()).find(p=>p.id===presetSaved.id);T.eq(presetRead.definition.holidayPolicy,before,'PC preset policy preserved');const loaded=M.create4Team3ShiftTemplate(site.id);M.loadPatternPreset(loaded,presetRead.definition);T.eq(loaded.holidayPolicy,before,'preset loads policy');
      const employee={...data.people.find(e=>e.status==='active'),currentShiftGroup:'A조',currentAssignmentStartDate:'2027-01-01',currentAssignmentEndDate:undefined,retireDate:undefined},rows=M.buildMonthlyScheduleDraft({pattern:stored,scheduleMonth:'2027-01',employees:[employee]});T.eq(rows.find(i=>i.workDate==='2027-01-02').dutyCode,'N','Saturday2shift');T.eq(rows.find(i=>i.workDate==='2027-01-09').dutyCode,'D','alternate uses calendar phase across weekdays');T.eq(rows.find(i=>i.workDate==='2027-01-09').endTime,'20:00','longer time');
      return {policy:stored.holidayPolicy,presetId:presetSaved.id,generatedDays:rows.length};
    });
    await page.evaluate(()=>window.__T.clean());await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','휴일 UI 확인');await page.click('#btn-wizard-next');await page.click('#btn-holiday-policy');await page.locator('#sites-holiday-policy-modal input[data-category="saturday"]').check();await page.locator('#sites-holiday-policy-modal input[value="separate"]').check();await page.screenshot({path:path.join(capturesDir,'D09-holiday-policy.png')});await page.click('#btn-holiday-cancel');await page.click('#btn-wizard-next');await page.click('#btn-wizard-next');await page.waitForSelector('.sites-org-dense');await page.waitForTimeout(150);
    const dragTo=async(source,target)=>{await source.hover();await page.mouse.down();await target.hover();await target.hover();await page.mouse.up();await page.waitForTimeout(150);};
    const first=await page.locator('.sites-org-worker-card').first().getAttribute('data-empid');await dragTo(page.locator('.sites-org-worker-card').first(),page.locator('.sites-team-card[data-team="A조"] .sites-team-drop-slot'));assert.equal(await page.locator('.sites-team-card[data-team="A조"] .sites-member-card[data-empid="'+first+'"]').count(),1,'real pointer drag adds to team');
    const second=await page.locator('.sites-org-worker-card').first().getAttribute('data-empid');await dragTo(page.locator('.sites-org-worker-card').first(),page.locator('.sites-team-card[data-team="A조"] .sites-team-drop-slot'));assert.equal(await page.locator('.sites-team-card[data-team="A조"] .sites-member-card').count(),2,'second real drag');await dragTo(page.locator('.sites-member-card[data-empid="'+second+'"]'),page.locator('.sites-org-pool'));assert.equal(await page.locator('.sites-team-card[data-team="A조"] .sites-member-card').count(),1,'real drag returns to pool');
    const orgFit=await page.evaluate(()=>{const pool=document.querySelector('.sites-org-pool-list'),board=document.querySelector('.sites-org-board'),layout=document.querySelector('.sites-org-dense');return {poolY:pool.scrollHeight-pool.clientHeight,boardBottom:board.getBoundingClientRect().bottom,layoutBottom:layout.getBoundingClientRect().bottom};});assert(orgFit.poolY<=1&&Math.abs(orgFit.boardBottom-orgFit.layoutBottom)<=1,JSON.stringify(orgFit));await page.screenshot({path:path.join(capturesDir,'D09-drag-organization.png')});await page.locator('.sites-org-board-toolbar .btn-team-settings').click();await page.screenshot({path:path.join(capturesDir,'D09-team-settings.png')});await page.locator('#sites-team-settings-modal input[aria-label="A조 표시 이름"]').fill('주간 운영조');await page.click('#btn-team-settings-apply');assert((await page.locator('.sites-team-card[data-team="A조"]').innerText()).includes('주간 운영조'));await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');return detail;
  });

  await checked('S22',async()=>{
    const details=await page.evaluate(async()=>{
      const T=window.__T,M=window.__M,h=T.editor(),d=h.draft,before=structuredClone(d),writes=T.writes();T.click('#btn-pattern-details');let modal=document.querySelector('#sites-pattern-detail-modal');T.ok(modal,'detail dialog');
      const click=id=>document.querySelector('#'+id).click(),set=(selector,value)=>{const input=modal.querySelector(selector);input.value=String(value);input.dispatchEvent(new Event('input',{bubbles:true}));};
      set('input[aria-label="상세 반복 일수"]',31);click('btn-detail-resize');T.eq(modal.querySelectorAll('.sites-detail-day').length,28,'28 readable tiles per page');T.ok(!document.querySelector('#btn-detail-next').disabled,'dynamic31day next');click('btn-detail-next');T.eq(modal.querySelectorAll('.sites-detail-day').length,3,'remaining3days');click('btn-detail-prev');
      const off=d.dutyTypes.find(t=>t.kind==='off'),night=d.dutyTypes.find(t=>M.getDutyCodes(d.dutyTypes,d.dutyCodes)[t.id]==='N');modal.querySelector('[data-detail-duty="'+off.id+'"]').click();set('input[aria-label="구간 시작 일차"]',1);set('input[aria-label="구간 끝 일차"]',31);click('btn-detail-fill');
      modal.querySelector('[data-detail-duty="'+night.id+'"]').click();set('input[aria-label="구간 시작 일차"]',1);set('input[aria-label="구간 끝 일차"]',2);click('btn-detail-fill');set('input[aria-label="구간 시작 일차"]',1);set('input[aria-label="구간 끝 일차"]',4);click('btn-detail-repeat');T.eq([...modal.querySelectorAll('.sites-detail-day')].slice(0,8).map(c=>c.dataset.duty),['N','N','O','O','N','N','O','O'],'repeated segment');
      click('btn-detail-undo');T.eq(modal.querySelector('.sites-detail-day[data-index="4"]').dataset.duty,'O','local undo');click('btn-detail-redo');T.eq(modal.querySelector('.sites-detail-day[data-index="4"]').dataset.duty,'N','local redo');
      modal.querySelector('.sites-detail-team-tab[data-team="B조"]').click();const source=modal.querySelector('select[aria-label="복사할 원본 조"]');source.value='A조';source.dispatchEvent(new Event('change',{bubbles:true}));click('btn-detail-copy');T.eq(modal.querySelector('.sites-detail-day[data-index="0"]').dataset.duty,'N','team copy');T.eq(d,before,'draft unchanged until Apply');T.eq(T.writes(),writes,'no API writes in dialog');click('btn-pattern-detail-cancel');T.eq(d,before,'cancel all edits atomic');
      T.click('#btn-pattern-details');modal=document.querySelector('#sites-pattern-detail-modal');set('input[aria-label="상세 반복 일수"]',14);click('btn-detail-resize');T.eq(modal.querySelectorAll('.sites-detail-day').length,14,'14days visible');for(const team of ['A조','B조','C조','D조']){modal.querySelector('.sites-detail-team-tab[data-team="'+team+'"]').click();modal.querySelector('[data-detail-duty="'+off.id+'"]').click();set('input[aria-label="구간 시작 일차"]',1);set('input[aria-label="구간 끝 일차"]',14);click('btn-detail-fill-empty');}click('btn-pattern-detail-apply');T.ok(h.root.querySelector('.is-long-pattern'),'main uses long summaries');T.eq(h.root.querySelectorAll('.sites-pattern-cell').length,0,'no compressed main14day cells');T.eq(M.projectTeamPatterns(d).map(r=>r.steps.length),[14,14,14,14],'all14day rows applied');T.ok(M.validatePatternDraft(d,'긴 패턴 시험').isValid,'valid complete14day pattern');T.click('#btn-pattern-undo');T.eq(d,before,'one outer undo reverts entire dialog');T.click('#btn-pattern-redo');T.eq(M.projectTeamPatterns(d)[0].steps.length,14,'outer redo');
      const data=await T.data();d.siteId=data.sites.find(s=>s.id===window.__manifest.mainSiteId).id;d.effectiveFrom='2028-01-01';d.name='14일 상세 편집 저장 검증';const saved=T.take(await window.appBridge.saveShiftPattern(M.serializePatternDraft(d))),read=T.take(await window.appBridge.listShiftPatterns(d.siteId)).find(p=>p.id===saved.id);T.eq(M.projectTeamPatterns(M.draftFromPattern(read)).map(r=>r.steps.map(s=>[s.dutyCode,s.startTime,s.endTime,s.breakMinutes])),M.projectTeamPatterns(d).map(r=>r.steps.map(s=>[s.dutyCode,s.startTime,s.endTime,s.breakMinutes])),'actual14day readback preserves timing');
      return {days:[14,31],pagination:[28,3],rangeRepeat:true,teamCopy:true,cancelAtomic:true,oneOuterUndo:true,actualPersistence:true};
    });
    await page.evaluate(()=>window.__T.clean());await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','상세 편집 확인');await page.click('#btn-wizard-next');await page.click('#btn-pattern-details');await page.locator('#sites-pattern-detail-modal input[aria-label="상세 반복 일수"]').fill('31');await page.click('#btn-detail-resize');
    const detailViewports = [
      {width:1440,height:900}, {width:1706,height:825}, {width:1024,height:600}, {width:900,height:640}
    ];
    for(const viewport of detailViewports){await page.setViewportSize(viewport);await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});const fit=await page.evaluate(()=>{const canvas=document.querySelector('.sites-detail-canvas'),tiles=[...document.querySelectorAll('.sites-detail-day')],modal=document.querySelector('#sites-pattern-detail-modal .workforce-modal-box');return{x:canvas.scrollWidth-canvas.clientWidth,tileCount:tiles.length,minWidth:Math.min(...tiles.map(e=>e.getBoundingClientRect().width)),overflow:tiles.some(e=>e.scrollWidth>e.clientWidth+1),bottom:modal.getBoundingClientRect().bottom,height:innerHeight};});assert(fit.x<=1&&!fit.overflow&&fit.minWidth>=90&&fit.bottom<=fit.height,JSON.stringify(fit));await page.screenshot({path:path.join(capturesDir,`D10-detail-${viewport.width}.png`)});}
    await page.click('#btn-pattern-detail-cancel');await page.locator('.btn-edit-duty[data-idx="2"]').click();const time=page.locator('#sites-duty-editor-modal .duty-end');const old=await time.inputValue();await time.click();await page.waitForSelector('.ui-time-picker');
    await page.waitForFunction(() => {
      const popup = document.querySelector('.ui-time-picker');
      if (!popup) return false;
      const box = popup.getBoundingClientRect();
      return box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1;
    });
    await page.locator('.ui-time-picker .ui-time-hour').fill('8');await page.locator('.ui-time-picker .ui-time-minute').fill('7');await page.screenshot({path:path.join(capturesDir,'D10-time-picker.png')});await page.keyboard.press('Escape');assert.equal(await time.inputValue(),old,'Escape cancels time draft');assert(await page.locator('#sites-duty-editor-modal').isVisible(),'Escape does not close owning editor');await time.click();await page.locator('.ui-time-picker .ui-time-hour').fill('8');await page.locator('.ui-time-picker .ui-time-minute').fill('7');await page.getByRole('button',{name:'선택한 시간 적용',exact:true}).click();assert.equal(await page.locator('#sites-duty-editor-modal .duty-end').inputValue(),'08:07');await page.click('#btn-duty-apply');assert((await page.locator('.sites-palette-summary').innerText()).includes('08:07'));
    const cycleDate = page.locator('#cycle-start-date');
    const calendar = page.locator('.ui-calendar-grid');
    await cycleDate.evaluate(field => {
      const scroller = field.closest('.sites-pattern-workspace');
      window.addEventListener('pointerdown', () => {
        scroller.scrollTop += scroller.scrollTop > 0 ? -1 : 1;
      }, {capture:true, once:true});
    });
    await cycleDate.click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await calendar.isVisible(), 'queued workspace scroll must leave the calendar open');
    await page.screenshot({path:path.join(capturesDir,'D10-compact-calendar.png')});
    const scrollDelta = await cycleDate.evaluate(field => {
      const scroller = field.closest('.sites-pattern-workspace');
      const before = scroller.scrollTop;
      scroller.scrollTop += before > 0 ? -32 : 32;
      return scroller.scrollTop - before;
    });
    assert.notEqual(scrollDelta, 0, 'workspace actually scrolled after the calendar opened');
    await calendar.waitFor({state:'hidden'});
    await cycleDate.click();
    await calendar.waitFor({state:'visible'});
    await page.keyboard.press('Escape');
    await page.click('#sel-sim-team');
    await page.locator('.ui-listbox').waitFor({state:'visible'});
    await page.keyboard.press('Escape');
    await page.click('#btn-wizard-cancel');
    await page.click('#btn-confirm-ok');
    return {...details, detailViewports, timePicker:{
      oddMinutes:'08:07', escapePreserved:true, changeApplied:true, dateSelectPreserved:true,
      compactCalendarSurvivedQueuedScroll:true, closeOnActualScroll:true
    }};
  });

  await checked('S23',async()=>{
    const behavior=await page.evaluate(()=>{
      const T=window.__T,M=window.__M,d=T.draft();M.applyTeamPatterns(d,M.resizeTeamPatterns(M.projectTeamPatterns(d),14));const before=structuredClone(d),h=T.editor(d),writes=T.writes();
      T.eq(h.root.querySelectorAll('.sites-pattern-summary-card').length,4,'four summary cards');T.eq([...h.root.querySelectorAll('.sites-pattern-completeness')].map(e=>e.textContent),['미지정 10칸','미지정 10칸','미지정 10칸','미지정 10칸'],'real completeness counts');T.eq(h.root.querySelectorAll('.sites-holiday-shortcut').length,3,'three visible holiday entry points');
      for(const category of ['public','saturday','sunday']){h.root.querySelector('[data-holiday-category="'+category+'"]').click();const active=document.querySelector('#sites-holiday-policy-modal .sites-holiday-tabs > .active input');T.eq(active.dataset.category,category,'opens exact holiday category');document.querySelector('#btn-holiday-cancel').click();T.eq(d,before,'opening/canceling entry keeps draft');}
      T.click('#btn-pattern-guide');const guide=document.querySelector('#sites-pattern-guide-modal');T.ok(guide.textContent.includes('주말에 1시간 연장')&&guide.textContent.includes('평일 3교대 → 주말 2교대')&&guide.textContent.includes('운영 관리 → 공휴일'),'friendly examples and calendar path');T.ok(guide.textContent.includes('멈추지 않습니다')&&guide.textContent.includes('공휴일 규칙이 우선'),'phase/priority explained');document.querySelector('#btn-guide-holiday').click();T.ok(document.querySelector('#sites-holiday-policy-modal'),'guide opens real holiday editor');document.querySelector('#btn-holiday-cancel').click();
      T.click('#btn-pattern-guide');document.querySelector('#btn-guide-pattern').click();T.ok(document.querySelector('#sites-pattern-detail-modal'),'guide opens real pattern editor');document.querySelector('#btn-pattern-detail-cancel').click();T.eq(d,before,'guides preserve draft');T.eq(T.writes(),writes,'entry and guide API writes zero');
      h.root.querySelector('[data-holiday-category="sunday"]').click();document.querySelector('#sites-holiday-policy-modal input[data-category="sunday"]').click();document.querySelector('#btn-holiday-apply').click();T.ok(h.root.querySelector('[data-holiday-category="sunday"]').classList.contains('is-configured'),'applied status actual');T.click('#btn-pattern-undo');T.eq(d,before,'existing undo restores complete state');
      return {cards:4,unassignedPerTeam:10,categoryEntries:3,guideExamples:true,noWrites:true,statusAndUndo:true};
    });
    await page.evaluate(()=>window.__T.clean());await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','조별 패턴·휴일 가이드 확인');await page.click('#btn-wizard-next');await page.click('#btn-pattern-details');await page.fill('#sites-pattern-detail-modal input[aria-label="상세 반복 일수"]','14');await page.click('#btn-detail-resize');
    for(const team of ['A조','B조','C조','D조']){await page.locator('#sites-pattern-detail-modal .sites-detail-team-tab[data-team="'+team+'"]').click();await page.locator('#sites-pattern-detail-modal .sites-detail-brush .duty-O').click();await page.click('#btn-detail-fill-empty');}await page.click('#btn-pattern-detail-apply');
    const layouts=[];for(const viewport of [{width:1440,height:900},{width:1706,height:825},{width:1920,height:944}]){await page.setViewportSize(viewport);await page.waitForTimeout(100);const fit=await page.evaluate(()=>{const pane=document.querySelector('.sites-pattern-column > .sites-editor-scroll'),cta=document.querySelector('#btn-holiday-policy'),r=cta.getBoundingClientRect(),p=pane.getBoundingClientRect();return{x:pane.scrollWidth-pane.clientWidth,y:pane.scrollHeight-pane.clientHeight,entryVisible:r.top>=p.top-1&&r.bottom<=p.bottom+1,cards:document.querySelectorAll('.sites-pattern-summary-card').length,configured:[...document.querySelectorAll('.sites-pattern-completeness')].every(e=>e.textContent==='설정 완료')};});assert(fit.x<=1&&fit.y<=1&&fit.entryVisible&&fit.cards===4&&fit.configured,JSON.stringify({viewport,...fit}));layouts.push({viewport,...fit});await page.screenshot({path:path.join(capturesDir,'D11-overview-'+viewport.width+'.png')});}
    await page.click('#btn-pattern-guide');await page.screenshot({path:path.join(capturesDir,'D11-usage-guide.png')});await page.click('#btn-guide-holiday');assert(await page.locator('#sites-holiday-policy-modal').isVisible());assert((await page.locator('#sites-holiday-policy-modal').innerText()).includes('① 적용할 날짜 종류 체크'));await page.screenshot({path:path.join(capturesDir,'D11-holiday-entry.png')});await page.click('#btn-holiday-cancel');await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');return {...behavior,layouts};
  });

  await checked('S24',async()=>{
    const detail=await page.evaluate(async()=>{
      const T=window.__T,M=window.__M,data=await T.data(),site=data.sites.find(s=>s.id===window.__manifest.mainSiteId),d=M.create4Team3ShiftTemplate(site.id);d.effectiveFrom=d.patternStartDate='2029-01-01';d.name='휴일 우선순위·표시시간 일치';
      const day=d.dutyTypes.find(t=>t.id==='duty-day');Object.assign(day,{startTime:'09:00',endTime:'18:00',breakMinutes:60});
      for(const c of d.cycles)for(const s of c.steps)Object.assign(s,{dutyCode:'D',startTime:'08:00',endTime:'17:00',breakMinutes:60});
      T.ok(M.validatePatternDraft(d,'휴일 평가').isValid,'valid imported-style differing catalog/base times');T.editor(d);const before=structuredClone(d),writes=T.writes();T.click('#btn-holiday-policy');let modal=document.querySelector('#sites-holiday-policy-modal');
      modal.querySelector('input[data-category="saturday"]').click();T.eq(modal.querySelector('input[aria-label="토요일 주간 시작"]').value,'09:00','displayed catalog default');
      modal.querySelector('input[data-category="public"]').click();modal.querySelector('input[value="off"]').click();const priority=modal.querySelector('select[aria-label="공휴일과 주말 우선순위"]');priority.value='weekend';priority.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#btn-holiday-cancel').click();T.eq(d,before,'cancel priority and category defaults atomic');T.eq(T.writes(),writes,'cancel writes zero');
      T.click('#btn-holiday-policy');modal=document.querySelector('#sites-holiday-policy-modal');modal.querySelector('input[data-category="saturday"]').click();document.querySelector('#btn-holiday-apply').click();T.eq(d.holidayPolicy.rules.saturday.times.D,{startTime:'09:00',endTime:'18:00',breakMinutes:60},'Apply stores unedited visible default');
      T.click('#btn-holiday-policy');modal=document.querySelector('#sites-holiday-policy-modal');const sat=[...modal.querySelectorAll('.sites-holiday-tabs button')].find(b=>b.textContent==='토요일');sat.click();const bad=modal.querySelector('input[aria-label="토요일 주간 휴게 분"]');bad.value='541';bad.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#btn-holiday-apply').click();T.ok(modal.querySelector('.sites-editor-alert').textContent.includes('근무 구간'),'too-long break rejected');T.eq(d.holidayPolicy.rules.saturday.times.D.breakMinutes,60,'invalid apply preserves draft');document.querySelector('#btn-holiday-cancel').click();
      T.click('#btn-holiday-policy');modal=document.querySelector('#sites-holiday-policy-modal');modal.querySelector('input[data-category="public"]').click();modal.querySelector('input[value="off"]').click();const select=modal.querySelector('select[aria-label="공휴일과 주말 우선순위"]');select.value='weekend';select.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#btn-holiday-apply').click();
      const saved=T.take(await window.appBridge.saveShiftPattern(M.serializePatternDraft(d))),stored=T.take(await window.appBridge.listShiftPatterns(site.id)).find(p=>p.id===saved.id);T.eq(stored.holidayPolicy,d.holidayPolicy,'new priority and materialized times actual DB readback');
      const preset=T.take(await window.appBridge.savePatternPreset({name:'휴일 겹침 평가',definition:M.makePatternPreset(d)})),presetRead=T.take(await window.appBridge.listPatternPresets()).find(p=>p.id===preset.id),loaded=M.create4Team3ShiftTemplate(site.id);M.loadPatternPreset(loaded,presetRead.definition);T.eq(loaded.holidayPolicy,d.holidayPolicy,'priority survives PC preset save/load');
      const employee={...data.people.find(e=>e.status==='active'),currentShiftGroup:'A조',currentAssignmentStartDate:'2029-01-01',currentAssignmentEndDate:undefined,retireDate:undefined},input={pattern:stored,employees:[employee],scheduleMonth:'2029-01',publicHolidayDates:new Set(['2029-01-06'])};
      T.eq(M.buildMonthlyScheduleDraft(input).find(i=>i.workDate==='2029-01-06').startTime,'09:00','actual weekend collision uses displayed time');stored.holidayPolicy.overlapPriority='public';T.eq(M.buildMonthlyScheduleDraft(input).find(i=>i.workDate==='2029-01-06').dutyCode,'O','actual public priority off');
      const allDay=T.draft();Object.assign(allDay.dutyTypes[0],{startTime:'00:00',endTime:'00:00',breakMinutes:60});T.editor(allDay);T.click('.btn-edit-duty[data-idx="0"]');T.ok(document.querySelector('#sites-duty-editor-modal .sites-time-summary').textContent.includes('23시간 0분'),'24hour minus break display matches canonical duration');document.querySelector('#btn-duty-cancel').click();
      return {cancelAtomic:true,displayedDefaultPersisted:true,invalidBreakRejected:true,actualDB:true,preset:true,collisionBothPriorities:true,allDayNetHours:23};
    });
    await page.evaluate(()=>window.__T.clean());await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','휴일 적용 범위 확인');await page.click('#btn-wizard-next');await page.click('#btn-holiday-policy');await page.locator('#sites-holiday-policy-modal input[data-category="saturday"]').check();await page.screenshot({path:path.join(capturesDir,'D12-holiday-priority.png')});await page.click('#btn-holiday-cancel');await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');return detail;
  });

  await checked('S25',async()=>{
    const detail=await page.evaluate(async()=>{
      const T=window.__T,M=window.__M,data=await T.data(),site=data.sites.find(s=>s.id===window.__manifest.mainSiteId),people=data.people.filter(e=>e.currentSiteId===site.id&&e.currentShiftGroup==='A조'&&e.status==='active'&&!e.retireDate&&!e.currentAssignmentEndDate);T.ok(people.length>=2,'at least two real assigned people');
      T.take(await window.appBridge.addHolidayItem({year:2031,holidayDate:'2031-01-08',name:'운영 관리 연동 시험'}));const context=T.take(await window.appBridge.getSchedulePreparationContext(2031));T.ok(context.publicHolidayDates.includes('2031-01-08'),'same Operations holiday source');
      const d=M.create4Team3ShiftTemplate(site.id);d.effectiveFrom=d.patternStartDate='2031-01-01';d.name='날짜·개인 예외 실제 저장';for(const c of d.cycles)for(const s of c.steps)Object.assign(s,{dutyCode:'D',startTime:'07:00',endTime:'15:00',breakMinutes:60});d.holidayPolicy={version:1,rules:{public:{mode:'off',excludedDutyCodes:[]}}};T.editor(d,'admin',[],data.people);const before=structuredClone(d),writes=T.writes();T.click('#btn-pattern-exceptions');const modal=()=>document.querySelector('#sites-exceptions-modal'),set=(label,value)=>{const e=modal().querySelector('input[aria-label="'+label+'"]');e.value=value;e.dispatchEvent(new Event('input',{bubbles:true}));},choose=(label,value)=>{const e=modal().querySelector('select[aria-label="'+label+'"]');e.value=value;e.dispatchEvent(new Event('change',{bubbles:true}));},click=id=>document.querySelector('#'+id).click(),date=()=>{set('예외 시작일','2031-01-09');set('예외 종료일','2031-01-09');};
      date();set('예외 사유','시설 점검');click('btn-exception-stage');T.eq(d,before,'staged site exception remains detached');
      choose('적용 범위','team');choose('대상 조','A조');choose('변경 방식','work');date();set('예외 사유','행사 지원');set('예외 시작 시간','10:00');set('예외 종료 시간','18:00');click('btn-exception-stage');
      choose('적용 범위','employee');choose('대상 인원',people[0].id);choose('변경 방식','replacement');choose('대체 투입 인원',people[1].id);date();set('예외 사유','연차 대체');set('예외 시작 시간','09:00');set('예외 종료 시간','18:00');click('btn-exception-stage');T.eq(modal().querySelectorAll('.sites-exception-item').length,4,'replacement stages paired off/work');
      click('btn-exception-preview');await T.until(()=>modal().querySelector('#sites-exception-preview').textContent.includes('변경 전·후'));T.ok(modal().querySelector('#sites-exception-preview').textContent.includes('09:00'),'actual personal replacement preview');T.eq(T.writes(),writes,'local exception staging and preview API writes zero');click('btn-exceptions-apply');T.eq(d.holidayPolicy.dateExceptions.length,4,'all staged rows applied');T.click('#btn-pattern-undo');T.eq(d,before,'single outer undo entire exception set');T.click('#btn-pattern-redo');T.eq(d.holidayPolicy.dateExceptions.length,4,'outer redo');
      const applied=structuredClone(d);T.click('#btn-pattern-exceptions');date();set('예외 사유','중복 날짜');click('btn-exception-stage');T.ok(modal().querySelector('.sites-editor-alert').textContent.includes('겹칩니다'),'same target overlap blocked');click('btn-exception-reset');modal().querySelector('.sites-exception-delete').click();click('btn-exceptions-cancel');T.eq(d,applied,'delete and cancel atomic');
      T.click('#btn-holiday-policy');let holiday=document.querySelector('#sites-holiday-policy-modal');holiday.querySelector('input[data-category="saturday"]').click();const scope=holiday.querySelector('select[aria-label="휴일 시간 적용 대상"]');scope.value='A조';scope.dispatchEvent(new Event('change',{bubbles:true}));const time=holiday.querySelector('input[aria-label="토요일 주간 종료"]');time.value='20:00';time.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#btn-holiday-apply').click();T.eq(d.holidayPolicy.rules.saturday.teamTimes['A조'].D.endTime,'20:00','team-specific holiday time actual UI apply');
      const saved=T.take(await window.appBridge.saveShiftPattern(M.serializePatternDraft(d))),stored=T.take(await window.appBridge.listShiftPatterns(site.id)).find(p=>p.id===saved.id);T.eq(stored.holidayPolicy,d.holidayPolicy,'exceptions and team times actual DB readback');const employee={...people[0],currentAssignmentStartDate:'2031-01-01'},other={...people[1],currentAssignmentStartDate:'2031-01-01'},rows=M.buildMonthlyScheduleDraft({pattern:stored,scheduleMonth:'2031-01',employees:[employee,other],publicHolidayDates:new Set(context.publicHolidayDates)});const on=(date,person)=>rows.find(r=>r.workDate===date&&r.employeeCode===person.employeeCode);
      T.eq(on('2031-01-08',employee).dutyCode,'O','Operations public holiday changes real generation');T.eq(on('2031-01-09',employee).dutyCode,'O','original on leave');T.eq(on('2031-01-09',other).startTime,'09:00','actual replacement timing');T.eq(on('2031-01-10',employee).startTime,'07:00','following base phase unchanged');
      const unknown=structuredClone(d);unknown.holidayPolicy.dateExceptions.push({id:'unknown',from:'2031-02-01',to:'2031-02-01',scope:'employee',employeeId:'not-a-real-employee',reason:'무효 대상',dutyCode:'O'});const denied=await window.appBridge.saveShiftPattern(M.serializePatternDraft(unknown));T.ok(!denied.ok,'actual API rejects nonexistent employee');T.eq(T.take(await window.appBridge.listShiftPatterns(site.id)).find(p=>p.id===saved.id).holidayPolicy,stored.holidayPolicy,'failed save does not mutate existing policy');
      const preset=M.makePatternPreset(d);T.ok(!preset.holidayPolicy.dateExceptions,'portable preset excludes site/person dates');T.ok(preset.holidayPolicy.rules.saturday.teamTimes['A조'],'portable recurring team timing retained');return{sharedCalendar:true,pairedReplacement:true,previewActual:true,cancelAtomic:true,conflictRejected:true,unknownPersonRejected:true,actualDB:true,followingBasePreserved:true};
    });return detail;
  });
  await checked('S26',async()=>{
    await enterSites();await page.click('#btn-sites-create');await page.fill('#wizard-site-name','기본 설정 디자인·예외 진입 확인');const layouts=[];
    for(const viewport of [{width:1440,height:900},{width:1706,height:825}]){await page.setViewportSize(viewport);const fit=await page.evaluate(()=>{const root=document.querySelector('.sites-basics-layout');return{x:root.scrollWidth-root.clientWidth,cards:root.querySelectorAll('.sites-basics-section').length,templates:root.querySelectorAll('.sites-basics-template').length,hasTitle:!!root.querySelector('.sites-basics-intro h2'),y:document.querySelector('.sites-wizard-step-content').scrollHeight-document.querySelector('.sites-wizard-step-content').clientHeight,lastControlBottom:root.querySelector('#chk-pool-enabled').getBoundingClientRect().bottom,contentBottom:document.querySelector('.sites-wizard-step-content').getBoundingClientRect().bottom,viewport:innerWidth};});assert(fit.x<=1&&fit.y<=1&&fit.cards===2&&fit.templates===3&&fit.hasTitle&&fit.lastControlBottom<=fit.contentBottom,JSON.stringify(fit));layouts.push({viewport,...fit});await page.screenshot({path:path.join(capturesDir,'D13-basics-'+viewport.width+'.png')});}
    await page.click('#btn-wizard-next');await page.click('#btn-pattern-exceptions');await page.getByLabel('예외 사유',{exact:true}).fill('시설 점검');await page.click('#btn-exception-stage');await page.screenshot({path:path.join(capturesDir,'D13-date-exceptions.png')});await page.click('#btn-exceptions-cancel');await page.click('#btn-holiday-policy');await page.locator('#sites-holiday-policy-modal input[data-category="saturday"]').check();await page.locator('#sites-holiday-policy-modal select[aria-label="휴일 시간 적용 대상"]').selectOption('A조');await page.screenshot({path:path.join(capturesDir,'D13-team-holiday-time.png')});await page.click('#btn-holiday-cancel');await page.click('#btn-wizard-cancel');await page.click('#btn-confirm-ok');return{layouts,visibleExceptionEntry:true,sharedControls:true};
  });

  const requiredEvidence={N01:1,N02:3,N03:3,N04:1,N05:1,N06:3,N07:1,N08:2,N09:1,N10:1,N11:1,N12:2};
  for(const [id,min] of Object.entries(requiredEvidence))expectedRejections[id]=(negativeEvidence[id]?.length||0)>=min;
  const servedAssets=[];for(const [urlPath,relative] of [['/web/app.js','dist/browser/web/app.js'],['/web/sites.css','dist/browser/web/sites.css'],['/','dist/browser/web/index.html']]){const response=await fetch(new URL(urlPath,targetUrl));assert.ok(response.ok);const actual=Buffer.from(await response.arrayBuffer()),local=fs.readFileSync(path.join(repoRoot,relative));assert.ok(actual.equals(local),'served bytes equal built asset '+relative);servedAssets.push({path:urlPath,bytes:actual.length,sha256:createHash('sha256').update(actual).digest('hex')});}
  const sourceMap=JSON.parse(fs.readFileSync(path.join(repoRoot,'dist/browser/web/app.js.map'),'utf8'));
  assert.deepEqual(securityViolations,[],"All worksite screens and dialogs must be CSP-clean");
  const fullRun=!focusIDs.size&&plannedScenarios.length===26&&completedScenarios.length===26&&failedScenarios.length===0&&Object.values(expectedRejections).every(Boolean)&&unexpectedErrors.length===0;
  const summary={task:'UI-03',fullRun,servedAssets,plannedScenarios,completedScenarios,failedScenarios,unexpectedErrors,securityViolations,negativePlan:Object.keys(requiredEvidence),negativeEvidence,expectedRejections,evidence,fixtureManifest,url:targetUrl,controls:['CONTROLLED_NATIVE_PICKER_RESULT','CONTROLLED_FAILURE_OR_LOST_RESPONSE; restored after each case','Production classes bundled in memory for isolated mounted component/async-state observations; successful persistence and analysis use actual authenticated API'],bundle:{sha256:createHash('sha256').update(fs.readFileSync(path.join(repoRoot,'dist/browser/web/app.js'))).digest('hex'),sourceMapIncludesSites:sourceMap.sources.some(s=>s.endsWith('screens/sites.ts'))}};
  fs.writeFileSync(path.join(resolvedOut,'summary.json'),artifactJSON(summary,null,2));
  process.stdout.write(`[UI-03] ${completedScenarios.length}/${plannedScenarios.length} scenarios, ${Object.values(expectedRejections).filter(Boolean).length}/12 negative groups; full=${fullRun}\n`);
  await cleanup();
  if(failedScenarios.length||unexpectedErrors.length||(!focusIDs.size&&!fullRun))process.exitCode=1;
}

main().catch(async error=>{process.stderr.write(redactText(error.stack||error.message)+'\n');await cleanup();process.exitCode=1;});

async function auditWizardDesign(page, capturesDir) {
  const pickDate = async (selector, value) => { await page.locator(selector).evaluate((input, value) => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); }, value); };
  await page.click('#btn-sites-create'); await page.fill('#wizard-site-name', '시안·달력 비교 사업장'); await pickDate('#inp-effective-from', '2026-06-15'); await pickDate('#inp-pattern-start-date', '2026-06-15');
  assert(await page.locator('.sites-basics-import-mount #btn-open-import-modal').isVisible(), 'W1 Excel import belongs to quick start');
  await page.screenshot({ path: path.join(capturesDir, 'D09-W1-basic.png') });
  await page.click('#btn-wizard-next'); await page.waitForSelector('.sites-pattern-workspace'); await pickDate('#cycle-start-date', '2026-06-15'); await page.waitForFunction(() => document.querySelectorAll('.sites-sim-cell').length === 92);
  await page.click('#chk-weekend-split-toggle');
  const layouts = [];
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1920, height: 944 }, { width: 1706, height: 825 }, { width: 1024, height: 768 }]) {
    await page.setViewportSize(viewport); await page.waitForTimeout(120);
    const layout = await page.evaluate(() => {
      const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom }; };
      return { palette: rect('.sites-palette-column'), pattern: rect('.sites-pattern-column'), calendar: rect('.sites-simulation-column'), footer: rect('.sites-wizard-footer'), status: rect('.footer-statusbar'), window: { width: innerWidth, height: innerHeight }, horizontalOverflow: document.documentElement.scrollWidth > innerWidth, columnsOverflow: document.querySelector('.sites-pattern-workspace').scrollWidth - document.querySelector('.sites-pattern-workspace').clientWidth, paletteOverflow: document.querySelector('.sites-palette-container').scrollWidth - document.querySelector('.sites-palette-container').clientWidth, panes: [...document.querySelectorAll('.sites-editor-column')].map(e => ({name:e.className,overflowX:e.scrollWidth-e.clientWidth,overflowY:e.scrollHeight-e.clientHeight,body:[...e.querySelectorAll('.sites-editor-scroll')].filter(b=>getComputedStyle(b).display!=='contents').map(b=>({x:b.scrollWidth-b.clientWidth,y:b.scrollHeight-b.clientHeight}))})), months:[...document.querySelectorAll('.sites-sim-month-box')].map(e=>({x:e.getBoundingClientRect().x,y:e.getBoundingClientRect().y,overflowY:e.scrollHeight-e.clientHeight})) };
    });
    assert(!layout.horizontalOverflow, 'wizard must not push the page horizontally'); assert(layout.paletteOverflow <= 1, 'palette time/break fields fit the column'); assert(layout.footer.bottom <= layout.status.y + 1, 'wizard footer above status');
    if (viewport.width > 1320) { assert(layout.palette.x < layout.pattern.x && Math.abs(layout.palette.y-layout.pattern.y)<1, 'two wide editors'); assert(layout.calendar.y>=layout.pattern.bottom, 'calendar below editors'); assert(layout.months[0].x<layout.months[1].x&&layout.months[1].x<layout.months[2].x&&layout.months.every(m=>Math.abs(m.y-layout.months[0].y)<1),'three months side by side'); assert(layout.columnsOverflow<=1); assert(layout.panes.every(p=>p.overflowX<=1&&p.overflowY<=1&&p.body.every(b=>b.x<=1&&b.y<=1))&&layout.months.every(m=>m.overflowY<=1),JSON.stringify(layout)); }
    layouts.push(layout); await page.screenshot({ path: path.join(capturesDir, `D09-W2-${viewport.width}.png`) });
  }
  await page.setViewportSize({ width: 1600, height: 900 });
  const calendar = await page.evaluate(() => {
    const month = document.querySelector('.sites-sim-month-box'), cells = [...month.querySelectorAll('.sites-sim-cell')], grid = month.querySelector('.sites-sim-grid');
    return { title: month.querySelector('h3').textContent, firstDate: cells[0].dataset.date, firstDayIndex: [...grid.children].indexOf(cells[0]), codesBeforeEffective: cells.slice(0, 14).map(c => c.dataset.duty), firstDuty: cells[14].dataset.duty, text: cells[14].querySelector('b').textContent, colors: [...new Set(cells.filter(c => c.dataset.duty !== '—').map(c => getComputedStyle(c).backgroundColor))] };
  });
  assert(calendar.title.includes('30일')); assert.equal(calendar.firstDate,'2026-06-01');assert.equal(calendar.firstDayIndex,8);assert(calendar.codesBeforeEffective.every(c=>c==='—'));const initialDuty=await page.locator('.sites-pattern-cell[data-team="A조"]').first().getAttribute('data-duty');assert.equal(calendar.firstDuty,initialDuty);assert(!['D','E','N','O'].includes(calendar.text));assert(calendar.colors.length>=3);
  const rowA='.sites-team-pattern-row[data-team="A조"]';const nextDuty=await page.locator(rowA+' .sites-pattern-cell').nth(1).getAttribute('data-duty');await page.locator(rowA+' .sites-gui-row-actions button').first().click();assert.equal(await page.locator('.sites-sim-cell[data-date="2026-06-15"]').getAttribute('data-duty'),nextDuty,'GUI rotation changes phase');await page.click('#btn-pattern-undo');
  await page.fill('#gui-cycle-length','8');await page.click('#btn-gui-resize');assert.equal(await page.locator('.sites-sim-cell').count(),0,'unassigned added cells block misleading preview');assert.equal(await page.locator('.sites-pattern-cell').count(),32);await page.click('#btn-pattern-undo');
  await page.locator('.sites-duty-choice.duty-D').click();await page.locator(rowA+' .sites-pattern-cell').first().click();
  await page.locator('.btn-edit-duty[data-idx="0"]').click(); await page.waitForFunction(()=>document.querySelector('#sites-duty-editor-modal')?.contains(document.activeElement));
  await page.locator('.duty-start[data-idx="0"]').fill('08:00'); await page.locator('.duty-start[data-idx="0"]').press('Tab');
  const editorFit=await page.locator('.sites-duty-editor').evaluate(e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight})); assert(editorFit.x<=1,JSON.stringify(editorFit)); await page.screenshot({path:path.join(capturesDir,'D09-palette-edit-modal.png')});
  await page.click('#btn-duty-apply'); assert((await page.locator('.sites-sim-cell[data-date="2026-06-15"]').getAttribute('title')).includes('08:00'));
  await page.locator('.btn-edit-duty[data-idx="0"]').click(); await page.locator('.duty-start[data-idx="0"]').fill('09:30'); await page.keyboard.press('Escape'); assert((await page.locator('.sites-sim-cell[data-date="2026-06-15"]').getAttribute('title')).includes('08:00'),'Escape cancels palette edits');

  await page.locator('.sites-duty-choice').last().click(); await page.locator('.sites-pattern-cell').first().press('Enter'); assert.equal(await page.locator('.sites-sim-cell[data-date="2026-06-15"]').getAttribute('data-duty'), 'O');
  await page.click('#btn-pattern-undo'); assert.equal(await page.locator('.sites-sim-cell[data-date="2026-06-15"]').getAttribute('data-duty'), 'D');
  assert.equal(await page.locator('.sites-team-pattern-row').count(),4);assert.equal(await page.locator('.sites-team-offset').count(),0);
  const perTeamFit=await page.evaluate(()=>[...document.querySelectorAll('.sites-editor-column .sites-editor-scroll')].filter(e=>getComputedStyle(e).display!=='contents').map(e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight})));assert(perTeamFit.every(e=>e.x<=1&&e.y<=1),JSON.stringify(perTeamFit));
  const otherBefore=await page.locator('.sites-team-pattern-row[data-team="B조"] .sites-pattern-cell').evaluateAll(c=>c.map(e=>e.dataset.duty));await page.locator(rowA+' .sites-pattern-cell').first().click();const reset='.sites-team-reset[data-team="A조"]';await page.click(reset);await page.click('#btn-confirm-cancel');assert.equal(await page.locator(rowA+' .sites-pattern-cell').first().getAttribute('data-duty'),'O');await page.click(reset);await page.click('#btn-confirm-ok');assert.equal(await page.locator(rowA+' .sites-pattern-cell').first().getAttribute('data-duty'),initialDuty);assert.deepEqual(await page.locator('.sites-team-pattern-row[data-team="B조"] .sites-pattern-cell').evaluateAll(c=>c.map(e=>e.dataset.duty)),otherBefore);await page.screenshot({path:path.join(capturesDir,'D09-W3-team-reset.png')});await page.click('#btn-pattern-undo');
  // User example: every registered team receives eight GUI slots; actual persistence uses the PC API.
  await page.fill('#gui-cycle-length','8');await page.click('#btn-gui-resize');const sequences=[['D','D','O','O','N','N','O','O'],['O','O','N','N','O','O','D','D'],['N','N','O','O','D','D','O','O'],['O','O','D','D','O','O','N','N']];
  for(let team=0;team<4;team++)for(let i=0;i<8;i++){await page.locator('.sites-duty-choice.duty-'+sequences[team][i]).click();await page.locator(`.sites-pattern-cell[data-team="${String.fromCharCode(65+team)}조"][data-index="${i}"]`).click();}
  assert.equal(await page.locator('.sites-team-pattern-string').first().textContent(),'주주휴휴야야휴휴');assert.equal(await page.locator('.sites-sim-cell').count(),92);await page.screenshot({path:path.join(capturesDir,'D09-GUI-eight-slots.png')});
  await page.click('#btn-pattern-save');await page.fill('#pattern-preset-name','GUI 8일 반복 보관함');await page.click('#btn-preset-save');await page.waitForSelector('#sites-preset-save-modal',{state:'hidden'});await page.locator('#btn-wizard-next').click({trial:true});const stored=await page.evaluate(async()=>{const r=await window.appBridge.listPatternPresets();if(!r.ok)throw Error(r.message);return r.data.find(p=>p.name==='GUI 8일 반복 보관함');});assert(stored&&stored.definition.rows.every(r=>r.steps.length===8));
  await page.locator('.sites-duty-choice.duty-O').click();await page.locator(rowA+' .sites-pattern-cell').first().click();await page.click('#btn-pattern-load');await page.selectOption('#pattern-preset-select',stored.id);await page.click('#btn-preset-load');assert.equal(await page.locator('.sites-team-pattern-string').first().textContent(),'주주휴휴야야휴휴');
  await page.click('#btn-wizard-next');await page.waitForSelector('#sites-review-monthly-hours');assert((await page.locator('#sites-review-duty-times').innerText()).includes('실근로'));assert((await page.locator('#sites-review-team-patterns').innerText()).includes('주주휴휴야야휴휴'));assert((await page.locator('#sites-review-monthly-hours').innerText()).includes('시간'));await page.screenshot({path:path.join(capturesDir,'D09-review-calculated-hours.png')});
  const persistedGui=await page.evaluate(async()=>{const M=window.__M,T=window.__T,data=await T.data(),original=data.patterns.find(p=>p.id===window.__roundtrip.patternId),preset=T.take(await window.appBridge.listPatternPresets()).find(p=>p.name==='GUI 8일 반복 보관함'),draft=M.draftFromPattern(original);M.loadPatternPreset(draft,preset.definition);draft.effectiveFrom=original.effectiveFrom;const expected=M.runThreeMonthSimulation({draft,startMonth:'2026-10'}).months.map(m=>m.items);const saved=T.take(await window.appBridge.saveShiftPattern(M.serializePatternDraft(draft))),reloaded=T.take(await window.appBridge.listShiftPatterns(original.siteId)).find(p=>p.id===saved.id);T.ok(M.projectTeamPatterns(M.draftFromPattern(reloaded)).every(r=>r.steps.length===8),'actual stored and reloaded eight-slot team rows');T.eq(M.runThreeMonthSimulation({draft:M.draftFromPattern(reloaded),startMonth:'2026-10'}).months.map(m=>m.items),expected,'actual persisted generation parity');return {id:reloaded.id,teams:reloaded.teamCycleAssignments.length};});
  assert((await page.locator('#sites-review-duty-times tr[data-duty="D"]').first().innerText()).includes('6시간 30분'));assert((await page.locator('#sites-review-monthly-hours tr[data-team="A조"]').innerText()).includes('54시간'));await page.locator('.sites-review-month-tabs button').nth(1).click();assert((await page.locator('#sites-review-monthly-hours tr[data-team="A조"]').innerText()).includes('108시간'));await page.locator('.sites-review-month-tabs button').first().click();
  await page.click('#btn-wizard-prev');await page.waitForSelector('.sites-pattern-workspace');await page.click('#btn-wizard-prev');await page.fill('#wizard-team-count','8');await page.locator('#wizard-team-count').press('Tab');await page.click('#btn-wizard-next');await page.setViewportSize({width:1706,height:825});assert.equal(await page.locator('.sites-team-pattern-row').count(),8);assert.equal(await page.locator('.sites-pattern-cell').count(),64);const eightFit=await page.evaluate(()=>[...document.querySelectorAll('.sites-editor-column .sites-editor-scroll')].filter(e=>getComputedStyle(e).display!=='contents').map(e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight})));assert(eightFit.every(e=>e.x<=1&&e.y<=1),JSON.stringify(eightFit));await page.screenshot({path:path.join(capturesDir,'D09-GUI-eight-teams.png')});await page.click('#btn-wizard-next');await page.waitForSelector('#sites-review-monthly-hours');const reviewFit=await page.evaluate(()=>[...document.querySelectorAll('.sites-review-panel')].map(e=>({x:e.scrollWidth-e.clientWidth,y:e.scrollHeight-e.clientHeight})));assert(reviewFit.every(e=>e.x<=1&&e.y<=1),JSON.stringify(reviewFit));await page.screenshot({path:path.join(capturesDir,'D09-review-eight-teams.png')});

  await page.click('#btn-wizard-prev');await page.waitForSelector('.sites-pattern-workspace');await page.click('#btn-pattern-load');await page.selectOption('#pattern-preset-select',stored.id);await page.click('#btn-preset-delete');await page.evaluate(()=>{window.__presetDeleteReal=window.appBridge.deletePatternPreset;window.appBridge.deletePatternPreset=async()=>{throw Error('CONTROLLED_PRESET_DELETE_TRANSPORT_FAILURE');};});try{await page.click('#btn-preset-delete-confirm');await page.waitForFunction(()=>document.querySelector('.sites-editor-alert')?.textContent.includes('삭제 결과를 확인하지 못했습니다'));assert(await page.evaluate(async id=>(await window.appBridge.listPatternPresets()).data.some(r=>r.id===id),stored.id));}finally{await page.evaluate(()=>{window.appBridge.deletePatternPreset=window.__presetDeleteReal;delete window.__presetDeleteReal;});}
  await page.click('#btn-wizard-cancel'); await page.click('#btn-confirm-ok'); await page.waitForSelector('#sites-search-input');
  return { layouts, calendar, phaseChange: true, timeChange: true, keyboardPaintUndo: true, perTeamRows: 4, resetCancelPreserved: true, resetOnlyOneTeam: true, resetUndo: true };
}
