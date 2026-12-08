import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const roots: string[] = [];
const verifier = path.resolve("scripts/verify-windows-package.mjs");
const required = ["runtime/node.exe", "START.cmd", "INSTALL.cmd", "scripts/fresh-install.ps1", "scripts/start-installed.mjs", "dist/server/main/server.js", "dist/browser/web/app.js", "licenses/Node-LICENSE.txt", "VERSION", "package.json"];
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fixture = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-package-test-"));
  roots.push(root);
  const files = required.map(member => {
    const full = path.join(root, member);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, member === "VERSION" ? "1.0.0" : member === "package.json" ? JSON.stringify({ version: "1.0.0" }) : "fixture bytes");
    const bytes = readFileSync(full);
    return { path: member, bytes: bytes.length, sha256: hash(bytes) };
  });
  const manifest = { schemaVersion: 1, version: "1.0.0", platform: "win32", arch: "x64", nodeVersion: "v24.19.0", files };
  const save = () => writeFileSync(path.join(root, "PACKAGE_MANIFEST.json"), JSON.stringify(manifest));
  save();
  return { root, manifest, save };
};
const check = (root: string, ...args: string[]) => spawnSync(process.execPath, [verifier, root, ...args], { encoding: "utf8" });
const loadVerifier = () => import(pathToFileURL(verifier).href);
afterEach(() => { for (const root of roots.splice(0)) { if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw Error("unsafe cleanup"); rmSync(root, { recursive: true, force: true }); } });

describe("Windows release package integrity", () => {
  it("accepts a complete package", () => { expect(check(fixture().root).status).toBe(0); });
  it("rejects changed bytes", () => { const { root } = fixture(); writeFileSync(path.join(root, "START.cmd"), "tampered"); expect(check(root).status).toBe(1); });
  it("rejects missing files", () => { const { root } = fixture(); rmSync(path.join(root, "START.cmd")); expect(check(root).status).toBe(1); });
  it("rejects extra private credentials", () => { const { root } = fixture(); writeFileSync(path.join(root, "bootstrap-credentials.json"), "{}"); expect(check(root).status).toBe(1); });
  it("rejects traversal before reading external bytes", () => { const f = fixture(); f.manifest.files[0].path = "../outside"; f.save(); const r = check(f.root); expect(r.status).toBe(1); expect(r.stderr).toContain("경로"); });
  it("rejects case-insensitive duplicate manifest entries", () => { const f = fixture(); f.manifest.files.push({ ...f.manifest.files[0], path: "RUNTIME/NODE.EXE" }); f.save(); expect(check(f.root).status).toBe(1); });
  it("allows only installation metadata in installed mode", () => { const { root } = fixture(); writeFileSync(path.join(root, "installation.json"), "{}"); expect(check(root).status).toBe(1); expect(check(root, "--installed").status).toBe(0); writeFileSync(path.join(root, "extra.txt"), "unknown"); expect(check(root, "--installed").status).toBe(1); });
  it("rejects inconsistent package versions even with valid hashes", () => { const f = fixture(); const file = path.join(f.root, "VERSION"); writeFileSync(file, "9.0.0"); const entry = f.manifest.files.find(x => x.path === "VERSION")!; entry.bytes = 5; entry.sha256 = hash(readFileSync(file)); f.save(); expect(check(f.root).status).toBe(1); });
});

const loadUpdater = () => import(pathToFileURL(path.resolve("scripts/lib/installed-update.mjs")).href);

