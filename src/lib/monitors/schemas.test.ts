import { describe, expect, it } from "vitest";
import { monitorInputSchema } from "@/lib/monitors/schemas";
import { DEFAULT_MONITOR_FORM } from "@/lib/monitors/types";

describe("monitor input schema", () => {
  it("normalizes multiple notification email recipients", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notifEmail: "Ops@Example.com; noc@example.com\nops@example.com",
    });

    expect(parsed.notifEmail).toBe("ops@example.com, noc@example.com");
  });

  it("closes an outage on the first success unless a recovery threshold is given", () => {
    const base = { ...DEFAULT_MONITOR_FORM, name: "Public API", url: "https://api.example.com" };
    const withoutThreshold: Partial<typeof base> = { ...base };
    delete withoutThreshold.recoveryThreshold;

    expect(monitorInputSchema.parse(withoutThreshold).recoveryThreshold).toBe(1);
    expect(monitorInputSchema.parse({ ...base, recoveryThreshold: 3 }).recoveryThreshold).toBe(3);
    expect(monitorInputSchema.safeParse({ ...base, recoveryThreshold: 0 }).success).toBe(false);
    expect(monitorInputSchema.safeParse({ ...base, recoveryThreshold: 11 }).success).toBe(false);
  });

  it("rejects invalid recipients in a multi-recipient notification list", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notifEmail: "ops@example.com, invalid-recipient",
    });

    expect(parsed.success).toBe(false);
  });

  it("allows telegram notifications to inherit company or workspace credentials", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notificationPref: "telegram",
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects an incomplete monitor-level Telegram override", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notificationPref: "telegram",
      telegramBotToken: "123456:telegram-token",
    });

    expect(parsed.success).toBe(false);
  });

  it("allows telegram notifications when bot token and chat id are configured", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notificationPref: "telegram",
      telegramBotToken: "123456:telegram-token",
      telegramChatId: "-1001234567890",
    });

    expect(parsed.success).toBe(true);
  });

  it("accepts monitor-level notification language overrides", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      notificationLanguage: "tr",
    });

    expect(parsed.notificationLanguage).toBe("tr");
  });

  it("keeps every monitor template override optional so blank values inherit workspace templates", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      emailSubject: "   ",
      recoveryEmailHeadline: "   ",
      prolongedDowntimeTelegramTemplate: "   ",
      sslExpiryEmailBody: "   ",
    });

    expect(parsed.emailSubject).toBeNull();
    expect(parsed.recoveryEmailHeadline).toBeNull();
    expect(parsed.prolongedDowntimeTelegramTemplate).toBeNull();
    expect(parsed.sslExpiryEmailBody).toBeNull();
  });

  it("accepts custom subject, headline, body, and Telegram overrides for each event", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      emailSubject: "down subject",
      emailHeadline: "down headline",
      emailBody: "down body",
      telegramTemplate: "down Telegram",
      recoveryEmailSubject: "recovery subject",
      recoveryEmailHeadline: "recovery headline",
      recoveryEmailBody: "recovery body",
      recoveryTelegramTemplate: "recovery Telegram",
      slowResponseEmailSubject: "slow subject",
      slowResponseEmailHeadline: "slow headline",
      slowResponseEmailBody: "slow body",
      slowResponseTelegramTemplate: "slow Telegram",
      prolongedDowntimeEmailSubject: "reminder subject",
      prolongedDowntimeEmailHeadline: "reminder headline",
      prolongedDowntimeEmailBody: "reminder body",
      prolongedDowntimeTelegramTemplate: "reminder Telegram",
      sslExpiryEmailSubject: "SSL subject",
      sslExpiryEmailHeadline: "SSL headline",
      sslExpiryEmailBody: "SSL body",
      sslExpiryTelegramTemplate: "SSL Telegram",
    });

    expect(parsed).toMatchObject({
      emailSubject: "down subject",
      emailHeadline: "down headline",
      emailBody: "down body",
      telegramTemplate: "down Telegram",
      recoveryEmailSubject: "recovery subject",
      recoveryEmailHeadline: "recovery headline",
      recoveryEmailBody: "recovery body",
      recoveryTelegramTemplate: "recovery Telegram",
      slowResponseEmailSubject: "slow subject",
      slowResponseEmailHeadline: "slow headline",
      slowResponseEmailBody: "slow body",
      slowResponseTelegramTemplate: "slow Telegram",
      prolongedDowntimeEmailSubject: "reminder subject",
      prolongedDowntimeEmailHeadline: "reminder headline",
      prolongedDowntimeEmailBody: "reminder body",
      prolongedDowntimeTelegramTemplate: "reminder Telegram",
      sslExpiryEmailSubject: "SSL subject",
      sslExpiryEmailHeadline: "SSL headline",
      sslExpiryEmailBody: "SSL body",
      sslExpiryTelegramTemplate: "SSL Telegram",
    });
  });

  it("rejects non-http URLs for HTTP-based monitors", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "ftp://api.example.com/health",
    });

    expect(parsed.success).toBe(false);
  });

  it.each([
    "https://canary-user:canary-pass@example.com/health",
    "https://canary-user@example.com/health",
    "https://:canary-pass@example.com/health",
    "https://%63anary-user:%63anary-pass@example.com/health",
  ])("rejects HTTP monitor URLs with embedded credentials: %s", (url) => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Credential canary",
      url,
    });

    expect(parsed.success).toBe(false);
  });

  it.each([
    { monitorType: "http" as const },
    { monitorType: "keyword" as const, keywordQuery: "ready" },
    { monitorType: "json" as const, jsonPath: "status", jsonMatchMode: "exists" as const },
  ])("rejects embedded credentials for $monitorType monitors", (typeFields) => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      ...typeFields,
      name: "Credential canary",
      url: "https://canary-user:canary-pass@example.com/health",
    });

    expect(parsed.success).toBe(false);
  });

  it("allows private network URLs for internal monitor targets", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Internal API",
      url: "http://10.10.1.25/health",
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects metadata URLs for HTTP-based monitors", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Metadata API",
      url: "http://169.254.169.254/latest/meta-data",
    });

    expect(parsed.success).toBe(false);
  });

  it("allows private network hosts for TCP monitors", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Router",
      monitorType: "port",
      portHost: "192.168.1.1",
      notificationPref: "none",
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects localhost hosts for TCP monitors", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Localhost",
      monitorType: "port",
      portHost: "localhost",
      notificationPref: "none",
    });

    expect(parsed.success).toBe(false);
  });

  it("treats blank slow response thresholds as disabled", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      slowResponseThresholdMs: "   ",
    });

    expect(parsed.slowResponseThresholdMs).toBeNull();
  });

  it("allows slow response alerts to be disabled per monitor", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      slowResponseThresholdMs: 10000,
      slowResponseAlertsEnabled: false,
    });

    expect(parsed.slowResponseAlertsEnabled).toBe(false);
  });

  it("maps the retired screenshot field in older backup and import payloads", () => {
    const legacyMonitor = Object.fromEntries(
      Object.entries(DEFAULT_MONITOR_FORM).filter(([key]) => key !== "sendOutageScreenshot")
    );
    const parsed = monitorInputSchema.parse({
      ...legacyMonitor,
      name: "Public API",
      url: "https://api.example.com",
      sendIncidentScreenshot: false,
    });

    expect(parsed.sendOutageScreenshot).toBe(false);
    expect(parsed).not.toHaveProperty("sendIncidentScreenshot");
  });

  it("requires at least two checks before confirming a failure", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      retries: 1,
    });

    expect(parsed.success).toBe(false);
  });

  it("rejects slow response thresholds that cannot fire before hard timeout", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Public API",
      url: "https://api.example.com",
      timeout: 5000,
      slowResponseThresholdMs: 5000,
    });

    expect(parsed.success).toBe(false);
  });

  it("normalizes custom expected HTTP status codes", () => {
    const parsed = monitorInputSchema.parse({
      ...DEFAULT_MONITOR_FORM,
      name: "Private API",
      url: "https://api.example.com/private",
      expectedStatusCodes: "401, 200 204;401",
    });

    expect(parsed.expectedStatusCodes).toBe("200, 204, 401");
  });

  it("rejects invalid custom expected HTTP status codes", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Private API",
      url: "https://api.example.com/private",
      expectedStatusCodes: "ok, nope",
    });

    expect(parsed.success).toBe(false);
  });

  it("rejects short custom heartbeat tokens", () => {
    const parsed = monitorInputSchema.safeParse({
      ...DEFAULT_MONITOR_FORM,
      name: "Nightly Job",
      monitorType: "heartbeat",
      heartbeatToken: "short123",
    });

    expect(parsed.success).toBe(false);
  });

  describe("DNS monitors", () => {
    const dns = { ...DEFAULT_MONITOR_FORM, name: "Mail DNS", monitorType: "dns" as const, portHost: "example.com", dnsRecordType: "MX" as const };

    it("accepts a name with optional expected values and DNS server", () => {
      expect(monitorInputSchema.safeParse(dns).success).toBe(true);
      expect(monitorInputSchema.safeParse({ ...dns, dnsExpectedValues: "10 mail.example.com", dnsMatchMode: "exact", dnsServer: "1.1.1.1" }).success).toBe(true);
    });

    it("rejects a URL as the name, a host name as the DNS server, and values of the wrong kind", () => {
      const issues = (input: object) => monitorInputSchema.safeParse({ ...dns, ...input }).error?.issues.map((issue) => issue.path.join("."));
      expect(issues({ portHost: "https://example.com" })).toEqual(["portHost"]);
      expect(issues({ dnsServer: "dns.google" })).toEqual(["dnsServer"]);
      expect(issues({ dnsRecordType: "A", dnsExpectedValues: "mail.example.com" })).toEqual(["dnsExpectedValues"]);
    });

    it("needs expected values to match exactly", () => {
      expect(monitorInputSchema.safeParse({ ...dns, dnsMatchMode: "exact" }).error?.issues[0].path).toEqual(["dnsExpectedValues"]);
    });
  });
});
