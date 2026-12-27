import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sha256, verifyPackage, verifyPackageParallel } from "../verify-windows-package.mjs";

// A practice install owns a sibling data tree. Never reuse the production launcher or its settings.
export function validateInstallChannel(root, config) {
  const testRoot = path.resolve(root) + "-test-data";
  const test = config.channel === "test" || /^ShiftMgmt_V4-Test(?:-|$)/i.test(path.basename(root));
  if (!test) {
    if (config.channel != null && config.channel !== "release") throw new Error("설치 유형을 확인해 주세요.");
    return "release";
  }
  const reject = () => { throw new Error("시험판의 자료 위치가 올바르지 않습니다. 운영 자료를 보호하기 위해 실행을 중단했습니다. 시험판을 별도 폴더에 설치하세요."); };
  if (config.channel !== "test" || path.relative(testRoot, path.resolve(config.dataRoot)) !== "") reject();
  for (const name of ["", "data", "data/shiftmgmt.sqlite", "data/shiftmgmt.sqlite-wal", "data/shiftmgmt.sqlite-shm"]) {
    const file = path.join(testRoot, name);
    const stat = lstatSync(file, {throwIfNoEntry:false});
    if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && stat.nlink !== 1))) reject();
  }
  return "test";
}

export const releaseRepository = "Cnthoth-Plus-Projects/Shiftmgmt_Renewal";
export const latestReleaseUrl = `https://api.github.com/repos/${releaseRepository}/releases/latest`;
const maxZipBytes = 200 * 1024 * 1024;
const versionParts = value => typeof value === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
  ? value.split(".").map(Number).filter(Number.isSafeInteger) : [];

export function isNewerVersion(candidate, current) {
  const a = versionParts(candidate), b = versionParts(current);
  if (a.length !== 3 || b.length !== 3) return false;
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return false;
}

export function selectReleaseUpdate(release, currentVersion) {
  if (!release || release.draft !== false || release.prerelease !== false ||
    typeof release.tag_name !== "string" || !release.tag_name.startsWith("v") ||
    !/^[a-f0-9]{40}$/.test(release.target_commitish ?? "")) return null;
  const version = release.tag_name.slice(1);
  if (!isNewerVersion(version, currentVersion)) return null;
  const name = `ShiftMgmt-${version}-win-x64.zip`;
  const matches = (release.assets ?? []).filter(asset => asset.name === name);
  if (matches.length !== 1) return null;
  const asset = matches[0];
  const url = `https://github.com/${releaseRepository}/releases/download/v${version}/${name}`;
  if (asset.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "") ||
    !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxZipBytes) return null;
  return { version, name, url, bytes: asset.size, sha256: asset.digest.slice(7), sourceCommit: release.target_commitish };
}

const inside = (parent, child) => { const rel = path.relative(parent, child); return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
function noLinks(target) {
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error("업데이트 위치에 링크가 있습니다.");
    if (path.dirname(current) === current) break;
  }
}
function cachePaths(root, dataRoot) {
  root = realpathSync(root);
  const cache = root + "-updates";
  noLinks(cache);
  if (inside(cache, dataRoot) || inside(dataRoot, cache) || path.resolve(dataRoot) === cache) throw new Error("업데이트와 자료 위치가 겹칩니다.");
  return { root, cache, versions: path.join(cache, "versions") };
}
function owner(paths, create = false) {
  if (!existsSync(paths.cache)) { if (!create) return false; mkdirSync(paths.cache); }
  const file = path.join(paths.cache, "owner.json");
  if (!existsSync(file)) {
    if (!create || requireEmptyDirectory(paths.cache) === false) return false;
    writeFileSync(file, JSON.stringify({ schema: 1, installRoot: paths.root }), { flag: "wx" });
  }
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (value.schema !== 1 || value.installRoot !== paths.root) throw new Error("업데이트 보관 위치를 확인할 수 없습니다.");
  return true;
}
// Do not adopt an existing directory containing files that were not created by this updater.
const requireEmptyDirectory = dir => readdirSync(dir).length === 0;
const atomicJson = (file, value) => {
  noLinks(file);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { flag: "wx" });
  try { renameSync(temp, file); } finally { if (existsSync(temp)) rmSync(temp); }
};

export function updateNoticePath(dataRoot) {
  const key = sha256(Buffer.from(path.resolve(dataRoot).toLowerCase()));
  return path.join(os.tmpdir(), `shiftmgmt-update-notice-${key}.json`);
}

export function saveUpdateNotice(file, notice) {
  if (notice) {
    atomicJson(file, notice);
  } else if (existsSync(file)) {
    noLinks(file);
    rmSync(file, { force: true });
  }
}

