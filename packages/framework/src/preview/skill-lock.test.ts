import { describe, expect, it } from "vitest";
import { parseSkillBlueprint } from "./skill-blueprint.js";
import { skillLocks } from "./skill-lock.js";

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
    const source = (condition: string) => `export default function P() { const identityVerified = useLookup();
      return ${condition} ? <Skill path="/claim">Claim</Skill> : null; }`;
    expect(locksOf("/claim", source("identityVerified"))[0].sentence).toBe("Unlocks once identity verified.");
    expect(locksOf("/claim", source("identityVerified.level > 2"))[0].sentence).toBe("Unlocks later in the conversation.");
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
