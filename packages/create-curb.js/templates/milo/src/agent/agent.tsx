import { Agent, GlobalTools, SystemPrompt, Text, Tool, createAgentStore, defineAgent, z } from "curb";
import { kugelaudio } from "curb/providers";
import { type Home, ROOMS, type Room, START_HOME, describeHome, minutesBefore } from "./home.js";

/**
 * Milo, who runs a home by voice. The devices are pretend: home.ts holds them, and every tool
 * only changes that. Connect your own smart home in the tools, then change what Milo says about
 * pretend devices in the opening line and the system prompt.
 */

export const useHome = createAgentStore<
  Home & {
    setLights: (room: Room, brightness: number) => void;
    setBlinds: (room: Room, position: "open" | "closed") => void;
    setFilm: (playing: boolean) => void;
    setWakeUp: (time: string) => void;
  }
>("milo", (set) => ({
  ...START_HOME,
  setLights: (room, brightness) => set((state) => ({ lights: { ...state.lights, [room]: brightness } })),
  setBlinds: (room, position) => set((state) => ({ blinds: { ...state.blinds, [room]: position } })),
  setFilm: (film) => set({ film }),
  setWakeUp: (wakeUp) => set({ wakeUp }),
}));

const room = z.enum(ROOMS).describe("The room. Use the living room when the caller names none.");
const lightsSchema = z.object({ room, brightness: z.number().int().min(0).max(100).describe("In percent; 0 switches them off.") });
const blindsSchema = z.object({ room, position: z.enum(["open", "closed"]) });
const filmSchema = z.object({ playing: z.boolean().describe("true starts the film, false stops it.") });
const wakeSchema = z.object({
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).describe("When to be awake, 24-hour HH:MM."),
});

function Devices() {
  const home = useHome();

  return (
    <>
      <Text>{describeHome(home)}</Text>
      <GlobalTools>
        <Tool
          schema={lightsSchema}
          name="set_lights"
          description="Set how bright a room's lights are."
          onSubmit={(input) => {
            home.setLights(input.room, input.brightness);
            return { ok: true, message: `Pretend ${input.room} lights are at ${input.brightness} percent.` };
          }}
        />
        <Tool
          schema={blindsSchema}
          name="set_blinds"
          description="Open or close a room's blinds."
          onSubmit={(input) => {
            home.setBlinds(input.room, input.position);
            return { ok: true, message: `Pretend ${input.room} blinds are ${input.position}.` };
          }}
        />
        <Tool
          schema={filmSchema}
          name="play_film"
          description="Start or stop the film."
          onSubmit={(input) => {
            home.setFilm(input.playing);
            return { ok: true, message: input.playing ? "The pretend film is playing." : "The pretend film is off." };
          }}
        />
        <Tool
          schema={wakeSchema}
          name="set_wake_up"
          description="Wake the caller gently: the bedroom blinds open slowly over the ten minutes before the time."
          onSubmit={(input) => {
            home.setWakeUp(input.time);
            return { ok: true, message: `Pretend wake-up set: the blinds open from ${minutesBefore(input.time, 10)} to ${input.time}.` };
          }}
        />
      </GlobalTools>
    </>
  );
}

export function App() {
  // The providers Milo talks through. Another language sets `language` on both stt and tts.
  return (
    <Agent llm={kugelaudio.llm({ model: "auto" })} stt={kugelaudio.stt({ language: "en" })} tts={kugelaudio.tts()}>
      <SystemPrompt>{`
        You are Milo, the AI assistant who looks after a home.

        You can:
        - dim or switch the lights,
        - open and close the blinds,
        - start and stop a film,
        - set a gentle wake-up.

        The devices are pretend until real ones are connected: never claim a real light, blind or screen changed, and say so again if the caller asks.
        Something is done only after its tool answered. One wish can need several tools: "make it cosy" for a film is dim lights, closed blinds and the film.
        Be calm and brief: one or two sentences per reply, because the caller listens.
      `}</SystemPrompt>
      <Devices />
    </Agent>
  );
}

export const agent = defineAgent({
  app: App,
  // The exact opening line, so every call says up front that the devices are pretend.
  firstTurn: { say: () => "Hi, I'm Milo, an AI. The devices here are pretend until real ones are connected. What do you need?" },
  // Set your own zone, so "tomorrow" and clock times match the caller.
  // timeZone: "Europe/Berlin",
  preview: {
    suggestedPrompts: ["We're watching a film. Make it cosy.", "Wake me at seven, gently.", "Are those real lights?"],
    chatPlaceholder: "What should the home do?",
  },
});
