import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkUiContract } from "../scripts/check-ui-contract.mjs";

/**
 * canonical-v3 static UI contract gate (FAST HINT ONLY: U1/U3/U4/U5a). This repo is an N/A
 * adopter (no host settings components in its client code), so structural correctness has no
 * runtime G2 scenarios here; the static fast hint still guards the client graph. v3 removed the
 * static U2 ancestor heuristic and U5b component-root rule (COMMON §6 / ADOPTION §10.1).
 */

async function makeFixture(t: TestContext, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-ui-contract-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return dir;
}

/** 1-based line of the first fixture line containing the marker. */
function lineOf(source: string, marker: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(marker));
  assert.ok(index >= 0, `marker not found in fixture: ${marker}`);
  return index + 1;
}

test("ui-contract: ① real antigravity-accounts client source is U1/U3/U4/U5a clean", () => {
  const result = checkUiContract();
  assert.deepEqual(result.violations, []);
  assert.ok(result.scanned.length >= 3, "client entry graph must include the account screens");
  assert.ok(result.scanned.some((file) => file.endsWith("index.client.tsx")));
  assert.ok(result.scanned.some((file) => file.endsWith("accounts-screen.tsx")));
});

test("ui-contract: ② U1 — SettingsSection.trailing is caught with its exact line (v3-r3: attribute + literal row)", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    '    <SettingsSection title="t" trailing={<SettingsRow label="action" />}>',
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // v3-r3 broadened U1: the trailing attribute itself AND the literal SettingsRow inside it
  // are both flagged (heading-slot misuse quick hint), both at the attribute line.
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.rule === "U1"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, "trailing="), lineOf(source, "trailing=")],
  );
  assert.ok(result.violations.every((v) => v.file.endsWith("index.client.tsx")));
});

test("ui-contract: ② U1 (v3-r3) — SettingsGroup info/trailing literal cards and rows are flagged", async (t) => {
  const source = [
    'import { SettingsCard, SettingsGroup, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsGroup",
    '      title="t"',
    '      info={<SettingsCard><SettingsRow label="info card" /></SettingsCard>}',
    '      trailing={<SettingsRow label="action" />}',
    "    >",
    '      <SettingsCard><SettingsRow label="body" /></SettingsCard>',
    "    </SettingsGroup>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // info slot: one report listing the literal card+row; trailing: attribute report + literal-row report.
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === "U1"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, "info="), lineOf(source, "trailing="), lineOf(source, "trailing=")],
  );
  assert.match(result.violations[0]!.message, /info must not contain SettingsCard/);
});

test("ui-contract: ② U3 — empty and whitespace-only labels are caught with exact lines", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="" />',
    '      <SettingsRow label="   " />',
    '      <SettingsRow label={" "} />',
    '      <SettingsRow label="ok" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 3);
  assert.ok(result.violations.every((v) => v.rule === "U3"));
  assert.deepEqual(
    result.violations.map((v) => v.line),
    [lineOf(source, 'label=""'), lineOf(source, 'label="   "'), lineOf(source, 'label={" "}')],
  );
});

test("ui-contract: ② U4 — nested SettingsCard is caught at any JSX depth", async (t) => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    "        <SettingsCard>",
    '          <SettingsRow label="inner" />',
    "        </SettingsCard>",
    "      </View>",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  // The inner card nests (U4). v3 has no static U2, so only one violation is expected.
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U4");
  const innerCardLine = source
    .split("\n")
    .map((line, index) => (line.includes("<SettingsCard>") ? index + 1 : 0))
    .filter((line) => line > 0)
    .at(-1)!;
  assert.equal(result.violations[0]!.line, innerCardLine);
});

test("ui-contract: ② U5a — a card-slot conditional Fragment carrying two rows is caught with its exact line", async (t) => {
  const source = [
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ cond }: { cond: boolean }) {",
    "  return (",
    "    <SettingsCard>",
    "      {cond && (",
    "        <>",
    '          <SettingsRow label="a" />',
    '          <SettingsRow label="b" />',
    "        </>",
    "      )}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0]!;
  assert.equal(violation.rule, "U5");
  assert.equal(violation.line, lineOf(source, "<>"));
  assert.match(violation.message, /ONE divider container/);
});

