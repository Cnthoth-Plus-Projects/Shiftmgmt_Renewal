import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findChrome } from "./lib/find-chrome.mjs";
import { verifyInstalledPackage } from "./verify-windows-package.mjs";
import { validateInstallChannel, isNewerVersion, matchesRunningInstallation, newRestartId, rejectInstalledUpdate, resolveInstalledUpdate, restartFile, runUpdatedLauncher, saveUpdateNotice, stopForUpdate, updateBaseContext, updateNoticePath } from "./lib/installed-update.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const option = name => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : undefined; };
const progressFile = option("--progress-file"), controlFile = option("--control-file");
const nativeLogoutHandoff = process.argv.includes("--native-logout-handoff") &&
  [progressFile, controlFile].every(file => file && path.isAbsolute(file));
let testInstall = false;
let progress = 0, runningVersion = "", runningUrl = "", controlPoll;
const openingUpdate = process.argv.includes("--update-launch");
const retryUpdate = process.argv.includes("--retry-update");
let updateNotice = "", retryableUpdate = false, updateNoticeFile;
const launchClock = performance.now();
function report(percent, stage, message, status = "loading", extra = {}) {
  if (!progressFile || !path.isAbsolute(progressFile)) return;
  progress = Math.max(progress, percent);
  // Both launchers write to the same window. Reserve the last 20% for the new process.
  const shownPercent = openingUpdate ? 80 + Math.floor(progress / 5) : progress;
  const shownStage = openingUpdate && percent <= 28 && status === "loading" ? "프로그램 여는 중" : stage;
  appendFileSync(progressFile, JSON.stringify({
    percent: shownPercent, stage: shownStage, message, status, elapsedMs: Math.round(performance.now() - launchClock),
    version: runningVersion, testInstall, url: runningUrl, pid: process.pid, updateNoticeFile,
    ...(updateNotice && { updateNotice, retryableUpdate }), ...extra
  }) + "\n");
}

function storeUpdateNotice(notice) {
  if (!updateNoticeFile) return;
  // The startup record is for the Windows window. The application must open even if it cannot write to TEMP.
  try { saveUpdateNotice(updateNoticeFile, notice); } catch (error) { console.warn("업데이트 안내를 기록하지 못했습니다.", error.message); }
}

function showUpdateProgress({ phase, version, completed, total, message, newVersion, retryable = false }) {
  const details = { updatePhase: phase };
  switch (phase) {
    case "download": {
      const divisor = total >= 1_000_000 ? 1_000_000 : total >= 1_000 ? 1_000 : 1;
      const unit = divisor === 1_000_000 ? "MB" : divisor === 1_000 ? "KB" : "바이트";
      const amount = n => (n / divisor).toLocaleString("ko-KR", { maximumFractionDigits: 1 });
      report(40 + Math.floor(15 * completed / total), "새 버전 내려받는 중", `v${version} · ${amount(completed)} / ${amount(total)} ${unit} 받음`, "loading", details);
      break;
    }
    case "archive-check":
      report(56, "받은 파일 확인 중", "내려받은 파일이 GitHub에 게시된 파일과 일치하는지 확인합니다.", "loading", details);
      break;
    case "extract":
      report(58, "압축 푸는 중", `v${version} 프로그램 파일을 임시 폴더에 꺼내고 있습니다.`, "loading", { ...details, indeterminate: true });
      break;
    case "verify":
      if (total) {
        report(62 + Math.floor(11 * completed / total), "설치 파일 확인 중", `총 ${total.toLocaleString("ko-KR")}개 중 ${completed.toLocaleString("ko-KR")}개 확인`, "loading", details);
      } else {
        report(62, "설치 파일 확인 중", "확인할 파일 목록을 읽고 있습니다.", "loading", { ...details, indeterminate: true });
      }
      break;
    case "finalize":
      report(75, "설치 마무리 중", "설치 위치와 파일을 마지막으로 확인하고 있습니다.", "loading", { ...details, indeterminate: true });
      break;
    case "open":
      report(80, newVersion ? "새 버전 여는 중" : "설치된 버전 여는 중", `v${version}에서 기존 업무 자료를 엽니다.`, "loading", details);
      break;
    case "fallback":
      updateNotice = message;
      retryableUpdate = retryable;
      if (updateNoticeFile) storeUpdateNotice({ message, retryable, logDirectory: path.dirname(progressFile) });
      report(progress, "기존 버전으로 열기", message, "loading", details);
      break;
  }
}
let lockPath;
const startedAt = new Date().toISOString();
function liveOwner(dataRoot) {
  let lock;
  try { lock = JSON.parse(readFileSync(path.join(dataRoot, "launcher.lock"), "utf8")); }
  catch { return; }
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) return;
  try { process.kill(lock.pid, 0); } catch { return; }
  return lock;
}

