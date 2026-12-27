// 개발 PC에서만 배포물을 만든다. 기존 사용자의 자료는 읽지 않는다.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { copyRuntimeDependencies } from "./lib/runtime-dependencies.mjs";
import { verifyUpgradeContract } from "./lib/upgrade-compatibility.mjs";
import { listPackageFiles, sha256, verifyPackage } from "./verify-windows-package.mjs";

const testBuild = process.argv.includes("--test");
const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const version = readFileSync(path.join(root, "VERSION"), "utf8").trim();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const git = args => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
if (process.platform !== "win32" || process.arch !== "x64" || !/^v24\./.test(process.version)) throw new Error("Windows x64 / Node24에서 패키지를 만들어 주세요.");
if (pkg.version !== version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("판 번호가 일치하지 않습니다.");
if (!testBuild && git(["status", "--porcelain"])) throw new Error("소스와 문서를 먼저 커밋해 주세요. 패키지는 고정된 커밋에서만 만듭니다.");
const output = path.resolve(process.argv[2] ?? path.join(root, "artifacts/releases", `v${version}`));
if (existsSync(output)) throw new Error("이미 있는 배포 폴더는 덮어쓰지 않습니다. 새 출력 경로를 지정해 주세요.");
const npmCli = process.env.npm_execpath;
if (!npmCli?.endsWith(".js")) throw new Error("npm run release:package -- [새 출력 폴더] 로 실행해 주세요.");
const work = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-package-"));
const name = `ShiftMgmt-${version}${testBuild ? "-test" : ""}-win-x64`;
const stage = path.join(work, name);
mkdirSync(stage);
function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw new Error(`${path.basename(command)} 실행 실패: ${(result.stderr || result.stdout || result.error?.message || "").slice(-2500)}`);
  return result.stdout;
}
function copy(from, to = from) {
  const target = path.join(stage, to);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(path.join(root, from), target, { recursive: true, dereference: false, filter: f => !f.endsWith(".map") });
}
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`공식 배포 자료를 받지 못했습니다: ${response.status} ${url}`);
  return await response.text();
}
try {
  console.log("1/5 정식 빌드");
  run(process.execPath, [npmCli, "run", "build"], root, { ...process.env, SHIFTMGMT_DEVELOPMENT_PREVIEW: "0" });
  for (const file of ["VERSION", "package.json", "package-lock.json", "dist/server", "dist/browser", "scripts/start-installed.mjs", "scripts/verify-windows-package.mjs", "scripts/lib/find-chrome.mjs", "scripts/windows-dialog.ps1"]) copy(file);
  copy("build/install.cmd", "INSTALL.cmd");
  copy("scripts/lib/installed-update.mjs");
  copy("src/renderer/assets/brand-logo-clean.png", "dist/assets/brand-logo-clean.png");
  copy("build/start.cmd", "START.cmd");
  copy("build/start.vbs", "START.vbs");
  for (const file of ["scripts/start-window.ps1", "scripts/desktop-launcher.ps1"]) {
    copy(file);
    const scriptPath = path.join(stage, file);
    writeFileSync(scriptPath, "\uFEFF" + readFileSync(scriptPath, "utf8").replace(/^\uFEFF/, ""));
  }
  copy("build/fresh-install.ps1", "scripts/fresh-install.ps1");
  // Windows PowerShell 5.1에서 한글이 깨지지 않게 한다.
  const installScript = path.join(stage, "scripts/fresh-install.ps1");
  writeFileSync(installScript, "\uFEFF" + readFileSync(installScript, "utf8").replace(/^\uFEFF/, ""));
  copy(testBuild ? "build/test-install-guide.txt" : "docs/fresh-install.md", "설치안내.txt");
  copy("release-history");
  const currentNote = JSON.parse(readFileSync(path.join(stage, "release-history", "v" + version, "RELEASE_MANIFEST.json"), "utf8"));
  if (currentNote.version !== version || !currentNote.headline || !currentNote.publishedAt || !currentNote.notes?.length) throw new Error("이번 버전의 패치노트가 필요합니다.");
  if (currentNote.draft && !testBuild) throw new Error("시험판 패치노트를 정식 배포에 사용할 수 없습니다.");
  const releaseMarkdown = [`# ${version} — ${currentNote.headline}`, "", currentNote.summary, "", ...currentNote.notes.map(note => "- " + note), ""].join("\n");
  writeFileSync(path.join(stage, "RELEASE_NOTES.md"), releaseMarkdown);
  console.log("2/5 고정된 실행 의존성 설치(브라우저 다운로드 없음)");
  const deps = path.join(work, "dependencies");
  mkdirSync(deps);
  for (const f of ["package.json", "package-lock.json"]) cpSync(path.join(stage, f), path.join(deps, f));
  run(process.execPath, [npmCli, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], deps, { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" });
  copyRuntimeDependencies(path.join(deps,"node_modules"), stage);
  console.log("3/5 Node 실행 파일·공식 해시·라이선스 확인");
  const nodeBytes = readFileSync(process.execPath);
  const sums = await download(`https://nodejs.org/dist/${process.version}/SHASUMS256.txt`);
  const official = sums.split(/\r?\n/).find(line => /\swin-x64\/node\.exe$/.test(line))?.split(/\s+/)[0];
  if (!official || sha256(nodeBytes) !== official) throw new Error("현재 Node 실행 파일이 공식 Windows x64 배포 해시와 다릅니다.");
  mkdirSync(path.join(stage, "runtime"));
  writeFileSync(path.join(stage, "runtime/node.exe"), nodeBytes);
  mkdirSync(path.join(stage, "licenses"));
  writeFileSync(path.join(stage, "licenses/Node-LICENSE.txt"), await download(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`));
  copy("node_modules/pretendard/dist/LICENSE.txt", "licenses/Pretendard-LICENSE.txt");
  copy("node_modules/material-symbols/LICENSE", "licenses/Material-Symbols-LICENSE.txt");
  const dependencies = listPackageFiles(path.join(stage, "node_modules")).filter(f => f.endsWith("package.json")).flatMap(f => {
    const dep = JSON.parse(readFileSync(path.join(stage, "node_modules", f), "utf8"));
    return dep.name && dep.version ? [{ name: dep.name, version: dep.version, license: dep.license ?? "See package license files", path: `node_modules/${path.posix.dirname(f)}` }] : [];
  });
  writeFileSync(path.join(stage, "licenses/dependencies.json"), JSON.stringify(dependencies, null, 2) + "\n");
  const files = listPackageFiles(stage).map(member => {
    const bytes = readFileSync(path.join(stage, member));
    if (/^(data|imports|exports|backups|src|\.git)\//i.test(member) || /(^|\/)bootstrap-credentials\.json$|\.(sqlite|db)(-|$)/i.test(member)) throw new Error(`자료가 배포물에 포함되어 있습니다: ${member}`);
    return { path: member, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const sourceCommit = git(["rev-parse", "HEAD"]);
  const { migrateDatabase } = createRequire(import.meta.url)(path.join(stage, "dist/server/main/services/sqlite-storage-service.js"));
  const { autoUpdate, fullSchema } = verifyUpgradeContract(migrateDatabase);
  const manifest = { schemaVersion: 1, ...(testBuild ? { channel:"test", buildId:sha256(Buffer.from(JSON.stringify(files))) } : {}), version, platform: "win32", arch: "x64", nodeVersion: process.version, sourceCommit, autoUpdate, files };
  writeFileSync(path.join(stage, "PACKAGE_MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
  verifyPackage(stage);
  if (!testBuild && git(["status", "--porcelain"])) throw new Error("작업 중 소스가 변경되었습니다. 배포물을 만들지 않습니다.");
  console.log(`4/5 ${files.length}개 파일 검사 완료, ZIP 압축`);
  mkdirSync(output, { recursive: true });
  const zipPath = path.join(output, `${name}.zip`);
  run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -LiteralPath $env:SHIFTMGMT_ZIP_SOURCE -DestinationPath $env:SHIFTMGMT_ZIP_DEST -CompressionLevel Optimal"], work, { ...process.env, SHIFTMGMT_ZIP_SOURCE: stage, SHIFTMGMT_ZIP_DEST: zipPath });
  const zipBytes = readFileSync(zipPath);
  const releaseManifest = { ...currentNote, ...(testBuild ? {channel:"test"} : {}), autoUpdate };
  writeFileSync(path.join(output, "RELEASE_MANIFEST.json"), JSON.stringify(releaseManifest, null, 2) + "\n");
  writeFileSync(path.join(output, "RELEASE_NOTES.md"), releaseMarkdown);
  writeFileSync(path.join(output, "SHA256SUMS.txt"), `${sha256(zipBytes)}  ${path.basename(zipPath)}\n`);
  writeFileSync(path.join(output, "BUILD_RECEIPT.json"), JSON.stringify({ version, sourceCommit, ...(testBuild ? { channel:"test", buildId:manifest.buildId } : {}), fullSchema, dataCompatibility: autoUpdate.dataCompatibility, productTree: git(["rev-parse", "HEAD:ShiftMgmt_V4"]), nodeVersion: process.version, nodeSha256: official, lockSha256: sha256(readFileSync(path.join(root, "package-lock.json"))), files: files.length, zip: path.basename(zipPath), zipBytes: zipBytes.length, zipSha256: sha256(zipBytes), builtAt: new Date().toISOString() }, null, 2) + "\n");
  console.log(`5/5 PACKAGE_BUILT ${zipPath}\nSHA256 ${sha256(zipBytes)}`);
} finally {
  const temporaryRoot = path.resolve(os.tmpdir()) + path.sep;
  if (path.resolve(work).startsWith(temporaryRoot) && path.basename(work).startsWith("shiftmgmt-package-")) rmSync(work, { recursive: true, force: true });
}