describe("Installed startup file verification", () => {
  it.each([64, 4 * 1024 * 1024 + 1])("checks every byte of a %i-byte file even when its timestamp is unchanged", async size => {
    const { verifyInstalledPackage } = await loadVerifier();
    const f = fixture(), member = "runtime/resource.bin", file = path.join(f.root, member);
    const contents = Buffer.alloc(size, 42), time = new Date(2026, 0, 1);
    writeFileSync(file, contents);
    utimesSync(file, time, time);
    f.manifest.files.push({ path: member, bytes: size, sha256: hash(contents) });
    f.save();
    const progress = vi.fn();
    const result = await verifyInstalledPackage(f.root, progress);
    expect(result.manifestHash).toBe(hash(readFileSync(path.join(f.root, "PACKAGE_MANIFEST.json"))));
    expect(progress.mock.calls).toEqual(f.manifest.files.map((_, index) => [index + 1, f.manifest.files.length]));
    contents[size - 1] = 43;
    writeFileSync(file, contents);
    utimesSync(file, time, time);
    const failedProgress = vi.fn();
    await expect(verifyInstalledPackage(f.root, failedProgress)).rejects.toThrow(member);
    expect(failedProgress).not.toHaveBeenCalledWith(f.manifest.files.length, f.manifest.files.length);
  });

  it("rejects a directory junction before verifying the files under it", async () => {
    const { verifyInstalledPackage } = await loadVerifier();
    const installed = fixture(), elsewhere = fixture();
    symlinkSync(elsewhere.root, path.join(installed.root, "foreign"), "junction");
    await expect(verifyInstalledPackage(installed.root)).rejects.toThrow("링크");
    expect(check(installed.root, "--installed").status).toBe(1);
  });
});
const compatibility = "c".repeat(64), sourceCommit = "a".repeat(40);
const updateFixture = () => {
  const f = fixture(), dataRoot = f.root + "-data", cache = f.root + "-updates";
  roots.push(dataRoot, cache); mkdirSync(dataRoot);
  writeFileSync(path.join(dataRoot, "preserve.txt"), "existing approved data");
  const manifest = { ...f.manifest, version: "1.0.4", autoUpdate: { protocolVersion: 1, dataCompatibility: compatibility } };
  const config = { version: "1.0.4", dataRoot };
  const archiveBytes = Buffer.from("reviewed fake archive transport");
  const asset = { name: "ShiftMgmt-1.0.5-win-x64.zip", size: archiveBytes.length, digest: "sha256:" + hash(archiveBytes), browser_download_url: "https://github.com/Cnthoth-Plus-Projects/Shiftmgmt_Renewal/releases/download/v1.0.5/ShiftMgmt-1.0.5-win-x64.zip" };
  const release = { tag_name: "v1.0.5", draft: false, prerelease: false, target_commitish: sourceCommit, assets: [asset] };
  const future = fixture();
  const next = { ...future.manifest, version: "1.0.5", sourceCommit, autoUpdate: manifest.autoUpdate, files: [...future.manifest.files] };
  for (const [member, bytes] of [["VERSION", "1.0.5"], ["package.json", JSON.stringify({ version: "1.0.5" })], ["scripts/lib/installed-update.mjs", "reviewed updater source"]]) {
    const full = path.join(future.root, member); mkdirSync(path.dirname(full), { recursive: true }); writeFileSync(full, bytes);
    const value = readFileSync(full), entry = { path: member, bytes: value.length, sha256: hash(value) }, index = next.files.findIndex(x => x.path === member);
    if (index < 0) next.files.push(entry); else next.files[index] = entry;
  }
  const saveNext = () => writeFileSync(path.join(future.root, "PACKAGE_MANIFEST.json"), JSON.stringify(next)); saveNext();
  const unpack = vi.fn(async (_zip: string, destination: string, name: string) => { cpSync(future.root, path.join(destination, name), { recursive: true }); });
  const fetchImpl = vi.fn(async (url: string) => new Response(url.includes("api.github.com") ? JSON.stringify(release) : archiveBytes));
  const input = { root: f.root, config, manifest, fetchImpl, unpack, log: vi.fn(), onProgress: vi.fn() };
  return { ...f, input, dataRoot, cache, archiveBytes, asset, release, future, next, saveNext, unpack, fetchImpl };
};