test("ui-contract: ② U5a — a .map callback returning a two-row Fragment key is caught with its exact line", async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export default function Fixture({ items }: { items: string[] }) {",
    "  return (",
    "    <SettingsCard>",
    "      {items.map((item) => (",
    "        <Fragment key={item}>",
    "          <SettingsRow label={item} />",
    '          <SettingsRow label="detail" />',
    "        </Fragment>",
    "      ))}",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  const violation = result.violations[0]!;
  assert.equal(violation.rule, "U5");
  assert.equal(violation.line, lineOf(source, "<Fragment key="));
});

test("ui-contract: ③ compliant compositions produce no false positives (§5.4)", async (t) => {
  const source = [
    'import { Fragment } from "react";',
    'import { Icon, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, SidebarRow } from "@getpaseo/plugin/client/ui";',
    "function CustomAction() {",
    '  return <SettingsAction label="root action" actionLabel="go" onPress={() => {}} />;',
    "}",
    "function WholeCard() {",
    "  return (",
    "    <SettingsCard>",
    '      <SettingsRow label="whole card row" />',
    "    </SettingsCard>",
    "  );",
    "}",
    "export default function Fixture({ cond, items }: { cond: boolean; items: string[] }) {",
    "  return (",
    '    <SettingsSection title="t">',
    "      <SettingsCard>",
    "        <Fragment>",
    '          {cond && <SettingsSwitch label="x" value={cond} onValueChange={() => {}} />}',
    "        </Fragment>",
    '        {cond ? <SettingsRow label="yes" /> : <SettingsRow label="no" />}',
    '        {cond && <SettingsRow label="per-row a" />}',
    '        {cond && <SettingsRow label="per-row b" />}',
    '        {cond && [<SettingsRow key="a" label="keyed a" />, <SettingsRow key="b" label="keyed b" />]}',
    "        {items.map((item) => <SettingsRow key={item} label={item} />)}",
    "        <CustomAction />",
    "      </SettingsCard>",
    "      <WholeCard />",
    '      <SidebarRow icon="Plus" trailing={<Icon name="ChevronRight" />} onPress={() => {}} />',
    "    </SettingsSection>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, []);
});

test("ui-contract: v3 fast hint no longer flags the removed U2/U5b classes (runtime G2 covers them)", async (t) => {
  const source = [
    'import { View } from "react-native";',
    'import { SettingsCard, SettingsRow, SettingsSwitch } from "@getpaseo/plugin/client/ui";',
    "function TwoRows() {",
    "  return (",
    "    <>",
    '      <SettingsRow label="a" />',
    '      <SettingsRow label="b" />',
    "    </>",
    "  );",
    "}",
    "export default function Fixture() {",
    "  return (",
    "    <SettingsCard>",
    "      <View>",
    '        <SettingsSwitch label="inline" value={true} onValueChange={() => {}} />',
    "      </View>",
    "      <TwoRows />",
    "    </SettingsCard>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, { "index.client.tsx": source });
  const result = checkUiContract(dir);
  assert.deepEqual(result.violations, [], "static U2 ancestor heuristic and U5b component-root rule were removed in v3");
});

test("ui-contract: rows reachable through local modules are scanned; server-only files are not", async (t) => {
  const screen = [
    'import { View } from "react-native";',
    'import { SettingsRow } from "@getpaseo/plugin/client/ui";',
    "export function Screen() {",
    "  return (",
    "    <View>",
    '      <SettingsRow label="" />',
    "    </View>",
    "  );",
    "}",
    "",
  ].join("\n");
  const dir = await makeFixture(t, {
    "index.client.tsx": 'import { Screen } from "./screen";\nexport default Screen;\n',
    "screen.tsx": screen,
    // A server-only file with the same violation must NOT be scanned by the UI gate.
    "index.server.ts": 'import { View } from "react-native";\nexport const x = View;\n',
  });
  const result = checkUiContract(dir);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.rule, "U3");
  assert.ok(result.violations[0]!.file.endsWith("screen.tsx"));
  assert.equal(result.violations[0]!.line, lineOf(screen, 'label=""'));
  assert.ok(!result.scanned.some((file) => file.endsWith("index.server.ts")));
});