async function findRunningPort(dataRoot, preferredPort, updateContext) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const owner = liveOwner(dataRoot);
    if (!owner) return;
    const port = owner.port ?? preferredPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { redirect: "error", signal: AbortSignal.timeout(500) });
      const health = (await response.json()).data;
      if (response.ok && matchesRunningInstallation({ ...updateContext, health }) &&
          (owner.port === undefined ? health.pid === undefined || health.pid === owner.pid : health.pid === owner.pid)) return { port, health };
    } catch { /* The other launcher may still be preparing its DB. */ }
    await delay(200);
  }
}
let ownsLock = false;
const restartId = newRestartId();
const restartRequest = restartFile(restartId);
const releaseLock = () => { if (ownsLock) { try { unlinkSync(lockPath); } catch { /* 이미 종료됨 */ } ownsLock = false; } };
process.on("exit", releaseLock);

function acquireLock(dataRoot) {
  mkdirSync(dataRoot, { recursive: true });
  lockPath = path.join(dataRoot, "launcher.lock");
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    let alive = true;
    try { process.kill(lock.pid, 0); } catch (e) { if (e.code === "ESRCH") alive = false; }
    if (alive) throw new Error("이 데이터 폴더를 사용하는 실행 창이 이미 열려 있습니다.");
    unlinkSync(lockPath);
  }
  const handle = openSync(lockPath, "wx");
  ownsLock = true;
  writeFileSync(handle, JSON.stringify({ pid: process.pid, restartId, startedAt }));
  closeSync(handle);
}

