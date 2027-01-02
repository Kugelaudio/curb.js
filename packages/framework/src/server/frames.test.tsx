import { describe, expect, it } from "vitest";
import { Agent, AgentSiteRuntime, Text, Tool, useRouter } from "../index.js";
import { contextFrame } from "./frames.js";

describe("the skills read earlier in a context frame", () => {
  it("leaves out a skill dropped at the loaded-skills limit, also while the tool that dropped it still runs", async () => {
    let finish = () => {};
    const running = new Promise<void>((resolve) => (finish = resolve));
    function Intake() {
      const router = useRouter();
      return (
        <agent-page path="/intake" title="Intake">
          <Tool
            name="start_review"
            description="Move to review."
            onSubmit={async () => {
              router.push("/review");
              await running;
              return { ok: true, message: "Review started." };
            }}
          />
        </agent-page>
      );
    }
    const runtime = new AgentSiteRuntime(
      <Agent>
        <agent-page path="/status" title="Status">
          <Text>Ask for the claim number.</Text>
        </agent-page>
        <agent-page path="/cover" title="Cover">
          <Text>Answer from the policy.</Text>
        </agent-page>
        <Intake />
        <agent-page path="/review" title="Review">
          <Text>Review the claim.</Text>
        </agent-page>
      </Agent>,
      { maxLoadedSkills: 3 },
    );
    const readPaths = () => Object.keys(contextFrame(runtime).readPages ?? {});
    for (const path of ["/status", "/cover", "/intake"]) runtime.loadSkill(path);
    expect(readPaths()).toEqual(["/status", "/cover"]);

    // The tool opened a fourth skill, so the first is dropped, but the context still lists it
    // until the call ends. A tab that connects now asks for a frame.
    const call = runtime.callTool("start_review");
    expect(runtime.snapshot().context.loadedSkills.map(({ path }) => path)).toContain("/status");
    expect(readPaths()).toEqual(["/cover"]);

    finish();
    await call;
    expect(runtime.snapshot().context.path).toBe("/review");
    expect(readPaths()).toEqual(["/cover", "/intake"]);
  });
});