function packageDescriptor(paths, version, manifestHash, dataRoot, compatibility, verifiedCurrent, onProgress) {
  if (versionParts(version).length !== 3 || !/^[a-f0-9]{64}$/.test(manifestHash ?? "")) return null;
  const root = path.join(paths.versions, version);
  noLinks(root);
  if (!existsSync(root) || sha256(readFileSync(path.join(root, "PACKAGE_MANIFEST.json"))) !== manifestHash) return null;
  // A shortcut can already be running the active package. Only reuse this launch's
  // full check for that exact directory and the very same bytes of its manifest.
  const manifest = verifiedCurrent?.root === root && verifiedCurrent.manifestHash === manifestHash
    ? verifiedCurrent.manifest : verifyPackage(root, { installed: true, onProgress });
  const config = JSON.parse(readFileSync(path.join(root, "installation.json"), "utf8"));
  if (manifest.version !== version || config.version !== version || path.resolve(config.dataRoot) !== path.resolve(dataRoot) ||
    manifest.autoUpdate?.protocolVersion !== 1 || manifest.autoUpdate.dataCompatibility !== compatibility) return null;
  return { root, version, manifestHash, cache: paths.cache, baseRoot: paths.root, sourceCommit: manifest.sourceCommit };
}

function activeInstalledPackage(paths, dataRoot, manifest, expectedVersion, verifiedCurrent) {
  const file = path.join(paths.cache, "active.json");
  if (!owner(paths) || !existsSync(file)) return null;
  noLinks(file);
  const active = JSON.parse(readFileSync(file, "utf8"));
  if (active?.schema !== 1 || !/^[a-f0-9]{40}$/.test(active.sourceCommit ?? "") ||
      !isNewerVersion(active.version, manifest.version) ||
      (expectedVersion !== undefined && active.version !== expectedVersion)) return null;
  const descriptor = packageDescriptor(paths, active.version, active.manifestHash, dataRoot, manifest.autoUpdate.dataCompatibility, verifiedCurrent);
  return descriptor?.sourceCommit === active.sourceCommit ? descriptor : null;
}

// Keep the original installation as the anchor for all cached versions.
export function updateBaseContext(root, config, manifest, verifiedCurrent) {
  const current = { root, config, manifest };
  const versions = path.dirname(root), cache = path.dirname(versions);
  if (path.basename(versions) !== "versions" || path.basename(root) !== manifest.version || !cache.endsWith("-updates")) return current;
  const base = cache.slice(0, -"-updates".length);
  const paths = cachePaths(base, config.dataRoot);
  if (!owner(paths) || paths.cache !== cache) throw new Error("원래 설치 위치를 확인할 수 없습니다.");
  const baseConfig = JSON.parse(readFileSync(path.join(base, "installation.json"), "utf8"));
  const baseManifest = JSON.parse(readFileSync(path.join(base, "PACKAGE_MANIFEST.json"), "utf8"));
  if (baseManifest.version !== baseConfig.version || path.resolve(baseConfig.dataRoot) !== path.resolve(config.dataRoot) ||
      baseManifest.autoUpdate?.dataCompatibility !== manifest.autoUpdate?.dataCompatibility) throw new Error("업데이트의 자료 위치가 다릅니다.");
  return { root: base, config: baseConfig, manifest: baseManifest, verifiedCurrent };
}

export const newRestartId = () => randomUUID();
export function restartFile(id) {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return null;
  return path.join(os.tmpdir(), "shiftmgmt-restart-" + id + ".request");
}

// Only the cooperating launcher consumes its own request and performs normal shutdown.
export async function stopForUpdate(dataRoot, timeoutMs = 20000) {
  const lockPath = path.join(dataRoot, "launcher.lock");
  const owner = JSON.parse(readFileSync(lockPath, "utf8"));
  const file = restartFile(owner.restartId);
  if (!file || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { writeFileSync(file, "", { flag: "wx" }); }
  catch (e) { if (e.code !== "EEXIST") throw e; }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      if (lock.pid !== owner.pid || lock.restartId !== owner.restartId) return false;
    } catch (e) { if (e.code === "ENOENT") return true; throw e; }
    await delay(150);
  }
  if (existsSync(file)) rmSync(file, { force: true });
  return false;
}

