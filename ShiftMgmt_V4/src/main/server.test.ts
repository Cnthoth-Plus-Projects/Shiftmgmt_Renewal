// 서버 검문 규칙 시험(지시서 §6 1~8).
// 서버는 port 0 으로 띄우고, Host 허용 목록은 실제로 배정된 포트를 기준으로 만들어진다.
import http from "node:http";
import { once } from "node:events";
import { createConnection } from "node:net";
import path from "node:path";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createServer, startServer } from "./server";
import { AppRuntime } from "./runtime";
import type { SessionManager } from "./http/session";

const repoRoot = process.cwd();
const versionText = readFileSync(path.join(repoRoot, "VERSION"), "utf8").trim();

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface RequestOptions {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

let server: Server;
let port = 0;

function request(options: RequestOptions): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const clientRequest = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );

    clientRequest.on("error", reject);

    if (options.body !== undefined) {
      clientRequest.write(options.body);
    }

    clientRequest.end();
  });
}

interface RawBufferResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestBuffer(options: RequestOptions, targetPort = port): Promise<RawBufferResponse> {
  return new Promise((resolve, reject) => {
    const clientRequest = http.request(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers
      },
      (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );

    clientRequest.on("error", reject);

    if (options.body !== undefined) {
      clientRequest.write(options.body);
    }

    clientRequest.end();
  });
}

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "Content-Type": "application/json", ...extra };
}

/**
 * 헤더를 **요청 줄에 적힌 그대로** 보낸다.
 * 같은 헤더를 두 번 보내는 시험은 http.request 로는 못 한다(Node 가 하나로 합친다).
 */
function rawRequest(requestLines: string[], body = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`${requestLines.join("\r\n")}\r\n\r\n${body}`);
    });

    let received = "";

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    socket.on("end", () => resolve(received));
    socket.on("error", reject);
  });
}

