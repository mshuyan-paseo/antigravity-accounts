/**
 * Dispatch 228-A stage 2 (ASC-2 end-to-end in AG): the production SDK diagnostic logger
 * `createSanitizedSdkLogger` now defaults to pathMode "all": non-home absolute POSIX,
 * C:\ProgramData, custom-drive and UNC paths all become [路径已隐藏], while home paths stay
 * "~"; credentials including a whole synthetic PEM private-key block (closed with a
 * <32-char final line, or unclosed/truncated) become <REDACTED>. Synthetic fixtures only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createSanitizedSdkLogger, redactAndCapLog } from "../server/local-daemon-connection.ts";

const HOME = "C:\\Users\\alice";
const PEM_BODY = [
  "U3ludGhldGljIFBFTSBmaXh0dXJlIGZvciBkaXNwYXRjaCAyMjgtQTsgTk9UIGEg",
  "cmVhbCBrZXkuIFN5bnRoZXRpYyBQRU0gZml4dHVyZSBmb3IgZGlzcGF0Y2ggMjI4",
  "LU07IE5PVCA=",
];
const CLOSED_PEM = ["-----BEGIN RSA PRIVATE KEY-----", ...PEM_BODY, "-----END RSA PRIVATE KEY-----"].join("\n");
const UNCLOSED_PEM = ["-----BEGIN RSA PRIVATE KEY-----", ...PEM_BODY, "[exit status 1] trailing diagnostic kept"].join("\n");
const FORBIDDEN_PEM = [
  "-----BEGIN", "-----END", "PRIVATE KEY", "BEGIN RSA", "END RSA",
  "U3ludGhldGlj", "cmVhbCBrZXku", "U3ludGhldGljIFBFTSBmaXh0dXJl", "LU07IE5PVCA=",
];

function captureLogger(options: Parameters<typeof createSanitizedSdkLogger>[0] = {}) {
  const lines: Array<{ line: string; level: string }> = [];
  const logger = createSanitizedSdkLogger({
    homeDir: HOME,
    sink: (line, level) => { lines.push({ line, level }); },
    now: (() => { let clock = 1_000; return () => (clock += 1_000); })(),
    ...options,
  });
  return { logger, lines };
}

test("228-A stage2 AG/ASC-2: default SDK logger hides non-home absolute paths (POSIX /etc, Windows ProgramData, custom drive, UNC) and keeps home as ~", () => {
  const { logger, lines } = captureLogger();
  const cases: Array<{ label: string; raw: string; maskedMessage: string; forbidden: string[] }> = [
    { label: "posix-etc", raw: "open /etc/acme/ledger.db failed", maskedMessage: "open [路径已隐藏]", forbidden: ["/etc", "acme", "ledger.db", "failed"] },
    { label: "programdata", raw: "open C:\\ProgramData\\Paseo\\secret failed", maskedMessage: "open [路径已隐藏]", forbidden: ["ProgramData", "Paseo", "secret", "failed"] },
    { label: "custom-drive", raw: "project at D:\\CorpSecrets\\acme\\keys\\prod.json missing", maskedMessage: "project at [路径已隐藏]", forbidden: ["D:\\", "CorpSecrets", "acme", "prod.json", "missing"] },
    { label: "unc", raw: "share \\\\fileserver\\finance\\2026\\budget.xlsx missing", maskedMessage: "share [路径已隐藏]", forbidden: ["fileserver", "finance", "budget.xlsx", "\\\\", "missing"] },
    { label: "home", raw: "home C:\\Users\\alice\\notes.txt missing", maskedMessage: "home ~", forbidden: ["C:\\Users", "alice", "notes.txt", "missing"] },
  ];
  for (const item of cases) logger.warn({ err: new Error(item.raw) }, `case-${item.label}`);
  // Top-level msg strings pass through the same default path policy.
  logger.warn({ code: "EACCES" }, "write /opt/corp/config.env failed");
  assert.equal(lines.length, cases.length + 1, `each distinct diagnostic emits once: ${JSON.stringify(lines)}`);
  assert.equal(logger.stats().suppressed, 0);
  cases.forEach((item, index) => {
    const entry = lines[index]!;
    assert.equal(entry.level, "warn");
    assert.ok(entry.line.startsWith("[sdk:warn] "), entry.line);
    assert.ok(entry.line.includes(`"message":"${item.maskedMessage}"`), `${item.label} expected masked message ${item.maskedMessage}: ${entry.line}`);
    assert.ok(entry.line.length <= 800, `${item.label} bounded: ${entry.line.length}`);
    for (const fragment of item.forbidden) {
      assert.ok(!entry.line.includes(fragment), `${item.label} leaked ${fragment}: ${entry.line}`);
    }
  });
  const optLine = lines.at(-1)!.line;
  assert.ok(optLine.includes("write [路径已隐藏]"), `top-level message path hidden: ${optLine}`);
  assert.ok(!optLine.includes("/opt") && !optLine.includes("corp") && !optLine.includes("config.env"), `top-level message leaked path: ${optLine}`);
});

test("228-A stage2 AG/ASC-2: explicit pathMode home and direct redactAndCapLog keep legacy diagnostics readable", () => {
  const legacy = captureLogger({ pathMode: "home" });
  legacy.logger.warn({ err: new Error("open /etc/acme/ledger.db failed") }, "legacy-home-mode");
  assert.equal(legacy.lines.length, 1);
  assert.ok(legacy.lines[0]!.line.includes("/etc/acme/ledger.db"), `explicit home opt-in keeps non-home paths: ${legacy.lines[0]!.line}`);
  assert.equal(redactAndCapLog("open /etc/acme/ledger.db failed"), "open /etc/acme/ledger.db failed", "legacy exported helper default unchanged");
});

test("228-A stage2 AG/ASC-2: default SDK logger masks closed (short <32-char tail) and unclosed synthetic PEM blocks everywhere", () => {
  const { logger, lines } = captureLogger();
  logger.warn({ err: new Error(`key dump follow ${CLOSED_PEM} tail`) }, "pem-closed");
  logger.warn({ detail: CLOSED_PEM }, "pem-object-value");
  logger.error({ err: new Error(`upload interrupted: ${UNCLOSED_PEM}`) }, "pem-unclosed");
  logger.warn({}, `top-level ${CLOSED_PEM} tail`);
  assert.equal(lines.length, 4, `all four diagnostics emitted: ${JSON.stringify(lines)}`);
  const expectations: Array<[number, string, string[]]> = [
    [0, "warn", ['"message":"key dump follow <REDACTED> tail"']],
    [1, "warn", ['"detail":"<REDACTED>"']],
    [2, "error", ['"message":"upload interrupted: <REDACTED>"']],
    [3, "warn", ["top-level <REDACTED> tail"]],
  ];
  for (const [index, level, needles] of expectations) {
    const entry = lines[index]!;
    assert.equal(entry.level, level, `line ${index} level`);
    assert.ok(entry.line.startsWith(`[sdk:${level}] `), entry.line);
    for (const needle of needles) assert.ok(entry.line.includes(needle), `line ${index} expected ${needle}: ${entry.line}`);
    for (const fragment of FORBIDDEN_PEM) assert.ok(!entry.line.includes(fragment), `line ${index} leaked ${fragment}: ${entry.line}`);
    assert.equal((entry.line.match(/<REDACTED>/g) ?? []).length, 1, `line ${index} whole block becomes one placeholder: ${entry.line}`);
    assert.ok(entry.line.length <= 800, `line ${index} bounded`);
  }
});