async function startInstalled() {
  report(5, "프로그램 확인", "설치 파일을 확인하고 있습니다.");
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows 64비트 PC에서 실행해 주세요.");
  let lastProgressAt = performance.now();
  const verified = await verifyInstalledPackage(root, (checked, total) => {
    const percent = 5 + Math.floor(12 * checked / total);
    if (percent > progress && performance.now() - lastProgressAt >= 300) {
      lastProgressAt = performance.now();
      report(percent, "프로그램 확인", `설치 파일 ${total.toLocaleString("ko-KR")}개 중 ${checked.toLocaleString("ko-KR")}개를 확인했습니다.`);
    }
  });
  const { manifest } = verified;
  runningVersion = manifest.version;
  report(18, "설치 확인 완료", "실행 환경과 자료 위치를 확인합니다.");
  if (process.version !== manifest.nodeVersion) throw new Error("포함된 실행 파일로 시작해 주세요(START.cmd).");
  if (!existsSync(path.join(root, "installation.json"))) throw new Error("먼저 INSTALL.cmd로 설치해 주세요.");
  const config = JSON.parse(readFileSync(path.join(root, "installation.json"), "utf8"));
  if (config.version !== manifest.version || typeof config.dataRoot !== "string" || !path.isAbsolute(config.dataRoot)) throw new Error("설치 정보를 확인할 수 없습니다. 설치 안내를 확인해 주세요.");
  const chrome = findChrome();
  if (manifest.channel === "test" && config.channel !== "test") throw new Error("시험판은 전용 자료 폴더로 다시 설치하세요.");
  testInstall = validateInstallChannel(root, config) === "test";
  process.env.SHIFTMGMT_INSTALL_CHANNEL = testInstall ? "test" : "release";
  process.env.SHIFTMGMT_BUILD_ID = String(manifest.buildId ?? manifest.sourceCommit ?? "").slice(0,10);
  report(28, "실행 환경 준비", "Chrome과 실행 포트를 확인합니다.");
  const dataRoot = path.resolve(config.dataRoot);
  if (progressFile && path.isAbsolute(progressFile) && process.argv.includes("--native-exit-prompt")) {
    updateNoticeFile = updateNoticePath(dataRoot);
  }
  let port = Number(process.env.SHIFTMGMT_PORT ?? (testInstall ? "8735" : "8734"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("실행 포트 설정을 확인해 주세요.");
  const updateContext = updateBaseContext(root, config, manifest, verified);
  // Older native windows do not handle the logout handoff. Start the updated
  // window before the user starts work.
  if (updateContext.root !== root && progressFile && controlFile && process.argv.includes("--skip-update") &&
      !nativeLogoutHandoff) {
    const windowSession = newRestartId();
    const sessionDirectory = path.join(os.tmpdir(), "shiftmgmt-start-" + windowSession.replaceAll("-", ""));
    const args = ["-NoLogo", "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File",
      path.join(root, "scripts/desktop-launcher.ps1"), "-InstallRoot", updateContext.root, "-HandoffSession", windowSession];
    if (process.argv.includes("--no-browser")) args.push("-NoBrowser");
    report(36, "새 실행 창 열기", "업데이트된 종료·백업 창을 준비하고 있습니다.");
    // The desktop launcher starts the new window in its own PowerShell process.
    // The previous launcher can finish without closing that window.
    const powershell = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const host = spawn(powershell, args, { windowsHide: true, stdio: "ignore" });
    await new Promise((resolve, reject) => {
      host.once("error", reject);
      host.once("exit", code => {
        if (code === 0) resolve();
        else reject(new Error("업데이트된 실행 창을 열지 못했습니다."));
      });
    });
    const progressPath = path.join(sessionDirectory, "progress.jsonl");
    const deadline = Date.now() + 75000;
    while (Date.now() < deadline) {
      let packet;
      try { packet = JSON.parse(readFileSync(progressPath, "utf8").trimEnd().split("\n").at(-1)); }
      catch { /* The first record or its final line may still be being written. */ }
      if (packet?.status === "error") throw new Error(packet.message);
      if (packet?.status === "ready" || packet?.status === "existing") {
        const owner = await findRunningPort(dataRoot, port, { root, config, manifest });
        if (owner?.health.version === manifest.version && packet.url === `http://127.0.0.1:${owner.port}/`) {
          runningUrl = packet.url;
          report(100, "새 버전 준비 완료", "새 창의 로그아웃 또는 알림 영역에서 백업하고 종료할 수 있습니다.", "existing");
          await new Promise(resolve => process.stdout.write("프로그램을 끝내려면 새 실행 창에서 프로그램 종료를 선택하세요.\n", resolve));
          return;
        }
        break;
      }
      await delay(200);
    }
    if (existsSync(sessionDirectory)) {
      try { writeFileSync(path.join(sessionDirectory, "stop.request"), "stop", { flag: "wx" }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    throw new Error("새 창이 준비되지 않았습니다. 바탕화면 바로가기를 다시 열어 주세요.");
  }
  const checkUpdate = async () => {
    const update = await resolveInstalledUpdate({ ...updateContext, onProgress: showUpdateProgress });
    if (!updateNotice) storeUpdateNotice(null);
    return update;
  };
  let prepared;
  let replacingRunning = false;
  try {
    acquireLock(dataRoot);
  } catch (lockError) {
    if (!progressFile) throw lockError;
    report(32, "실행 중인 창 확인", "먼저 연 프로그램이 준비되는 동안 잠시 기다려 주세요.");
    const running = await findRunningPort(dataRoot, port, updateContext);
    if (!running) {
      if (liveOwner(dataRoot)) throw new Error("먼저 연 교대근무관리 창이 아직 준비 중입니다. 알림 영역에서 실행 상태를 확인해 주세요.");
      acquireLock(dataRoot);
    } else {
      port = running.port;
      runningVersion = running.health.version;
      if (!testInstall && !process.argv.includes("--skip-update")) {
        report(38, retryUpdate ? "업데이트 다시 확인 중" : "업데이트 확인", "GitHub에서 최신 정식 버전을 확인합니다.");
        prepared = await checkUpdate();
        if (prepared && isNewerVersion(prepared.version, runningVersion)) {
          report(78, "새 버전 준비 완료", "실행 중인 프로그램을 정상 종료하고 새 버전을 엽니다.");
          try { replacingRunning = await stopForUpdate(config.dataRoot); }
          catch { console.log("실행 중인 프로그램을 종료하면 새 버전이 적용됩니다."); }
        }
      }
      if (!replacingRunning) {
        runningUrl = `http://127.0.0.1:${port}/`;
        if (!retryUpdate && !process.argv.includes("--no-browser")) {
          const child = spawn(chrome.path, ["--new-window", runningUrl], { detached: true, stdio: "ignore", windowsHide: true });
          child.on("error", () => {}); child.unref();
        }
        const waitingForExit = prepared && isNewerVersion(prepared.version, runningVersion);
        const reconnectMessage = waitingForExit ? "업데이트가 준비됐습니다. 업무를 저장하고 프로그램을 종료한 뒤 바로가기를 열어 주세요."
          : retryUpdate ? "업데이트 확인을 마쳤습니다. 열려 있는 프로그램을 계속 사용하세요." : "열려 있는 프로그램으로 연결합니다.";
        report(100, retryUpdate && !updateNotice ? "업데이트 확인 완료" : "이미 실행 중입니다", reconnectMessage, "existing");
        // Let Node finish closing the health and update requests on Windows.
        return;
      }
    }
  }
  runningVersion = manifest.version;
  if (!ownsLock) acquireLock(dataRoot);
  if (!testInstall && !process.argv.includes("--skip-update")) {
    if (!prepared) report(38, retryUpdate ? "업데이트 다시 확인 중" : "업데이트 확인", "사용 가능한 버전을 확인합니다. 연결되지 않아도 현재 버전으로 시작합니다.");
    let update = prepared ?? await checkUpdate();
    if (update?.root === root) update = null;
    while (update) {
      console.log(`${update.version} 버전으로 시작합니다.`);
      showUpdateProgress({ phase: "open", version: update.version, newVersion: Boolean(update.zipHash) });
      releaseLock();
      const outcome = await runUpdatedLauncher(update, { args: process.argv.slice(2) });
      if (outcome.started) process.exit(outcome.exitCode);
      const message = `v${update.version}을 열지 못해 기존 버전으로 돌아갑니다. 업무를 계속하고 관리자에게 알려 주세요.`;
      console.log(message);
      showUpdateProgress({ phase: "fallback", message });
      try { rejectInstalledUpdate(update); } catch { /* 기존 버전 실행을 우선한다. */ }
      update = update.fallback ?? null;
      if (!update) { console.log("새 버전을 시작하지 못해 기존 버전으로 실행합니다."); acquireLock(dataRoot); }
    }
  }
  // Only the launcher which runs this version consumes its native window commands.
  const prepareExit = async backup => {
    const { prepareApplicationExit } = await import(pathToFileURL(path.join(root, "dist/server/main/services/database-backup-service.js")).href);
    await prepareApplicationExit(dataRoot, backup);
  };
  let controlBusy = false;
  let applicationServer;
  let sessionManager;
  let launcherExitPending = false;
  if (controlFile && path.isAbsolute(controlFile)) controlPoll = setInterval(async () => {
    if (controlBusy || !existsSync(controlFile)) return;
    controlBusy = true;
    try {
      const action = readFileSync(controlFile, "utf8").trim();
      if (!["stop", "backup-and-stop", "stop-after-logout"].includes(action)) return;
      unlinkSync(controlFile);
      if (action === "stop-after-logout") {
        if (!launcherExitPending || sessionManager?.getMapSize()) {
          launcherExitPending = false;
          report(100, "프로그램 종료 확인", "프로그램 종료를 눌러 현재 백업 여부를 선택하세요.", "exit-confirmation-required");
          return;
        }
        launcherExitPending = false;
      } else if (runningUrl) {
        await prepareExit(action === "backup-and-stop");
      } else if (action === "backup-and-stop") {
        throw new Error("자료 준비가 끝난 뒤 다시 시도해 주세요.");
      }
      report(progress, "프로그램 종료 중", "자료 연결을 정리하고 있습니다.", "closing");
      clearInterval(controlPoll);
      if (applicationServer?.listening) applicationServer.emit("request-local-exit");
      else if (process.listenerCount("SIGINT")) process.emit("SIGINT", "SIGINT");
      else process.exit(0);
    } catch {
      report(progress, "백업을 저장하지 못했습니다", "프로그램을 열어 두었습니다. 운영 관리에서 백업 폴더와 디스크 여유 공간을 확인한 뒤 다시 시도해 주세요.", "backup-error");
    } finally { controlBusy = false; }
  }, 250);
  report(62, "자료 준비", "저장된 자료와 프로그램 서비스를 준비합니다.");
  process.chdir(root);
  process.env.NODE_ENV = "production";
  process.env.SHIFTMGMT_INSTALLED_LAUNCH = "1";
  // 정식 실행은 설치 정보의 전용 데이터 위치만 사용한다.
  for (const key of ["DATA_DIR", "DATABASE_PATH", "WATCH_PENDING_DIR", "WATCH_APPROVED_DIR", "SCHEDULE_EXPORT_DIR", "ALLOWANCE_PROPOSAL_EXPORT_DIR", "ALLOWANCE_ATTACHMENT1_EXPORT_DIR", "ALLOWANCE_ATTACHMENT2_EXPORT_DIR", "DATABASE_BACKUP_DIR", "MIGRATION_FILE_PATH"]) delete process.env[key];
  process.env.APP_NAME = "교대근무관리 시스템";
  process.env.SHIFTMGMT_USER_DATA_DIR = dataRoot;
  delete process.env.AUTH_BOOTSTRAP_ADMIN_PASSWORD;
  delete process.env.AUTH_BOOTSTRAP_OPERATOR_PASSWORD;
  delete process.env.AUTH_BOOTSTRAP_REVIEWER_PASSWORD;
  const { startServer } = await import(pathToFileURL(path.join(root, "dist/server/main/server.js")).href);
  const { prepareStartupOperationUsers } = await import(pathToFileURL(path.join(root, "dist/server/main/services/startup-preparation-service.js")).href);
  let onLauncherExitRequested;
  if (nativeLogoutHandoff) {
    const { SessionManager } = await import(pathToFileURL(path.join(root, "dist/server/main/http/session.js")).href);
    sessionManager = new SessionManager();
    onLauncherExitRequested = () => {
      launcherExitPending = true;
      try {
        report(100, "로그아웃 완료", "프로그램 종료를 누르면 교대근무관리 시스템이 닫힙니다.", "awaiting-exit");
      } catch {
        console.warn("로그아웃 상태를 실행 창에 기록하지 못했습니다.");
      }
    };
  }
  const server = startServer({ dataDir: dataRoot, port, version: manifest.version, log: () => {}, sessionManager, onLauncherExitRequested });
  applicationServer = server;
  // Chrome을 열기 전에 초기 계정과 기본 설정을 준비한다.
  prepareStartupOperationUsers();
  await new Promise((resolve, reject) => {
    const onError = error => {
      if (error.code !== "EADDRINUSE") { reject(error); return; }
      report(66, "다른 포트로 연결", "기본 포트를 다른 프로그램이 사용하고 있어 이 PC의 빈 포트로 연결합니다.");
      server.once("error", reject);
      server.listen(0, "127.0.0.1");
    };
    server.once("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      server.off("error", reject);
      resolve();
    });
  });
  port = server.address().port;
  const endpointTemp = lockPath + "." + restartId;
  writeFileSync(endpointTemp, JSON.stringify({ pid: process.pid, startedAt, restartId, port }), { flag: "wx" });
  renameSync(endpointTemp, lockPath);
  server.once("application-exit", () => report(100, "로그아웃 완료", "프로그램을 종료합니다.", "closing"));
  const restartPoll = setInterval(() => {
    if (!existsSync(restartRequest)) return;
    clearInterval(restartPoll);
    unlinkSync(restartRequest);
    report(100, "업데이트로 다시 시작", "새 버전으로 전환합니다.", "restarting");
    process.emit("SIGINT", "SIGINT");
  }, 350);
  restartPoll.unref();
  const url = `http://127.0.0.1:${port}/`;
  runningUrl = url;
  report(82, "연결 확인", "프로그램이 정상적으로 응답하는지 확인합니다.");
  const health = await (await fetch(`${url}api/health`)).json();
  if (!health.ok || health.data.version !== manifest.version || path.resolve(health.data.dataDir) !== dataRoot) throw new Error("실행 상태를 확인하지 못했습니다.");
  console.log(`\n교대근무관리 시스템 ${manifest.version}\n접속: ${url}\n자료 폴더: ${dataRoot}`);
  const bootstrapPath = path.join(dataRoot, "data/bootstrap-credentials.json");
  const bootstrapAvailable = existsSync(bootstrapPath);
  let firstAdminLogin = false;
  if (bootstrapAvailable) {
    try {
      const admin = JSON.parse(readFileSync(bootstrapPath, "utf8")).credentials?.["user-admin"];
      firstAdminLogin = Boolean(admin);
      if (!progressFile && admin) console.log(`\n처음 로그인: ${admin.loginId}\n임시 비밀번호: ${admin.password}\n로그인 후 본인만 아는 비밀번호로 변경해 주세요. 이 정보는 공유하지 마세요.`);
    } catch { /* Keep the service available if the local guidance file cannot be read. */ }
  }
  console.log("\n프로그램을 끝내려면 이 창에서 Q를 입력하고 Enter를 누르세요. 작업 중에는 이 창을 열어 두세요.");
  const input = createInterface({ input: process.stdin });
  let choosingExit = false;
  let finishingExit = false;
  const consoleChoices = "1. 저장 후 닫기  2. 저장 안하고 닫기  3. 취소";
  input.on("line", async line => {
    if (finishingExit) return;
    const choice = line.trim().toLowerCase();
    if (!choosingExit) {
      if (choice !== "q") return;
      if (!process.stdin.isTTY) { input.close(); process.emit("SIGINT", "SIGINT"); return; }
      choosingExit = true;
      console.log("저장된 업무 자료를 백업할까요? " + consoleChoices);
      return;
    }
    if (choice === "3" || choice === "") { choosingExit = false; console.log("종료를 취소했습니다."); return; }
    if (choice !== "1" && choice !== "2") { console.log(consoleChoices); return; }
    finishingExit = true;
    try {
      await prepareExit(choice === "1");
      input.close();
      server.emit("request-local-exit");
    } catch {
      finishingExit = false;
      console.log("백업을 저장하지 못했습니다. 백업 폴더를 확인하고 다시 선택해 주세요. " + consoleChoices);
    }
  });
  const browserOpened = !process.argv.includes("--no-browser");
  if (browserOpened) {
    report(94, "화면 열기", "교대근무관리 화면을 엽니다.");
    const child = spawn(chrome.path, ["--new-window", url], { detached: true, stdio: "ignore", windowsHide: true });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  }
  if (updateContext.root !== root) {
    const refresh = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.join(root, "scripts/desktop-launcher.ps1"), "-InstallRoot", updateContext.root, "-RefreshOnly"],
      { windowsHide: true, stdio: "ignore" });
    refresh.on("error", () => {}); refresh.unref();
  }
  report(100, "준비 완료", "프로그램을 사용할 수 있습니다.", "ready", {
    browserOpened, firstAdminLogin, bootstrapPath: bootstrapAvailable ? bootstrapPath : null
  });
}

try {
  await startInstalled();
} catch (error) {
  try { report(progress, "실행을 완료하지 못했습니다", error.message, "error"); } catch { /* Preserve the original failure. */ }
  console.error(`실행하지 못했습니다. ${error.message}`);
  process.exit(1);
}