beforeAll(async () => {
  server = createServer({
    // version 은 일부러 넘기지 않는다 — 서버가 VERSION 파일을 스스로 읽는지를 시험 2가 확인한다.
    dataDir: path.join(repoRoot, "data"),
    // 빌드하지 않아도 시험할 수 있게 원본 화면 폴더를 정적 루트로 쓴다(빌드본은 이 파일을 그대로 복사한 것).
    staticRoot: path.join(repoRoot, "src"),
    log: () => {}
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
});

describe("창구 서버", () => {
  it("로그아웃 시 브라우저의 빈 사전 연결을 정리하고 진행 중인 응답은 끝까지 전달한다", async () => {
    const exit = vi.fn();
    const dataDir = path.join(repoRoot, "artifacts", "tests", "logout-connections");
    const runtime = new AppRuntime({
      dataDir, version: versionText,
      storageServices: {
        initializeSqliteStorage: vi.fn(), repairStoredOvertimePerformanceData: vi.fn(),
        restartDatabaseBackupRuntime: vi.fn(), stopDatabaseBackupRuntime: vi.fn(),
        restartFileWatchRuntime: async () => {}, closeFileWatchRuntime: async () => {},
        recoverPerformanceDataOnStartup: async () => {}, closeSqliteStorage: vi.fn()
      }
    });
    const app = startServer({ port: 0, dataDir, runtime, exit, log: () => {} });
    await once(app, "listening");
    const actualPort = (app.address() as AddressInfo).port;
    const accepted = once(app, "connection");
    const idle = createConnection({ host: "127.0.0.1", port: actualPort });
    try {
      await Promise.all([accepted, once(idle, "connect")]);
      app.once("request", () => app.emit("request-local-exit"));
      const response = await requestBuffer({ path: "/api/health", headers: { Connection: "close" } }, actualPort);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body.toString("utf8")).data.version).toBe(versionText);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 2000 });
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      idle.destroy();
      if (app.listening) app.close();
      await runtime.shutdownOnce();
    }
  });

  it("1. 127.0.0.1 에만 귀를 연다(운영 경로 startServer 를 실제로 태운다)", async () => {
    // 위쪽 시험용 서버는 이 파일이 직접 listen 한 것이라 **운영 바인딩을 보증하지 못한다**
    // (server.ts 의 listen 을 0.0.0.0 으로 바꿔도 빨간불이 되지 않았다 — Codex ⑥ 지적).
    // 그래서 운영 진입점 startServer 를 port 0 으로 직접 띄워 그 서버의 주소를 본다.
    const sigintBefore = new Set<unknown>(process.listeners("SIGINT"));
    const sigtermBefore = new Set<unknown>(process.listeners("SIGTERM"));

    const production = startServer({
      port: 0,
      version: versionText,
      dataDir: path.join(repoRoot, "data"),
      staticRoot: path.join(repoRoot, "src"),
      log: () => {}
    });

    try {
      await new Promise<void>((resolve, reject) => {
        production.once("listening", resolve);
        production.once("error", reject);
      });

      expect((production.address() as AddressInfo).address).toBe("127.0.0.1");
    } finally {
      await new Promise<void>((resolve) => {
        production.close(() => resolve());
      });

      // startServer 가 이 프로세스에 달아 둔 종료 신호 처리기를 걷어낸다(시험 뒤에 남기지 않는다).
      for (const listener of process.listeners("SIGINT")) {
        if (!sigintBefore.has(listener)) {
          process.off("SIGINT", listener);
        }
      }

      for (const listener of process.listeners("SIGTERM")) {
        if (!sigtermBefore.has(listener)) {
          process.off("SIGTERM", listener);
        }
      }
    }

    // 이 파일의 나머지 시험이 쓰는 서버도 같은 주소다.
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("2. GET /api/health 는 판 번호와 보안 헤더를 함께 돌려준다", async () => {
    const response = await request({ path: "/api/health" });

    expect(response.status).toBe(200);

    const payload = JSON.parse(response.body) as { ok: boolean; data: { version: string } };

    expect(payload.ok).toBe(true);
    expect(payload.data.version).toBe(versionText);

    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(response.headers["content-security-policy"]).toContain("frame-src blob:");
    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.headers["content-security-policy"]).not.toContain("unsafe-inline");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("3. Host 를 위조하면 400(대소문자·허용 목록 표본 포함)", async () => {
    const response = await request({ path: "/api/health", headers: { Host: "evil.example" } });

    expect(response.status).toBe(400);

    const payload = JSON.parse(response.body) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe("BAD_REQUEST");

    // 「정확 일치」 규칙 — 대소문자를 접어 비교하지 않는다(대문자 LOCALHOST 는 허용 목록이 아니다).
    const upperHost = await request({ path: "/api/health", headers: { Host: `LOCALHOST:${port}` } });

    expect(upperHost.status, `Host: LOCALHOST:${port}`).toBe(400);
    expect((JSON.parse(upperHost.body) as { errorCode: string }).errorCode).toBe("BAD_REQUEST");

    // 허용 목록의 나머지 한 줄(소문자 localhost)은 실제로 통과해야 한다
    // — 목록에서 지워도 빨간불이 되지 않던 자리다(Codex ⑥ 지적).
    const lowerHost = await request({ path: "/api/health", headers: { Host: `localhost:${port}` } });

    expect(lowerHost.status, `Host: localhost:${port}`).toBe(200);
    expect((JSON.parse(lowerHost.body) as { ok: boolean }).ok).toBe(true);

    // Host 를 두 번 보내면(뒤엣것이 가려진다) 순서와 상관없이 거절한다.
    const first = await rawRequest([
      "GET /api/health HTTP/1.1",
      `Host: 127.0.0.1:${port}`,
      "Host: evil.example",
      "Connection: close"
    ]);
    const second = await rawRequest([
      "GET /api/health HTTP/1.1",
      "Host: evil.example",
      `Host: 127.0.0.1:${port}`,
      "Connection: close"
    ]);

    expect(first.startsWith("HTTP/1.1 400"), first.split("\r\n")[0]).toBe(true);
    expect(second.startsWith("HTTP/1.1 400"), second.split("\r\n")[0]).toBe(true);
  });

  it("4. 없는 POST 창구는 404(BridgeFailure)", async () => {
    const response = await request({
      method: "POST",
      path: "/api/health",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body: "[]"
    });

    expect(response.status).toBe(404);

    const payload = JSON.parse(response.body) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe("NOT_FOUND");
  });

  it("5. Origin·Sec-Fetch-Site 검사(충돌 조합 포함)", async () => {
    const good = `http://127.0.0.1:${port}`;

    const blocked = [
      { Origin: "http://evil.example" },
      { "Sec-Fetch-Site": "cross-site" },
      {},
      { Origin: "http://evil.example", "Sec-Fetch-Site": "same-origin" },
      { Origin: good, "Sec-Fetch-Site": "cross-site" },
      // 「정확 일치」 규칙 — 대소문자를 접어 비교하지 않는다(크롬은 언제나 소문자로 보낸다).
      { Origin: `HTTP://127.0.0.1:${port}` }
    ];

    for (const headers of blocked) {
      const response = await request({
        method: "POST",
        path: "/api/x",
        headers: jsonHeaders(headers),
        body: "[]"
      });

      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect((JSON.parse(response.body) as { errorCode: string }).errorCode).toBe("FORBIDDEN");
    }

    // 허용 목록의 나머지 한 줄(http://localhost)도 실제로 통과해야 한다
    // — 목록에서 지워도 빨간불이 되지 않던 자리다(Codex ⑥ 지적).
    const allowed = [
      { Origin: good },
      { "Sec-Fetch-Site": "same-origin" },
      { Origin: `http://localhost:${port}` }
    ];

    for (const headers of allowed) {
      const response = await request({
        method: "POST",
        path: "/api/x",
        headers: jsonHeaders(headers),
        body: "[]"
      });

      expect(response.status, JSON.stringify(headers)).toBe(404);
    }
  });

  it("6. JSON 이 아닌 형식은 415", async () => {
    for (const contentType of ["text/plain", "multipart/form-data; boundary=x"]) {
      const response = await request({
        method: "POST",
        path: "/api/x",
        headers: { "Content-Type": contentType, Origin: `http://127.0.0.1:${port}` },
        body: "hello"
      });

      expect(response.status, contentType).toBe(415);
      expect((JSON.parse(response.body) as { errorCode: string }).errorCode).toBe("UNSUPPORTED_MEDIA_TYPE");
    }

    // Content-Type 을 두 번 보내면(뒤엣것이 가려진다) 순서와 상관없이 거절한다.
    for (const pair of [
      ["Content-Type: application/json", "Content-Type: text/plain"],
      ["Content-Type: text/plain", "Content-Type: application/json"]
    ]) {
      const raw = await rawRequest(
        [
          "POST /api/x HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          `Origin: http://127.0.0.1:${port}`,
          ...pair,
          "Content-Length: 2",
          "Connection: close"
        ],
        "[]"
      );

      expect(raw.startsWith("HTTP/1.1 415"), raw.split("\r\n")[0]).toBe(true);
    }
  });

  it("7. 1 MB 를 넘는 본문은 413", async () => {
    const body = `"${"a".repeat(1024 * 1024 - 1)}"`;

    expect(Buffer.byteLength(body, "utf8")).toBe(1024 * 1024 + 1);

    const response = await request({
      method: "POST",
      path: "/api/x",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body
    });

    expect(response.status).toBe(413);
    expect((JSON.parse(response.body) as { errorCode: string }).errorCode).toBe("PAYLOAD_TOO_LARGE");
  });

  it("8. GET / 는 준비 화면을 돌려준다(인라인 스크립트·스타일 없음)", async () => {
    const response = await request({ path: "/" });

    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain("교대근무관리 시스템");
    expect(response.body).toContain('href="/web/assets/brand-app.ico"');
    expect(response.body).toContain('href="/web/assets/brand-app.png"');
    for (const [extension, contentType] of [["ico", "image/x-icon"], ["png", "image/png"]]) {
      const icon = await requestBuffer({ path: `/web/assets/brand-app.${extension}` });
      expect(icon.status).toBe(200);
      expect(icon.headers["content-type"]).toBe(contentType);
      expect(icon.body.equals(readFileSync(path.join(repoRoot, `src/web/assets/brand-app.${extension}`)))).toBe(true);
    }

    const scriptTags = response.body.match(/<script\b[^>]*>/g) ?? [];

    expect(scriptTags.length).toBeGreaterThan(0);
    expect(scriptTags.every((tag) => /\ssrc=/.test(tag))).toBe(true);
    expect(response.body).not.toMatch(/<style[\s>]/);
    expect(response.body).not.toMatch(/\sstyle=/);
  });

  it("9. POST 본문이 JSON 배열이 아니면 400 BAD_REQUEST (N1)", async () => {
    const invalidBodies = [
      "",
      "{}",
      '{"a":1}',
      '"hello"',
      "42",
      "null",
      "true",
      "false"
    ];

    for (const body of invalidBodies) {
      const response = await request({
        method: "POST",
        path: "/api/app:get-version",
        headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
        body
      });

      expect(response.status, `body: ${body}`).toBe(400);
      const payload = JSON.parse(response.body) as { ok: boolean; errorCode: string };
      expect(payload.ok).toBe(false);
      expect(payload.errorCode).toBe("BAD_REQUEST");
    }

    const opResponse = await request({
      method: "POST",
      path: "/api/operations:get-app-settings",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body: "{}"
    });
    expect(opResponse.status).toBe(400);
    const opPayload = JSON.parse(opResponse.body) as { ok: boolean; errorCode: string };
    expect(opPayload.ok).toBe(false);
    expect(opPayload.errorCode).toBe("BAD_REQUEST");
  });

  it("10. 세션 가드 채널에 세션 쿠키 없이 요청하면 401 AUTH_SESSION_REQUIRED (N2)", async () => {
    const response = await request({
      method: "POST",
      path: "/api/access-logs:list",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body: "[]"
    });

    expect(response.status).toBe(401);
    const payload = JSON.parse(response.body) as { ok: boolean; errorCode: string };
    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe("AUTH_SESSION_REQUIRED");
  });

  it("11. S3 실제 계약 채널은 등록되고 세션 가드를 강제한다 (N12, C6)", async () => {
    const response = await request({
      method: "POST",
      path: "/api/allowance:list-history",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body: "[]"
    });

    expect(response.status).toBe(401);
    const payload = JSON.parse(response.body) as { ok: boolean; errorCode: string };
    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe("AUTH_SESSION_REQUIRED");
  });


  it("12. core 채널(app:get-version)은 200 및 올바른 버전 데이터 반환", async () => {
    const response = await request({
      method: "POST",
      path: "/api/app:get-version",
      headers: jsonHeaders({ Origin: `http://127.0.0.1:${port}` }),
      body: "[]"
    });

    expect(response.status).toBe(200);
    const payload = JSON.parse(response.body) as string;
    expect(payload).toBe(versionText);
  });

  it("13. 관리자 문서 레이아웃 미리보기 바이너리 GET 엔드포인트 검증 (N3, N6, R5, R6)", async () => {
    const previewId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
    const memberId = "member-001";
    const sampleBinary = Buffer.from([
      0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00,
      0x01, 0x02, 0x03, 0x04, 0xff, 0xfe, 0xfd, 0xfc
    ]);
    const mediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    const resolveArtifactMock = vi.fn((pid: string, mid: string) => {
      if (pid === previewId && mid === memberId) {
        return {
          bytes: sampleBinary,
          mediaType,
          fileName: "attachment1.xlsx"
        };
      }
      return null;
    });

    const mockSessionManager = {
      requireRoleSession: vi.fn((requiredRole: string, cookieHeader?: string) => {
        if (!cookieHeader || !cookieHeader.includes("sm_session=")) {
          return {
            ok: false,
            status: 401,
            body: {
              ok: false,
              errorCode: "AUTH_SESSION_REQUIRED",
              message: "로그인 세션이 필요합니다."
            }
          };
        }
        if (cookieHeader.includes("sm_session=operator-token")) {
          return {
            ok: false,
            status: 200,
            body: {
              ok: false,
              errorCode: "AUTH_FORBIDDEN",
              message: "관리자 권한이 필요합니다. (현재 권한: 담당자)"
            }
          };
        }
        if (cookieHeader.includes("sm_session=admin-token")) {
          return {
            ok: true,
            session: {
              userId: "admin-user",
              loginId: "admin",
              displayName: "최고관리자",
              role: "admin",
              mustChangePassword: false
            }
          };
        }
        return {
          ok: false,
          status: 401,
          body: {
            ok: false,
            errorCode: "AUTH_SESSION_REQUIRED",
            message: "로그인 세션이 필요합니다."
          }
        };
      })
    } as unknown as SessionManager;

    const testServer = createServer({
      staticRoot: path.join(repoRoot, "src"),
      dataDir: path.join(repoRoot, "data"),
      sessionManager: mockSessionManager,
      previewArtifactResolver: { resolveArtifact: resolveArtifactMock },
      log: () => {}
    });

    await new Promise<void>((resolve) => {
      testServer.listen(0, "127.0.0.1", resolve);
    });

    const testPort = (testServer.address() as AddressInfo).port;

    try {
      // 1) 세션 쿠키 없이 요청: 401 AUTH_SESSION_REQUIRED
      const noSessionRes = await requestBuffer(
        {
          method: "GET",
          path: `/api/document-layout-previews/${previewId}/${memberId}`
        },
        testPort
      );
      expect(noSessionRes.status).toBe(401);
      const noSessionPayload = JSON.parse(noSessionRes.body.toString("utf8")) as {
        ok: boolean;
        errorCode: string;
      };
      expect(noSessionPayload.ok).toBe(false);
      expect(noSessionPayload.errorCode).toBe("AUTH_SESSION_REQUIRED");
      expect(resolveArtifactMock).not.toHaveBeenCalled();

      // 2) 비관리자(operator) 세션 요청: 200 AUTH_FORBIDDEN
      const nonAdminRes = await requestBuffer(
        {
          method: "GET",
          path: `/api/document-layout-previews/${previewId}/${memberId}`,
          headers: { Cookie: "sm_session=operator-token" }
        },
        testPort
      );
      expect(nonAdminRes.status).toBe(200);
      const nonAdminPayload = JSON.parse(nonAdminRes.body.toString("utf8")) as {
        ok: boolean;
        errorCode: string;
      };
      expect(nonAdminPayload.ok).toBe(false);
      expect(nonAdminPayload.errorCode).toBe("AUTH_FORBIDDEN");
      expect(resolveArtifactMock).not.toHaveBeenCalled();

      // 3) 관리자 정상 바이너리 요청: 200 raw Buffer byte-equal, Content-Type, Content-Length, Cache-Control
      const adminRes = await requestBuffer(
        {
          method: "GET",
          path: `/api/document-layout-previews/${previewId}/${memberId}`,
          headers: { Cookie: "sm_session=admin-token" }
        },
        testPort
      );
      expect(adminRes.status).toBe(200);
      expect(adminRes.headers["content-type"]).toBe(mediaType);
      expect(adminRes.headers["content-length"]).toBe(String(sampleBinary.length));
      expect(adminRes.headers["cache-control"]).toBe("no-store");
      expect(adminRes.body.equals(sampleBinary)).toBe(true);
      expect(resolveArtifactMock).toHaveBeenCalledWith(previewId, memberId);

      // 4) 만료/누락 artifact 요청: 404
      const missingRes = await requestBuffer(
        {
          method: "GET",
          path: `/api/document-layout-previews/missing-id/${memberId}`,
          headers: { Cookie: "sm_session=admin-token" }
        },
        testPort
      );
      expect(missingRes.status).toBe(404);

      // 5) 추가 세그먼트/형식 위반 요청: 404
      const invalidPathRes = await requestBuffer(
        {
          method: "GET",
          path: `/api/document-layout-previews/${previewId}/${memberId}/extra`,
          headers: { Cookie: "sm_session=admin-token" }
        },
        testPort
      );
      expect(invalidPathRes.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => {
        testServer.close(() => resolve());
      });
    }
  });
});
