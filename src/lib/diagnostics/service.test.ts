import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Monitor } from "@/lib/db/schema";
import { MONITOR_USER_AGENT } from "@/lib/monitors/request-identity";
import { runMonitorDiagnostics } from "@/lib/diagnostics/service";

const mocks = vi.hoisted(() => ({
  resolveMonitorNetworkTarget: vi.fn(),
}));

vi.mock("@/lib/security/public-network-target", () => ({
  resolveMonitorNetworkTargetWithTimeout: mocks.resolveMonitorNetworkTarget,
  createPinnedLookup: vi.fn(() => undefined),
}));
vi.mock("@/lib/security/network-policy", () => ({
  canUserAccessPrivateTargets: vi.fn(async () => true),
}));

let activeServer: http.Server | null = null;

beforeEach(() => {
  mocks.resolveMonitorNetworkTarget.mockReset().mockImplementation(async (hostname: string) => ({
    hostname,
    addresses: [{ address: hostname, family: 4 }],
  }));
});

afterEach(async () => {
  if (!activeServer) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    activeServer?.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
  activeServer = null;
});

describe("runMonitorDiagnostics", () => {
  it("uses the monitor HTTP method for the diagnostic probe", async () => {
    const { server, url } = await startMethodAwareServer();
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, method: "POST" }));

    expect(diagnostic.httpStatus).toBe("ok");
    expect(diagnostic.httpStatusCode).toBe(200);
  });

  it("probes with the same identity as the HTTP check so a bot filter cannot make them disagree", async () => {
    const server = http.createServer((request, response) => {
      response.statusCode = request.headers["user-agent"] === MONITOR_USER_AGENT ? 200 : 403;
      response.end("ok");
    });
    const url = await new Promise<string>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}/health`));
    });
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url }));

    expect(diagnostic.httpStatusCode).toBe(200);
  });

  it("treats an unfollowed redirect as a failed HTTP diagnostic", async () => {
    const { server, url } = await startRedirectServer();
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, maxRedirects: 0 }));

    expect(diagnostic.httpStatus).toBe("failed");
    expect(diagnostic.httpStatusCode).toBe(302);
    expect(diagnostic.failureCategory).toBe("redirect_error");
  });

  it("follows redirects within the monitor redirect limit", async () => {
    const { server, url } = await startRedirectServer();
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, maxRedirects: 1 }));

    expect(diagnostic.httpStatus).toBe("ok");
    expect(diagnostic.httpStatusCode).toBe(200);
  });

  it("reports a malformed redirect location without crashing diagnostics", async () => {
    const { server, url } = await startMalformedRedirectServer();
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, maxRedirects: 1 }));

    expect(diagnostic.httpStatus).toBe("failed");
    expect(diagnostic.httpStatusCode).toBe(302);
    expect(diagnostic.errorMessage).toContain("invalid redirect location");
  });

  it("treats a custom expected HTTP status as healthy", async () => {
    const { server, url } = await startStatusServer(401);
    activeServer = server;

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, expectedStatusCodes: "401" }));

    expect(diagnostic.httpStatus).toBe("ok");
    expect(diagnostic.httpStatusCode).toBe(401);
    expect(diagnostic.failureCategory).toBeNull();
  });

  it("checks the network safety policy again for redirect targets", async () => {
    const { server, url } = await startRedirectServer();
    activeServer = server;
    mocks.resolveMonitorNetworkTarget
      .mockImplementationOnce(async (hostname: string) => ({ hostname, addresses: [{ address: hostname, family: 4 }] }))
      .mockImplementationOnce(async (hostname: string) => ({ hostname, addresses: [{ address: hostname, family: 4 }] }))
      .mockRejectedValueOnce(new Error("redirect target blocked"));

    const diagnostic = await runMonitorDiagnostics(buildMonitor({ url, maxRedirects: 1 }));

    expect(mocks.resolveMonitorNetworkTarget).toHaveBeenCalledTimes(3);
    expect(diagnostic.httpStatus).toBe("failed");
    expect(diagnostic.errorMessage).toBe("redirect target blocked");
  });
});

function startStatusServer(statusCode: number) {
  const server = http.createServer((_request, response) => {
    response.statusCode = statusCode;
    response.end("status");
  });

  return listen(server, "/health");
}

function startMethodAwareServer() {
  const server = http.createServer((request, response) => {
    response.statusCode = request.method === "POST" ? 200 : 405;
    response.end("ok");
  });

  return new Promise<{ server: http.Server; url: string }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Test server did not expose a TCP port."));
        return;
      }

      resolve({ server, url: `http://127.0.0.1:${address.port}/health` });
    });
  });
}

