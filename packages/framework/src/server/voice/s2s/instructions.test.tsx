import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAgentStore } from "../../../agent-state.js";
import { Agent, GlobalTools, Instruction, Skill, Skills, SystemPrompt, Text, Tool } from "../../../components.js";
import { openai, type S2sDescriptor } from "../../../providers.js";
import { agentAppElement, type AgentRoute } from "../../../routing.js";
import { AgentSiteRuntime } from "../../../runtime.js";
import { voiceInstructions } from "./instructions.js";

/**
 * What a speech-to-speech model is told before the call's first turn: every skill and tool the
 * back office has, a skill linked only later included, in the agent's language.
 */

const useCaller = createAgentStore<{ verified: boolean }>("s2s-instructions-caller", () => ({ verified: false }));

const LONG = `Look up an order. ${"It reads the order's whole history. ".repeat(12)}`;

function Verify() {
  return (
    <>
      <Tool name="verify_caller" description="Check the caller's customer number." schema={z.object({ number: z.string() })} onSubmit={() => ({ ok: true })} />
      <Skills>
        <Skill path="/opening-hours" description="When the branches are open.">
          Opening hours
        </Skill>
      </Skills>
    </>
  );
}
function ChangeAddress() {
  return <Tool name="change_address" description={LONG} schema={z.object({ street: z.string() })} onSubmit={() => ({ ok: true })} />;
}
function OpeningHours() {
  return <>Monday to Friday, 9 to 5.</>;
}
const routes: AgentRoute[] = [
  { path: "/verify", Component: Verify, meta: { title: "Verify the caller" } },
  { path: "/change-address", Component: ChangeAddress, meta: { title: "Change the address", description: "A verified caller's new address." } },
  { path: "/opening-hours", Component: OpeningHours },
];

function App({ s2s, facts, rule = "Verify the caller first." }: { s2s: S2sDescriptor; facts?: string; rule?: string }) {
  const verified = useCaller((state) => state.verified);
  return (
    <Agent s2s={s2s}>
      <SystemPrompt>You answer the phone at a bank.</SystemPrompt>
      {facts ? (
        <>
          <Instruction>{rule}</Instruction>
          <Text>{facts}</Text>
        </>
      ) : null}
      <Skills>
        {verified ? <Skill path="/change-address">Change the address</Skill> : <Skill path="/verify">Verify the caller</Skill>}
      </Skills>
      <GlobalTools>
        <Tool name="request_callback" description="Have an adviser call back." schema={z.object({ phone: z.string() })} onSubmit={() => ({ ok: true })} />
      </GlobalTools>
    </Agent>
  );
}

/** The agent as a host builds it: the routes' paths and `meta` as its skills. Not the
 * opening-hours skill, which only `/verify` links to. */
function runtimeOf(s2s: S2sDescriptor, facts?: string, rule?: string) {
  const Site = () => <App s2s={s2s} {...(facts ? { facts } : {})} {...(rule ? { rule } : {})} />;
  const runtime = new AgentSiteRuntime(({ path, loadedPaths }) => agentAppElement(Site, { path, loadedPaths, routes }), {
    skills: routes.slice(0, 2).map((route) => ({ path: route.path, ...route.meta })),
  });
  runtime.setEndCallRequest(() => {});
  return runtime;
}