describe("Installed startup automatic updates", () => {
  it("reports streamed bytes and verified files, then reuses the staged copy without a download", async () => {
    const u = await loadUpdater(), f = updateFixture();
    f.fetchImpl.mockImplementation(async (url: string) => {
      if (url.includes("api.github.com")) return new Response(JSON.stringify(f.release));
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(f.archiveBytes.subarray(0, 7));
          controller.enqueue(f.archiveBytes.subarray(7));
          controller.close();
        }
      }));
    });
    const staged = await u.resolveInstalledUpdate(f.input);
    expect(staged?.version).toBe(f.next.version);
    const events = f.input.onProgress.mock.calls.map(([event]) => event);
    expect([...new Set(events.map(event => event.phase))]).toEqual(["download", "archive-check", "extract", "verify", "finalize"]);
    expect(events.every(event => event.version === f.next.version)).toBe(true);
    expect(events.filter(event => event.phase === "download").map(event => [event.completed, event.total]))
      .toEqual([0, 7, f.asset.size].map(value => [value, f.asset.size]));
    const checked = events.filter(event => event.phase === "verify" && event.total);
    expect(checked[0].completed).toBe(0);
    expect(checked.at(-1)).toMatchObject({ completed: f.next.files.length, total: f.next.files.length });

    f.input.onProgress.mockClear(); f.fetchImpl.mockClear();
    const cached = await u.resolveInstalledUpdate(f.input);
    expect(cached?.root).toBe(staged?.root);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.unpack).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress.mock.calls.every(([event]) => event.phase === "verify")).toBe(true);
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "verify", completed: f.next.files.length }));
    u.activateInstalledUpdate(cached);
    f.input.onProgress.mockClear();
    expect((await u.resolveInstalledUpdate(f.input))?.root).toBe(cached.root);
    expect(f.input.onProgress).not.toHaveBeenCalled();
  });

  it("reports extraction failure, cleans the staging directory and keeps the working data", async () => {
    const u = await loadUpdater(), f = updateFixture();
    f.unpack.mockRejectedValue(new Error("read failure"));
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "fallback", retryable: false, message: expect.stringContaining("압축을 풀지 못했습니다") }));
    expect(f.input.onProgress.mock.calls.some(([event]) => event.phase === "verify")).toBe(false);
    expect(existsSync(path.join(f.cache, "active.json"))).toBe(false);
    expect(readdirSync(f.cache).some(name => name.startsWith("stage-"))).toBe(false);
    expect(readFileSync(path.join(f.dataRoot, "preserve.txt"), "utf8")).toBe("existing approved data");
  });

  it("compares numeric versions and rejects preview, malformed and unsafe integers", async () => {
    const u = await loadUpdater();
    expect(u.isNewerVersion("1.0.10", "1.0.9")).toBe(true);
    for (const version of ["1.0.4", "1.0.3", "1.0.5-beta", "01.0.5", "999999999999999999999.0.0"]) expect(u.isNewerVersion(version, "1.0.4")).toBe(false);
  });

  it.each(["draft", "preview", "repository", "digest", "size", "duplicate", "branch", "downgrade"])("rejects %s release metadata before downloading", async reason => {
    const u = await loadUpdater(), f = updateFixture();
    if (reason === "draft") f.release.draft = true;
    if (reason === "preview") f.release.prerelease = true;
    if (reason === "repository") f.asset.browser_download_url = "https://example.com/arbitrary.zip";
    if (reason === "digest") f.asset.digest = "missing";
    if (reason === "size") f.asset.size = 201 * 1024 * 1024;
    if (reason === "duplicate") f.release.assets.push(f.asset);
    if (reason === "branch") f.release.target_commitish = "main";
    if (reason === "downgrade") f.release.tag_name = "v1.0.3";
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.fetchImpl).toHaveBeenCalledTimes(reason === "branch" ? 2 : 1); expect(f.unpack).not.toHaveBeenCalled(); expect(existsSync(f.cache)).toBe(false);
  });

  it("resolves a published GitHub tag to its immutable commit when a branch is displayed", async () => {
    const u = await loadUpdater(), f = updateFixture();
    f.release.target_commitish = "main";
    f.fetchImpl.mockImplementation(async (url: string) => {
      if (url.endsWith("/commits/v1.0.5")) return new Response(f.next.sourceCommit);
      if (url.includes("api.github.com")) return new Response(JSON.stringify(f.release));
      return new Response(f.archiveBytes);
    });
    expect((await u.resolveInstalledUpdate(f.input))?.version).toBe("1.0.5");
  });

  it("keeps the current executable and data when offline", async () => {
    const u = await loadUpdater(), f = updateFixture(), before = readFileSync(path.join(f.root, "PACKAGE_MANIFEST.json"));
    f.fetchImpl.mockRejectedValue(new Error("offline"));
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.input.onProgress).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: "fallback", retryable: true, message: expect.stringContaining("인터넷 연결") }));
    expect(readFileSync(path.join(f.root, "PACKAGE_MANIFEST.json")).equals(before)).toBe(true);
    expect(readFileSync(path.join(f.dataRoot, "preserve.txt"), "utf8")).toBe("existing approved data");
    expect(existsSync(f.cache)).toBe(false);
  });

  it("rejects download redirects outside official release hosts", async () => {
    const u = await loadUpdater(), f = updateFixture();
    f.fetchImpl.mockImplementation(async (url: string) => {
      if (url.includes("api.github.com")) return new Response(JSON.stringify(f.release));
      const response = new Response(f.archiveBytes); Object.defineProperty(response, "url", { value: "https://example.com/payload.zip" }); return response;
    });
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull(); expect(f.unpack).not.toHaveBeenCalled();
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "fallback", retryable: false }));
  });

  it.each([
    { status: 408, retryable: true },
    { status: 429, retryable: true },
    { status: 503, retryable: true },
    { status: 404, retryable: false }
  ])("reports retry availability for download status $status", async ({ status, retryable }) => {
    const u = await loadUpdater(), f = updateFixture();
    f.fetchImpl.mockImplementation(async (url: string) => url.includes("api.github.com")
      ? new Response(JSON.stringify(f.release))
      : new Response(null, { status }));
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "fallback", retryable }));
    expect(f.unpack).not.toHaveBeenCalled();
    expect(existsSync(path.join(f.cache, "active.json"))).toBe(false);
  });

  it("offers a retry when the download stream breaks and preserves the working files", async () => {
    const u = await loadUpdater(), f = updateFixture();
    f.fetchImpl.mockImplementation(async (url: string) => {
      if (url.includes("api.github.com")) return new Response(JSON.stringify(f.release));
      let sentFirstChunk = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentFirstChunk) {
            sentFirstChunk = true;
            controller.enqueue(f.archiveBytes.subarray(0, 7));
          } else {
            controller.error(new Error("connection reset"));
          }
        }
      }));
    });
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "fallback", retryable: true }));
    expect(f.unpack).not.toHaveBeenCalled();
    expect(readFileSync(path.join(f.dataRoot, "preserve.txt"), "utf8")).toBe("existing approved data");
  });

  it("retains and clears a recent notice within the same data root without writing to that root", async () => {
    const { updateNoticePath, saveUpdateNotice } = await loadUpdater();
    const f = updateFixture(), second = updateFixture();
    const firstNotice = updateNoticePath(f.dataRoot), secondNotice = updateNoticePath(second.dataRoot);
    roots.push(firstNotice, secondNotice);
    expect(path.dirname(firstNotice)).toBe(os.tmpdir());
    expect(firstNotice).not.toBe(secondNotice);
    const notice = { message: "업데이트 서버에 연결하지 못했습니다.", retryable: true };
    saveUpdateNotice(firstNotice, notice);
    expect(JSON.parse(readFileSync(firstNotice, "utf8"))).toEqual(notice);
    const later = { message: "파일 확인 실패", retryable: false };
    saveUpdateNotice(firstNotice, later);
    expect(JSON.parse(readFileSync(firstNotice, "utf8"))).toEqual(later);
    expect(existsSync(secondNotice)).toBe(false);
    expect(readdirSync(f.dataRoot)).toEqual(["preserve.txt"]);
    saveUpdateNotice(firstNotice, null);
    expect(existsSync(firstNotice)).toBe(false);
  });

  it.each(["hash", "short-download", "manifest", "source", "database"])("does not activate a %s mismatch", async reason => {
    const u = await loadUpdater(), f = updateFixture();
    if (reason === "hash") f.asset.digest = "sha256:" + "0".repeat(64);
    if (reason === "short-download") f.asset.size += 1;
    if (reason === "manifest") writeFileSync(path.join(f.future.root, "START.cmd"), "tampered");
    if (reason === "source") { f.next.sourceCommit = "b".repeat(40); f.saveNext(); }
    if (reason === "database") { f.next.autoUpdate = { protocolVersion: 1, dataCompatibility: "d".repeat(64) }; f.saveNext(); }
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.input.onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "fallback", retryable: reason === "short-download", message: expect.stringContaining("기존 버전") }));
    if (reason === "short-download") {
      expect(f.input.onProgress.mock.calls.some(([event]) => event.phase === "archive-check")).toBe(false);
      expect(f.unpack).not.toHaveBeenCalled();
    }
    expect(existsSync(path.join(f.cache, "active.json"))).toBe(false);
    expect(readdirSync(f.cache).some(name => name.startsWith("stage-"))).toBe(false);
    expect(readFileSync(path.join(f.dataRoot, "preserve.txt"), "utf8")).toBe("existing approved data");
  });

  it("stages a verified version without activation, then reuses the healthy version offline", async () => {
    const u = await loadUpdater(), f = updateFixture(), update = await u.resolveInstalledUpdate(f.input);
    expect(update?.version).toBe("1.0.5"); expect(f.unpack).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(f.cache, "active.json"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(update.root, "installation.json"), "utf8"))).toEqual({ version: "1.0.5", dataRoot: f.dataRoot });
    const health = { version: "1.0.5", dataDir: f.dataRoot };
    expect(u.matchesRunningInstallation({ ...f.input, health })).toBe(false);
    u.activateInstalledUpdate(update);
    expect(u.matchesRunningInstallation({ ...f.input, health })).toBe(true);
    expect(u.matchesRunningInstallation({ ...f.input, health: { ...health, version: "1.0.4" } })).toBe(true);
    expect(u.matchesRunningInstallation({ ...f.input, health: { ...health, version: "1.0.6" } })).toBe(false);
    expect(u.matchesRunningInstallation({ ...f.input, health: { ...health, dataDir: f.future.root } })).toBe(false);
    f.fetchImpl.mockRejectedValue(new Error("offline"));
    expect((await u.resolveInstalledUpdate(f.input))?.root).toBe(update.root);
    expect(readFileSync(path.join(f.dataRoot, "preserve.txt"), "utf8")).toBe("existing approved data");
  });

  it("does not retry a version whose startup was rejected", async () => {
    const u = await loadUpdater(), f = updateFixture(), update = await u.resolveInstalledUpdate(f.input);
    u.rejectInstalledUpdate(update); f.fetchImpl.mockClear(); f.input.onProgress.mockClear();
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull(); expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: "fallback", retryable: false, message: expect.stringContaining("새 수정본") }));
    expect(existsSync(path.join(f.cache, "active.json"))).toBe(false);
  });

  it("explains a blocked cache without changing the existing folder or requesting the ZIP", async () => {
    const u = await loadUpdater(), f = updateFixture();
    mkdirSync(f.cache); writeFileSync(path.join(f.cache, "keep.txt"), "keep");
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress).toHaveBeenCalledTimes(1);
    expect(f.input.onProgress).toHaveBeenCalledWith(expect.objectContaining({ phase: "fallback", retryable: false, message: expect.stringContaining("업데이트 폴더") }));
    expect(readdirSync(f.cache)).toEqual(["keep.txt"]);
  });

  it("rejects a corrupted cached package instead of launching it offline", async () => {
    const u = await loadUpdater(), f = updateFixture(), update = await u.resolveInstalledUpdate(f.input);
    u.activateInstalledUpdate(update); writeFileSync(path.join(update.root, "START.cmd"), "corrupted");
    f.fetchImpl.mockRejectedValue(new Error("offline"));
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull();
  });

  it.each(["directory", "manifest"])("rechecks the active package if the verified %s differs", async mismatch => {
    const u = await loadUpdater(), { verifyInstalledPackage } = await loadVerifier();
    const f = updateFixture(), update = await u.resolveInstalledUpdate(f.input);
    const verifiedCurrent = await verifyInstalledPackage(mismatch === "directory" ? f.future.root : update.root);
    const list = path.join(update.root, "PACKAGE_MANIFEST.json");
    if (mismatch === "manifest") writeFileSync(list, Buffer.concat([readFileSync(list), Buffer.from("\n")]));
    u.activateInstalledUpdate({ ...update, manifestHash: hash(readFileSync(list)) });
    writeFileSync(path.join(update.root, "START.cmd"), "fixture byteX");
    f.fetchImpl.mockRejectedValue(new Error("offline"));
    expect(await u.resolveInstalledUpdate({ ...f.input, verifiedCurrent })).toBeNull();
  });

  it("does not reuse a running update recorded against a different commit", async () => {
    const u = await loadUpdater(), f = updateFixture(), update = await u.resolveInstalledUpdate(f.input);
    u.activateInstalledUpdate({ ...update, sourceCommit: "b".repeat(40) });
    const health = { version: "1.0.5", dataDir: f.dataRoot };
    expect(u.matchesRunningInstallation({ ...f.input, health })).toBe(false);
    u.activateInstalledUpdate(update);
    writeFileSync(path.join(update.root, "START.cmd"), "corrupted");
    expect(() => u.matchesRunningInstallation({ ...f.input, health })).toThrow();
  });

  it("does not follow an update cache junction outside the installation", async () => {
    const u = await loadUpdater(), f = updateFixture(), outside = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-update-outside-")); roots.push(outside);
    symlinkSync(outside, f.cache, "junction");
    expect(await u.resolveInstalledUpdate(f.input)).toBeNull(); expect(readdirSync(outside)).toEqual([]);
    rmSync(f.cache); // remove only the junction itself before ordinary owned-directory cleanup
  });

  it("returns an unsuccessful startup when the replacement runtime is absent", async () => {
    const u = await loadUpdater(), f = updateFixture();
    expect((await u.runUpdatedLauncher({ root: path.join(f.root, "missing"), cache: f.cache }, { timeoutMs: 1000, log: vi.fn() })).started).toBe(false);
  });

});