export function matchesRunningInstallation({ root, config, manifest, health, verifiedCurrent }) {
  if (!health || typeof health.dataDir !== "string" || !path.isAbsolute(health.dataDir) ||
      path.resolve(health.dataDir) !== path.resolve(config.dataRoot)) return false;
  if (health.version === manifest.version) return true;
  if (manifest.autoUpdate?.protocolVersion !== 1 || !/^[a-f0-9]{64}$/.test(manifest.autoUpdate.dataCompatibility ?? "") ||
      !isNewerVersion(health.version, manifest.version)) return false;
  return activeInstalledPackage(cachePaths(root, config.dataRoot), config.dataRoot, manifest, health.version, verifiedCurrent) !== null;
}

class UpdateConnectionError extends Error {}

async function requestUpdate(fetchImpl, url, options) {
  let response;
  try {
    response = await fetchImpl(url, options);
  } catch (cause) {
    throw new UpdateConnectionError("업데이트 서버에 연결하지 못했습니다.", { cause });
  }
  if (response.status >= 500 || [408, 429].includes(response.status) ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
    throw new UpdateConnectionError("업데이트 서버가 요청을 완료하지 못했습니다.");
  }
  return response;
}

async function readBounded(response, limit, onProgress) {
  if (!response.ok || !response.body) throw new Error("업데이트 자료를 받지 못했습니다.");
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(cause => {
        throw new UpdateConnectionError("업데이트를 받는 중에 연결이 끊겼습니다.", { cause });
      });
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("업데이트 자료 크기가 다릅니다.");
      chunks.push(Buffer.from(value));
      onProgress?.(size, limit);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export function unpackUpdateZip(zip, destination, expectedRoot) {
  const script = String.raw`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive=[IO.Compression.ZipFile]::OpenRead($env:SM_UPDATE_ZIP)
try {
  $seen=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  [long]$total=0
  if ($archive.Entries.Count -gt 20000) { throw 'Too many files' }
  foreach ($entry in $archive.Entries) {
    $name=$entry.FullName.Replace('\','/')
    $member=$name.TrimEnd('/')
    if ($name -match '[\x00-\x1F<>:"|?*]' -or
        -not ($name.StartsWith($env:SM_UPDATE_NAME+'/') -or $name -eq $env:SM_UPDATE_NAME+'/') -or
        -not $seen.Add($member) -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000 -or
        ($entry.ExternalAttributes -band 0x400) -ne 0) { throw 'Unsafe archive member' }
    foreach ($part in $member.Split('/')) {
      if ($part -eq '' -or $part -eq '.' -or $part -eq '..' -or $part.EndsWith('.') -or $part.EndsWith(' ') -or $part -match '^(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$') { throw 'Unsafe archive member' }
    }
    $total += $entry.Length
    if ($total -gt 838860800) { throw 'Archive too large' }
  }
} finally { $archive.Dispose() }
[IO.Compression.ZipFile]::ExtractToDirectory($env:SM_UPDATE_ZIP,$env:SM_UPDATE_DEST)`;
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, SM_UPDATE_ZIP: zip, SM_UPDATE_DEST: destination, SM_UPDATE_NAME: expectedRoot },
    encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 1024 * 1024
  });
  if (result.status !== 0) throw new Error("업데이트 압축 파일 검증에 실패했습니다.");
}

// Keep native-window writes bounded independently of network chunks and file count.
function countProgress(notify, phase) {
  let lastAt = -Infinity;
  return (completed, total) => {
    const now = performance.now();
    if (completed !== total && now - lastAt < 250) return;
    if (completed > 0) lastAt = now;
    notify(phase, { completed, total });
  };
}

