import { describe, expect, it } from "vitest";
import { parseSkillBlueprint } from "./skill-blueprint.js";
import { skillLocks, toolLocks } from "./skill-lock.js";
import type { StoreFlags } from "./skill-state.js";

const locksOf = (path: string, source: string) => skillLocks(path, new Map([["/from", parseSkillBlueprint(source)]]));

describe("why a skill is locked", () => {
  it("names the tool that sets what the link waits for", () => {
    const source = `export default function P() { const [verified, setVerified] = useState(false);
      return <><Tool name="verify_member" onSubmit={() => setVerified(true)} />
        {verified ? <Skill path="/claim">Claim</Skill> : <Text>Not yet</Text>}</>; }`;
    expect(locksOf("/claim", source)).toEqual([
      { from: "/from", sentence: "Unlocks with verify_member.", unlockedBy: ["verify_member"] },
    ]);
  });

  it("says a plain condition in words and never shows code", () => {
    const source = (condition: string) => `export default function P() { const [identityVerified] = useState(null);
      return ${condition} ? <Skill path="/claim">Claim</Skill> : null; }`;
    expect(locksOf("/claim", source("identityVerified"))[0].sentence).toBe("Unlocks once identity verified.");
    expect(locksOf("/claim", source("identityVerified?.level === 2"))[0].sentence).toBe("Unlocks later in the conversation.");
  });

  it("names the step of a procedure a link sits in", () => {
    const source = `export default () => <Procedure title="File a claim">
      <Step title="Safety"><Text>Is everyone safe?</Text></Step>
      <Step title="Intake"><Skill path="/claims/upload">Upload</Skill></Step>
    </Procedure>;`;
    expect(locksOf("/claims/upload", source).map((lock) => lock.sentence)).toEqual(["Unlocks at the step \u201cIntake\u201d."]);
  });

  it("finds nothing for a link without a condition, or behind a fact known from the start", () => {
    expect(locksOf("/faq", `export default () => <Skill path="/faq">FAQ</Skill>;`)).toEqual([]);
    const fact = `export default function P() { const { open } = useAgentInfo();
      return open ? <Skill path="/faq">FAQ</Skill> : null; }`;
    expect(locksOf("/faq", fact)).toEqual([]);
  });
});

describe("a condition on a shared store", () => {
  const gate = (declaration: string, condition = "done") =>
    parseSkillBlueprint(`export default function P() { ${declaration}
      return ${condition} ? <><Tool name="submit" /><Skill path="/next">Next</Skill></> : <Text>Not yet</Text>; }`);
  const now = (blueprint: ReturnType<typeof gate>, flags: StoreFlags) => {
    const read = { ...blueprint, state: blueprint.state!.withStore(flags) };
    return [toolLocks("/from", read).has("submit"), skillLocks("/next", new Map([["/from", read]])).length > 0];
  };

  it.each([
    "const done = useStore((state) => state.complete);",
    "const { complete: done } = useStore();",
    "const { complete } = useStore(); const done = complete === true;",
  ])("unlocks once the store meets it: %s", (declaration) => {
    const blueprint = gate(declaration);
    expect(now(blueprint, { complete: false })).toEqual([true, true]);
    expect(now(blueprint, { complete: true })).toEqual([false, false]);
    // Not told, or two stores disagree on the name: that is not proof that it is empty.
    expect(now(blueprint, {})).toEqual([false, false]);
    expect(now(blueprint, { other: false })).toEqual([false, false]);
  });

  it("does not lock what a store that starts filled shows from the start", () => {
    const blueprint = gate("const available = useStore((state) => state.available);", "available");
    expect(now(blueprint, { available: true })).toEqual([false, false]);
    expect(now(blueprint, { available: false })).toEqual([true, true]);
  });

  it.each([
    "const done = useStore((state) => state.items.length > 2);",
    "const done = useStore((state) => isReady(state));",
    "const done = useStore(pickDone);",
    "const done = isReady(useStore((state) => state.complete));",
    "const done = useStore();",
    "const done = useLookup();",
    "const [done] = useLookup();",
    "const { done } = useLookup();",
    "const { done } = useAgentInfo();",
  ])("locks nothing when the start is not known: %s", (declaration) => {
    expect(now(gate(declaration), { complete: false, items: "set" })).toEqual([false, false]);
  });

  it("reads an expression on the state", () => {
    const ready = gate("const done = useStore((state) => state.verified && !state.submitted);");
    expect(now(ready, { verified: false, submitted: false })).toEqual([true, true]);
    expect(now(ready, { verified: true, submitted: false })).toEqual([false, false]);
    expect(now(ready, { verified: true })).toEqual([false, false]);
  });

  it("explains a missing tool of an open skill even when the start is not known", () => {
    const blueprint = gate("const done = useLookup();");
    expect(toolLocks("/from", blueprint).has("submit")).toBe(false);
    expect(toolLocks("/from", blueprint, true).has("submit")).toBe(true);
  });

  it("reads a field it is told only to be set", () => {
    const declaration = "const claim = useStore((state) => state.claim);";
    for (const condition of ["claim", "claim !== null", "Boolean(claim)"]) {
      expect(now(gate(declaration, condition), { claim: "set" }), condition).toEqual([false, false]);
      expect(now(gate(declaration, condition), { claim: "empty" }), condition).toEqual([true, true]);
    }
    expect(now(gate(declaration, 'claim === "sent"'), { claim: "set" })).toEqual([false, false]);
  });
});

describe("why a tool is locked", () => {
  const sentences = (source: string) =>
    Object.fromEntries([...toolLocks("/from", parseSkillBlueprint(source))].map(([name, lock]) => [name, lock.sentence]));
  const portal = (test: string) => `export default function P() { const [email, setEmail] = useState("");
    return <>{${test} ? <Tool name="change_address" /> : <Tool name="verify_email" onSubmit={() => setEmail("a")} />}</>; }`;

  it("locks what the conversation has to reach, never what it starts with", () => {
    for (const test of ["email", 'email !== ""', "email.length > 0", "Boolean(email)", "email.trim()"]) {
      expect(sentences(portal(test)), test).toEqual({ change_address: "Unlocks with verify_email." });
    }
  });

  it("takes the side with the tool that moves on as the start when the source does not show it", () => {
    expect(sentences(portal("isMember(email)"))).toEqual({ change_address: "Unlocks with verify_email." });
  });

  it("does not lock a tool the source also shows without a condition", () => {
    const source = `export default function P() { const [done, setDone] = useState(false);
      return <><Tool name="look_up" />{done ? <><Tool name="look_up" /><Tool name="submit" /></> : null}</>; }`;
    expect(sentences(source)).toEqual({ submit: "Unlocks once done." });
  });
});
