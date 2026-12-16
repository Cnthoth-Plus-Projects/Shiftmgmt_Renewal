import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const streamingThreshold = 4 * 1024 * 1024;

export function listPackageFiles(root, relative = "") {
  const result = [];
  const entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const info of entries) {
    const member = relative ? `${relative}/${info.name}` : info.name;
    if (info.isSymbolicLink()) throw new Error(`링크 파일은 설치할 수 없습니다: ${member}`);
    if (info.isDirectory()) result.push(...listPackageFiles(root, member));
    else if (info.isFile()) result.push(member);
    else throw new Error(`지원하지 않는 파일입니다: ${member}`);
  }
  return result;
}

function readPackageList(root, installed) {
  const raw = readFileSync(path.join(root, "PACKAGE_MANIFEST.json"));
  const manifest = JSON.parse(raw.toString("utf8"));
  if (manifest.schemaVersion !== 1 || manifest.platform !== "win32" || manifest.arch !== "x64" ||
      !/^\d+\.\d+\.\d+$/.test(manifest.version) || !/^v24\./.test(manifest.nodeVersion) ||
      !Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error("설치 목록 형식이 올바르지 않습니다.");
  const wanted = new Set();
  for (const item of manifest.files) {
    const member = item.path;
    if (typeof member !== "string" || member.includes("\\") || member.includes(":") ||
        member.split("/").some(s => !s || s === "." || s === "..") ||
        wanted.has(member.toLowerCase()) || member.toLowerCase() === "package_manifest.json" ||
        !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error("설치 목록에 잘못된 경로 또는 중복 파일이 있습니다.");
    }
    wanted.add(member.toLowerCase());
  }
  const actual = listPackageFiles(root).filter(f => f !== "PACKAGE_MANIFEST.json" && !(installed && f === "installation.json"));
  if (actual.length !== wanted.size || actual.some(f => !wanted.has(f.toLowerCase()))) throw new Error("설치 파일이 누락되었거나 알 수 없는 파일이 있습니다.");
  for (const required of ["runtime/node.exe", "START.cmd", "INSTALL.cmd", "scripts/fresh-install.ps1", "scripts/start-installed.mjs", "dist/server/main/server.js", "dist/browser/web/app.js", "licenses/Node-LICENSE.txt"]) {
    if (!wanted.has(required.toLowerCase())) throw new Error(`필수 설치 파일이 없습니다: ${required}`);
  }
  return { root, manifest, manifestHash: sha256(raw) };
}

function checkVersion(root, manifest) {
  const version = readFileSync(path.join(root, "VERSION"), "utf8").trim();
  const packageVersion = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (manifest.version !== version || version !== packageVersion) throw new Error("설치 파일의 판 번호가 다릅니다.");
}

function checkDigest(item, bytes, digest) {
  if (bytes !== item.bytes || digest !== item.sha256) throw new Error(`설치 파일이 손상되었습니다: ${item.path}`);
}

export function verifyPackage(root, { installed = false, onProgress } = {}) {
  const { manifest } = readPackageList(root, installed);
  let checked = 0;
  onProgress?.(checked, manifest.files.length);
  for (const item of manifest.files) {
    const bytes = readFileSync(path.join(root, item.path));
    checkDigest(item, bytes.length, sha256(bytes));
    checked++;
    onProgress?.(checked, manifest.files.length);
  }
  checkVersion(root, manifest);
  return manifest;
}

async function verifyFile(root, item) {
  const file = path.join(root, item.path);
  if (item.bytes <= streamingThreshold) {
    const bytes = await readFile(file);
    checkDigest(item, bytes.length, sha256(bytes));
    return;
  }
  const hash = createHash("sha256");
  let length = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 512 * 1024 })) {
    hash.update(chunk);
    length += chunk.length;
  }
  checkDigest(item, length, hash.digest("hex"));
}

export function verifyInstalledPackage(root, onProgress) {
  return verifyPackageParallel(root, { installed:true, onProgress });
}

export async function verifyPackageParallel(root, { installed = false, onProgress } = {}) {
  root = path.resolve(root);
  const verified = readPackageList(root, installed);
  const { files } = verified.manifest;
  // Start streaming large files early and keep the other slots busy while Windows opens files.
  const ordered = [
    ...files.filter(item => item.bytes > streamingThreshold),
    ...files.filter(item => item.bytes <= streamingThreshold)
  ];
  let next = 0;
  let checked = 0;
  let stopped = false;
  const readers = Array.from({ length: Math.min(16, files.length) }, async () => {
    try {
      while (!stopped && next < ordered.length) {
        await verifyFile(root, ordered[next++]);
        if (stopped) return;
        checked++;
        onProgress?.(checked, files.length);
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  });
  const results = await Promise.allSettled(readers);
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  checkVersion(root, verified.manifest);
  return verified;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const manifest = verifyPackage(process.argv[2] ?? process.cwd(), { installed: process.argv.includes("--installed") });
    console.log(`PACKAGE_OK ${manifest.version} ${manifest.files.length}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