describe("Windows update archive validation", () => {
  const expectedPackage = "ShiftMgmt-1.0.5-win-x64";
  const unsafeMembers = ["../escape.txt", "ShiftMgmt-1.0.5-win-x64/../../escape.txt", "ShiftMgmt-1.0.5-win-x64/dir/../escape.txt", "other-root/file.txt", "ShiftMgmt-1.0.5-win-x64/CON.txt", "ShiftMgmt-1.0.5-win-x64\\..\\..\\escape.txt"];
  let archiveRoot: string;

  beforeAll(() => {
    archiveRoot = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-zip-test-"));
    // Prepare the same inputs in one native process. Each case independently calls the real extractor.
    const entries = unsafeMembers.map(name => ({ name, contents: "unsafe" }));
    entries.push({ name: expectedPackage + "/VERSION", contents: "1.0.5" });
    const script = String.raw`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$entries = ConvertFrom-Json -InputObject $env:SM_TEST_ENTRIES
for ($i = 0; $i -lt $entries.Count; $i++) {
  $file = Join-Path $env:SM_TEST_ARCHIVE_ROOT ($i.ToString() + '.zip')
  $zip = [IO.Compression.ZipFile]::Open($file, 'Create')
  try {
    $writer = New-Object IO.StreamWriter($zip.CreateEntry($entries[$i].name).Open())
    try { $writer.Write($entries[$i].contents) } finally { $writer.Dispose() }
  } finally { $zip.Dispose() }
}`;
    const made = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, SM_TEST_ARCHIVE_ROOT: archiveRoot, SM_TEST_ENTRIES: JSON.stringify(entries) },
      windowsHide: true, encoding: "utf8"
    });
    expect(made.status, made.stderr).toBe(0);
  });

  afterAll(() => {
    if (archiveRoot) rmSync(archiveRoot, { recursive: true, force: true });
  });

  it.each(unsafeMembers.map((member, index) => [member, index] as const))("rejects unsafe archive member %s before extraction", async (_member, index) => {
    const updater = await loadUpdater();
    const zip = path.join(archiveRoot, index + ".zip");
    const destination = path.join(archiveRoot, "rejected-" + index);
    expect(() => updater.unpackUpdateZip(zip, destination, expectedPackage)).toThrow();
    expect(existsSync(destination)).toBe(false);
  });

  it("extracts a valid archive through the actual Windows reader", async () => {
    const updater = await loadUpdater();
    const zip = path.join(archiveRoot, unsafeMembers.length + ".zip");
    const destination = path.join(archiveRoot, "unpacked");
    updater.unpackUpdateZip(zip, destination, expectedPackage);
    expect(readFileSync(path.join(destination, expectedPackage, "VERSION"), "utf8")).toBe("1.0.5");
  });

  it("accepts the backslash entries produced by Windows Compress-Archive", async () => {
    const updater = await loadUpdater();
    const root = mkdtempSync(path.join(os.tmpdir(), "shiftmgmt-compress-test-"));
    roots.push(root);
    const source = path.join(root, expectedPackage);
    const zip = path.join(root, "windows.zip"), dest = path.join(root, "unpacked");
    mkdirSync(source); writeFileSync(path.join(source, "VERSION"), "1.0.5");
    const made = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Compress-Archive -LiteralPath $env:SM_TEST_SOURCE -DestinationPath $env:SM_TEST_ZIP"], { env: { ...process.env, SM_TEST_SOURCE: source, SM_TEST_ZIP: zip }, windowsHide: true, encoding: "utf8" });
    expect(made.status, made.stderr).toBe(0);
    updater.unpackUpdateZip(zip, dest, expectedPackage);
    expect(readFileSync(path.join(dest, expectedPackage, "VERSION"), "utf8")).toBe("1.0.5");
  });
});