describe("the instructions of <Agent s2s>", () => {
  it("list every skill with its tools before any opens: one shown only later, one only a skill links to", () => {
    const runtime = runtimeOf(openai.live());
    expect(runtime.skillCatalog()).toEqual({
      tools: [{ name: "request_callback", description: "Have an adviser call back." }],
      skills: [
        { path: "/verify", label: "Verify the caller", tools: [{ name: "verify_caller", description: "Check the caller's customer number." }] },
        {
          path: "/change-address",
          label: "Change the address",
          description: "A verified caller's new address.",
          tools: [{ name: "change_address", description: LONG }],
        },
        { path: "/opening-hours", label: "Opening hours", description: "When the branches are open.", tools: [] },
      ],
    });
  });

  it("leave the conversation as it was: no skill loaded, no context event", () => {
    const runtime = runtimeOf(openai.live());
    const before = runtime.snapshot();
    voiceInstructions(runtime);
    const after = runtime.snapshot();
    expect(after.context.loadedSkills).toEqual([]);
    expect(after.events).toEqual(before.events);
    expect(after.agentContext).toEqual(before.agentContext);
  });

  it("put the hand-over list right under its title: answers first, tools by name under their skill", () => {
    const instructions = voiceInstructions(runtimeOf(openai.live()));
    const list = instructions.slice(instructions.indexOf("The back office does this:\n"));
    expect(list.split("\n")).toEqual([
      "The back office does this:",
      "- The caller's answer to a question the back office asked, even a short yes or no, a name, a number or a date: hand it over, the back office is waiting for it.",
      "- Ending the call, when the caller is finished or says goodbye.",
      "- request_callback: Have an adviser call back.",
      "- Verify the caller",
      "  - verify_caller: Check the caller's customer number.",
      "- Change the address: A verified caller's new address.",
      // A description longer than an item keeps its whole sentences that fit.
      expect.stringMatching(/^ {2}- change_address: Look up an order\.( It reads the order's whole history\.){8}$/),
      "- Opening hours: When the branches are open.",
      "",
      expect.stringMatching(/^Anything on this list you always hand over, .* say right away that you have no information on it\./),
    ]);
    expect(instructions.startsWith("You answer the phone at a bank.\n\n")).toBe(true);
    // The framework's own tools are not work to hand over.
    expect(instructions).not.toMatch(/read_skill|end_call/);
    // No language named: nothing tells the model which one to speak.
    expect(instructions).not.toContain("Speak English");
  });

  it("give the model the agent's root rules and facts, between its prompt and the list", () => {
    const instructions = voiceInstructions(runtimeOf(openai.live(), "The branch is at Main Street 1."));
    const order = [
      "You answer the phone at a bank.",
      "What applies on this call:\nVerify the caller first.",
      "Main Street 1.",
      "When a step above names a tool or a skill, hand that step over.",
      "The back office does this:",
    ];
    const at = order.map((part) => instructions.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // A skill's own content stays with the back office until it opens, and so do llm's rules.
    expect(instructions).not.toContain("Monday to Friday");
    const bare = voiceInstructions(runtimeOf(openai.live()));
    expect(bare).not.toContain("What applies on this call");
    expect(bare).not.toContain("When a step above names a tool");
  });

  it("give the model the whole root, however long", () => {
    const facts = Array.from({ length: 400 }, (_, at) => `Fact number ${at} is true.`).join(" ");
    expect(facts.length).toBeGreaterThan(6000);
    const instructions = voiceInstructions(runtimeOf(openai.live(), facts));
    expect(instructions).toContain(`Verify the caller first.\n${facts}\n\nA back office works behind you`);
    expect(instructions).not.toContain("…");
    expect(instructions).toContain("- request_callback: Have an adviser call back.");
  });

  it.each(["en", "de", "fr", "it", "es", "pt", "nl", "pl", "ro"])("have wording of their own in %s", (language) => {
    const instructions = voiceInstructions(runtimeOf(openai.live({ language }), "A fact."));
    expect(instructions).toContain("- request_callback: Have an adviser call back.");
    expect(instructions.includes("What applies on this call:")).toBe(language === "en");
  });

  it.each(["en", "de", "fr", "it", "es", "pt", "nl", "pl", "ro"])(
    "keep the back office's list what the endpoint reads as it in %s, under a root that starts with bullets",
    (language) => {
      const rule = "- Greet the caller.\n- Voice Agent Design: a tool for conversational design.";
      const instructions = voiceInstructions(runtimeOf(openai.live({ language }), "- Pricing: per minute.", rule));
      expect(instructions).toMatch(/:\n- Greet the caller\.\n/);
      const work = namedWork(instructions);
      expect(work).toContain("request_callback: Have an adviser call back.");
      expect(work.some((item) => item.includes("Voice Agent Design"))).toBe(false);
    },
  );

  it("are in the call's language throughout, and say to speak it", () => {
    const instructions = voiceInstructions(runtimeOf(openai.live({ language: "de-DE" })));
    expect(instructions).toContain("Sprich mit dem Anrufer Deutsch. Hinter dir arbeitet ein Backoffice:");
    expect(instructions).toContain("Das Backoffice übernimmt:\n- Die Antwort des Anrufers auf eine Frage des Backoffice");
    // Curb's part, up to the agent's own tools, which are written as the agent wrote them.
    const curbs = instructions.slice(instructions.indexOf("\n\n"), instructions.indexOf("- request_callback"));
    expect(curbs).not.toMatch(/back office|hand over|caller/i);
    expect(runtimeOf(openai.live({ language: "de-DE" })).settings.language()).toBe("de");
  });

  it("stay English for a language the framework has no wording for, and say which one to speak", () => {
    const instructions = voiceInstructions(runtimeOf(openai.realtime({ language: "ja" })));
    expect(instructions).toContain("Speak Japanese with the caller. A back office works behind you:");
    expect(instructions).toContain("The back office does this:");
  });
});

/** `s2s-ingress`'s `client_backend.named_work()`: the list items right after the first line about a
 * back office or tools that introduces work, which the endpoint declares as the back office's
 * tools. A list that comes first wins, so a root of bullets under such a line would replace it. */
function namedWork(instructions: string): string[] {
  const backOffice = /back[- ]?office|backend|\btools?\b|werkzeug/i;
  const introduces = /\b(?:can|could|handles?|listed|lists?|following|below|kann|können|erledigt|folgende\w*)\b|:\s*$/i;
  const work: string[] = [];
  let listing = false;
  for (const line of instructions.split("\n")) {
    const item = /^\s*[-*•]\s+(\S.*?)\s*$/.exec(line);
    if (item && listing) work.push(item[1]!);
    else if (!item && line.trim()) listing = backOffice.test(line) && introduces.test(line) && work.length === 0;
  }
  return work;
}