export async function resolveInstalledUpdate({ root, config, manifest, verifiedCurrent, log = console.log, onProgress, fetchImpl = fetch, unpack = unpackUpdateZip }) {
  let fallback = null, paths, stage, version, phase = "check";
  const notify = (nextPhase, detail = {}) => {
    phase = nextPhase;
    onProgress?.({ phase, version, ...detail });
  };
  const useFallback = (message, retryable = false) => {
    log(message);
    notify("fallback", { message, retryable });
    return fallback;
  };
  try {
    if (manifest.autoUpdate?.protocolVersion !== 1 || !/^[a-f0-9]{64}$/.test(manifest.autoUpdate.dataCompatibility ?? "")) return null;
    paths = cachePaths(root, config.dataRoot);
    fallback = activeInstalledPackage(paths, config.dataRoot, manifest, undefined, verifiedCurrent);
    const response = await requestUpdate(fetchImpl, latestReleaseUrl, { headers: { "User-Agent": "ShiftMgmt-Update", Accept: "application/vnd.github+json" }, redirect: "error", signal: AbortSignal.timeout(3500) });
    const release = JSON.parse((await readBounded(response, 1024 * 1024)).toString("utf8"));
    const currentVersion = fallback?.version ?? manifest.version;
    if (release?.draft === false && release.prerelease === false && typeof release.tag_name === "string" &&
        release.tag_name.startsWith("v") && isNewerVersion(release.tag_name.slice(1), currentVersion) &&
        !/^[a-f0-9]{40}$/.test(release.target_commitish ?? "")) {
      const tagUrl = `https://api.github.com/repos/${releaseRepository}/commits/${release.tag_name}`;
      const tagResponse = await requestUpdate(fetchImpl, tagUrl, { headers: { "User-Agent": "ShiftMgmt-Update", Accept: "application/vnd.github.sha" }, redirect: "error", signal: AbortSignal.timeout(3500) });
      release.target_commitish = (await readBounded(tagResponse, 128)).toString("utf8").trim();
    }
    const candidate = selectReleaseUpdate(release, currentVersion);
    if (!candidate) return fallback;
    version = candidate.version;
    if (!owner(paths, true)) return useFallback("업데이트 폴더를 사용할 수 없어 기존 버전으로 계속합니다. 관리자에게 업데이트 폴더를 확인해 달라고 알려 주세요.");
    noLinks(paths.versions); mkdirSync(paths.versions, { recursive: true });
    const rejection = path.join(paths.cache, "rejected.json");
    if (existsSync(rejection)) {
      const rejected = JSON.parse(readFileSync(rejection, "utf8"));
      if (rejected.version === candidate.version && rejected.zipHash === candidate.sha256) {
        return useFallback(`이전에 v${version}을 열지 못해 기존 버전으로 계속합니다. 새 수정본이 게시되면 다시 확인합니다.`);
      }
    }
    const destination = path.join(paths.versions, candidate.version);
    if (existsSync(destination)) {
      notify("verify");
      const existingHash = sha256(readFileSync(path.join(destination, "PACKAGE_MANIFEST.json")));
      const existing = packageDescriptor(paths, candidate.version, existingHash, config.dataRoot, manifest.autoUpdate.dataCompatibility, undefined, countProgress(notify, "verify"));
      if (!existing || existing.sourceCommit !== candidate.sourceCommit) throw new Error("업데이트 사본을 확인할 수 없습니다.");
      return { ...existing, zipHash: candidate.sha256, fallback };
    }
    log(`새 버전 ${candidate.version}을 내려받는 중입니다. 자료 폴더는 유지합니다.`);
    const downloadProgress = countProgress(notify, "download");
    downloadProgress(0, candidate.bytes);
    stage = mkdtempSync(path.join(paths.cache, "stage-"));
    const downloaded = await requestUpdate(fetchImpl, candidate.url, { redirect: "follow", signal: AbortSignal.timeout(90_000) });
    if (downloaded.url && (new URL(downloaded.url).protocol !== "https:" || !["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(new URL(downloaded.url).hostname))) throw new Error("업데이트 다운로드 위치가 다릅니다.");
    const bytes = await readBounded(downloaded, candidate.bytes, downloadProgress);
    if (bytes.length !== candidate.bytes) throw new UpdateConnectionError("업데이트 파일을 끝까지 받지 못했습니다.");
    notify("archive-check");
    if (sha256(bytes) !== candidate.sha256) throw new Error("업데이트 파일 해시가 다릅니다.");
    const zip = path.join(stage, "update.zip"), unpacked = path.join(stage, "unpacked"), expectedName = path.basename(candidate.name, ".zip");
    writeFileSync(zip, bytes, { flag: "wx" });
    notify("extract");
    await unpack(zip, unpacked, expectedName);
    notify("verify");
    const packageRoot = path.join(unpacked, expectedName);
    const verifyProgress = countProgress(notify, "verify");
    const first = await verifyPackageParallel(packageRoot, { onProgress: (done,total) => {
      if (done === 1) verifyProgress(0,total);
      verifyProgress(done,total);
    } });
    const next = first.manifest;
    if (next.channel === "test" || next.version !== candidate.version || next.sourceCommit !== candidate.sourceCommit ||
      next.autoUpdate?.protocolVersion !== 1 || next.autoUpdate.dataCompatibility !== manifest.autoUpdate.dataCompatibility ||
      !next.files.some(file => file.path === "scripts/lib/installed-update.mjs") ||
      next.files.some(file => /^(data|imports|exports|backups|src|\.git)\//i.test(file.path) || /(^|\/)bootstrap-credentials\.json$|\.(sqlite|db)(-|$)/i.test(file.path))) throw new Error("자동 적용할 수 없는 업데이트입니다.");
    notify("finalize");
    writeFileSync(path.join(packageRoot, "installation.json"), JSON.stringify({ version: next.version, dataRoot: path.resolve(config.dataRoot) }), { flag: "wx" });
    const installed = await verifyPackageParallel(packageRoot, { installed: true });
    if (installed.manifestHash !== first.manifestHash) throw new Error("설치 중 파일 목록이 변경되었습니다.");
    renameSync(packageRoot, destination);
    // Re-read all files after the move. Reuse only this exact root and the initially checked manifest.
    const moved = await verifyPackageParallel(destination, { installed: true });
    if (moved.manifestHash !== first.manifestHash) throw new Error("이동 후 파일 목록이 변경되었습니다.");
    const descriptor = packageDescriptor(paths, next.version, first.manifestHash, config.dataRoot, manifest.autoUpdate.dataCompatibility, moved);
    if (!descriptor) throw new Error("업데이트 사본 검증에 실패했습니다.");
    return { ...descriptor, zipHash: candidate.sha256, fallback };
  } catch (error) {
    const retryable = error instanceof UpdateConnectionError;
    const reason = phase === "check" && !version ? "최신 버전을 확인하지 못했습니다."
      : phase === "download" ? "새 버전 다운로드를 마치지 못했습니다."
      : phase === "extract" ? "설치 파일의 압축을 풀지 못했습니다."
      : "새 버전의 설치 파일을 확인하거나 준비하지 못했습니다.";
    const nextStep = retryable ? "인터넷 연결을 확인한 뒤 다시 확인해 주세요."
      : "실행 기록을 열어 관리자에게 알려 주세요.";
    return useFallback(`${reason} 기존 버전으로 계속합니다. ${nextStep}`, retryable);
  } finally {
    if (stage && paths && inside(paths.cache, stage) && path.basename(stage).startsWith("stage-")) {
      noLinks(stage); rmSync(stage, { recursive: true, force: true });
    }
  }
}

export function activateInstalledUpdate(update) {
  noLinks(update.cache);
  atomicJson(path.join(update.cache, "active.json"), { schema: 1, version: update.version, manifestHash: update.manifestHash, sourceCommit: update.sourceCommit });
}
export function rejectInstalledUpdate(update) {
  noLinks(update.cache);
  atomicJson(path.join(update.cache, "rejected.json"), { version: update.version, zipHash: update.zipHash, at: new Date().toISOString() });
}

// Run the replacement with its bundled Node. Activation requires a healthy startup;
// a later application failure never triggers a database rollback.
export function runUpdatedLauncher(update, { args = [], log = console.log, timeoutMs = 120_000 } = {}) {
  const forwarded = [];
  for (let index = 0; index < args.length; index++) {
    if (["--no-browser", "--native-exit-prompt", "--native-logout-handoff"].includes(args[index])) forwarded.push(args[index]);
    if (["--progress-file", "--control-file"].includes(args[index]) && path.isAbsolute(args[index + 1] ?? "")) forwarded.push(args[index], args[++index]);
  }
  return new Promise(resolve => {
    let started = false, tail = "", settled = false, killTimer;
    const child = spawn(path.join(update.root, "runtime/node.exe"), [path.join(update.root, "scripts/start-installed.mjs"), "--skip-update", "--update-launch", ...forwarded], {
      cwd: update.root, env: process.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    const abort = () => { if (child.exitCode === null && !child.stdin.destroyed) child.stdin.write("q\n"); };
    process.on("SIGINT", abort); process.on("SIGTERM", abort);
    child.stdin.on("error", () => {});
    process.stdin.pipe(child.stdin);
    const deadline = setTimeout(() => { abort(); killTimer = setTimeout(() => child.kill(), 2000); }, timeoutMs);
    const finish = code => {
      if (settled) return; settled = true;
      clearTimeout(deadline); clearTimeout(killTimer);
      process.stdin.unpipe(child.stdin); process.stdin.pause();
      process.off("SIGINT", abort); process.off("SIGTERM", abort);
      resolve({ started, exitCode: code ?? 1 });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", text => {
      process.stdout.write(text);
      tail = (tail + text).slice(-4096);
      if (!started && tail.includes("프로그램을 끝내려면")) {
        started = true; clearTimeout(deadline);
        try { activateInstalledUpdate(update); } catch { log("새 버전을 실행했습니다. 다음 실행 시 업데이트 기록을 다시 확인합니다."); }
      }
    });
    child.stderr.on("data", bytes => process.stderr.write(bytes));
    child.once("error", () => finish(1));
    child.once("close", finish);
  });
}