function startRedirectServer() {
  const server = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.statusCode = 302;
      response.setHeader("Location", "/ok");
      response.end();
      return;
    }

    response.statusCode = 200;
    response.end("ok");
  });

  return listen(server, "/redirect");
}

function startMalformedRedirectServer() {
  const server = http.createServer((_request, response) => {
    response.writeHead(302, { Location: "http://[::1" });
    response.end();
  });

  return listen(server, "/redirect");
}

function listen(server: http.Server, path: string) {
  return new Promise<{ server: http.Server; url: string }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Test server did not expose a TCP port."));
        return;
      }

      resolve({ server, url: `http://127.0.0.1:${address.port}${path}` });
    });
  });
}

function buildMonitor(overrides: Partial<Monitor> = {}): Monitor {
  const now = new Date("2026-05-08T06:59:00.000Z");

  return {
    id: "monitor-1",
    workspaceId: "workspace-1",
    userId: "user-1",
    name: "API",
    monitorType: "http",
    url: "http://127.0.0.1",
    companyId: null,
    company: null,
    status: "up",
    statusCode: 200,
    uptime: "100%",
    isActive: true,
    pausedUntil: null,
    publishOnStatusPage: false,
    isFavorite: false,
    isCritical: false,
    deletedAt: null,
    deletedWasActive: null,
    lastCheckedAt: now,
    nextCheckAt: now,
    leaseToken: "lease-1",
    leaseExpiresAt: null,
    lastSuccessAt: now,
    lastFailureAt: null,
    sslExpiresAt: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    verificationMode: false,
    verificationFailureCount: 0,
    recoverySuccessCount: 0,
    latencyMs: 100,
    notificationPref: "none",
    notificationLanguage: "default",
    notifEmail: null,
    telegramBotToken: null,
    telegramChatId: null,
    heartbeatToken: null,
    heartbeatTokenHash: null,
    heartbeatLastReceivedAt: null,
    intervalValue: 5,
    intervalUnit: "dk",
    timeout: 5000,
    slowResponseThresholdMs: null,
    slowResponseAlertsEnabled: true,
    expectedStatusCodes: null,
    retries: 3,
    recoveryThreshold: 1,
    method: "GET",
    databaseSsl: true,
    databaseTlsVerify: true,
    databasePasswordEncrypted: null,
    keywordQuery: null,
    keywordInvert: false,
    jsonPath: null,
    jsonExpectedValue: null,
    jsonMatchMode: "equals",
    dnsExpectedValues: null,
    dnsMatchMode: "includes",
    tags: [],
    renotifyCount: null,
    maxRedirects: 5,
    ipFamily: "auto",
    checkSslExpiry: false,
    ignoreSslErrors: false,
    cacheBuster: false,
    saveErrorPages: false,
    saveSuccessPages: false,
    responseMaxLength: 1024,
    telegramTemplate: null,
    emailSubject: null,
    emailHeadline: null,
    emailBody: null,
    slowResponseEmailSubject: null,
    slowResponseEmailHeadline: null,
    slowResponseEmailBody: null,
    slowResponseTelegramTemplate: null,
    recoveryEmailSubject: null,
    recoveryEmailHeadline: null,
    recoveryEmailBody: null,
    recoveryTelegramTemplate: null,
    prolongedDowntimeEmailSubject: null,
    prolongedDowntimeEmailHeadline: null,
    prolongedDowntimeEmailBody: null,
    prolongedDowntimeTelegramTemplate: null,
    sslExpiryEmailSubject: null,
    sslExpiryEmailHeadline: null,
    sslExpiryEmailBody: null,
    sslExpiryTelegramTemplate: null,
    sendOutageScreenshot: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
