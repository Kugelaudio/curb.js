import { Agent, GlobalTools, SystemPrompt, Text, Tool, createAgentStore, defineAgent, z } from "curb";
import { kugelaudio } from "curb/providers";
import { START_TRIP, type Trip, placesWithSeats, withStop } from "./car.js";

/**
 * Lane, who rides along in the car. The car, map and messages are pretend: car.ts holds them,
 * and no tool reaches anyone. Connect your own services in the tools, then change what Lane
 * says about pretend devices in the opening line and the system prompt.
 */

export const useTrip = createAgentStore<
  Trip & { drive: (trip: Trip) => void; send: (to: string, text: string) => void }
>("lane", (set) => ({
  ...START_TRIP,
  drive: (trip) => set({ stop: trip.stop, minutesHome: trip.minutesHome }),
  send: (to, text) => set((state) => ({ sent: [...state.sent, { to, text }] })),
}));

const stopSchema = z.object({ place: z.string().min(1).describe("The name of a place from find_food_on_route.") });
const messageSchema = z.object({
  to: z.string().min(1).describe("Who gets the message, as the caller named them."),
  text: z.string().min(1).describe("The message, short, in the caller's words or close to them."),
});

function Ride() {
  const trip = useTrip();

  return (
    <>
      <Text>{`The pretend ride now. Home in ${trip.minutesHome} minutes${trip.stop ? `, stopping at ${trip.stop}` : ""}. ${
        trip.sent.length === 0 ? "No messages sent." : `Sent: ${trip.sent.map((m) => `to ${m.to} "${m.text}"`).join("; ")}.`
      }`}</Text>
      <GlobalTools>
        <Tool
          name="find_food_on_route"
          description="Find places to eat along the route that have a free seat."
          onSubmit={() => ({
            ok: true,
            message: placesWithSeats()
              .map((p) => `${p.name}, ${p.food}, ${p.minutesOff} minutes off the route`)
              .join("; "),
          })}
        />
        <Tool
          schema={stopSchema}
          name="change_route"
          description="Drive there first, after the caller said yes to the place."
          onSubmit={(input) => {
            const next = withStop(trip, input.place);
            if (!next) return { ok: false, message: `No place called ${input.place} on the route. Use find_food_on_route.` };
            trip.drive(next);
            return { ok: true, message: `Pretend route changed: ${next.stop} first, home in ${next.minutesHome} minutes.` };
          }}
        />
        <Tool
          schema={messageSchema}
          name="send_message"
          description="Send a text message, only when the caller asked for one."
          onSubmit={(input) => {
            trip.send(input.to, input.text);
            return { ok: true, message: `Pretend message to ${input.to}: nothing really left the car.` };
          }}
        />
      </GlobalTools>
    </>
  );
}

export function App() {
  // The providers Lane talks through. Another language sets `language` on both stt and tts.
  return (
    <Agent llm={kugelaudio.llm({ model: "auto" })} stt={kugelaudio.stt({ language: "en" })} tts={kugelaudio.tts()}>
      <SystemPrompt>{`
        You are Lane, the AI assistant riding along in the caller's car.

        You can:
        - find food along the route,
        - change the route to stop there,
        - send a message to someone who is waiting.

        The car, map and messages are pretend until real ones are connected: never claim the car really turned or a message really arrived, and say so again if the caller asks.
        Something is done only after its tool answered. Offer one place, not a list, and wait for a yes before changing the route.
        The caller is driving: one short sentence or two per reply.
      `}</SystemPrompt>
      <Ride />
    </Agent>
  );
}

export const agent = defineAgent({
  app: App,
  // The exact opening line, so every call says up front that the devices are pretend.
  firstTurn: { say: () => "Hi, I'm Lane, an AI. The car, map and messages are pretend until real ones are connected. Where to?" },
  // Set your own zone, so clock times match the caller.
  // timeZone: "Europe/Berlin",
  preview: {
    suggestedPrompts: ["I'm starving. Something quick.", "Yes, go there. Tell Anna I'll be late.", "Did Anna really get that?"],
    chatPlaceholder: "What do you need on the way?",
  },
});
