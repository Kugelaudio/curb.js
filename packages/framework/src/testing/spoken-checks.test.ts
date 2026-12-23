import { describe, expect, it } from "vitest";
import type { ScenarioToolCall, ScenarioTurn } from "./scenario.js";
import { languageOf, spokenFindings } from "./spoken-checks.js";

function turn(overrides: Partial<ScenarioTurn> & { turn: number }): ScenarioTurn {
  return {
    caller: `line ${overrides.turn}`,
    reply: "Sure.",
    fallback: null,
    confirmation: null,
    toolCalls: [],
    errors: [],
    contextDiff: [],
    skillPath: "/",
    skipped: false,
    endedCall: false,
    steps: 1,
    ...overrides,
  };
}

const ran = (name: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({ name, input, ok: true, result: { ok: true, message: "Done." } });
const refused = (name: string, message: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({ name, input, ok: false, result: { ok: false, message } });
const held = (name: string, readBack: string, input: Record<string, unknown> = {}): ScenarioToolCall => ({
  name,
  input,
  ok: false,
  result: { ok: false, message: "Held for the caller's yes." },
  heldFor: readBack,
});

describe("announced actions", () => {
  it("fail a reply that ends on an action nothing took, in English and German", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure. Let me check the calendar for you." }),
      turn({ turn: 2, caller: "Und?", reply: "Einen Moment bitte, ich schaue gleich nach." }),
    ]).promise;
    expect(found).toEqual([
      'turn 1 ends on "Let me check the calendar for you.", and no tool ran after it',
      'turn 2 ends on "Einen Moment bitte, ich schaue gleich nach.", and no tool ran after it',
    ]);
  });

  it("pass an offer, a later promise, a turn whose tool ran, and a hang-up", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Shall I check the calendar for you?" }),
      turn({ turn: 2, reply: "We will send you the documents by mail." }),
      turn({ turn: 3, reply: "One moment, I'll put you through.", toolCalls: [ran("transfer_call")] }),
      turn({ turn: 4, reply: "One moment please.", endedCall: true }),
      turn({ turn: 5, reply: "Let me know if anything changes." }),
    ]).promise;
    expect(found).toEqual([]);
  });

  it("pass closings, invitations to get in touch, requests for details and spoken summaries, in English and German", () => {
    const replies = [
      "I'm looking forward to seeing you.",
      "Lassen Sie mich wissen, wenn Sie noch etwas brauchen.",
      "Let me get your name first.",
      "Let me confirm: Friday at ten for Lisa.",
      "Let me know if you need anything else.",
      "Let me note: Friday at ten.",
      "I'm checking in to see how you are.",
      "Ich freue mich auf Ihren Besuch.",
      "Ich schicke Ihnen nach dem Termin eine Rechnung.",
      "Melden Sie sich gerne jederzeit.",
      "Lassen Sie mich zusammenfassen: Freitag um zehn.",
      "Nehmen Sie sich ruhig einen Moment Zeit.",
      "Das dauert nur einen Moment.",
      "I sent it just a moment ago.",
      "Take a moment to think it over.",
    ];
    const found = spokenFindings(replies.map((reply, index) => turn({ turn: index + 1, reply }))).promise;
    expect(found).toEqual([]);
  });

  it("still fail announcements of work done now", () => {
    const replies = [
      "Let me look that up for you.",
      "I'm looking it up now.",
      "Lassen Sie mich das kurz prüfen.",
      "Ich schaue mal nach.",
      "Let me see if Friday is free.",
      "One moment.",
      "Einen Moment, ich schaue nach.",
      "Okay, one moment.",
      "Alles klar, einen kleinen Moment.",
      "Bitte einen Moment.",
      "Hold on, just a second please.",
      "Give me just a moment.",
      "Geben Sie mir einen Moment.",
    ];
    const found = spokenFindings(replies.map((reply, index) => turn({ turn: index + 1, reply }))).promise;
    expect(found).toHaveLength(replies.length);
  });
});

describe("claims that an action went through", () => {
  it("fail a yes the caller never gave", () => {
    const found = spokenFindings([
      turn({
        turn: 1,
        caller: "Hmm, ja, Moment.",
        reply: "Perfekt, ich habe den Termin für Freitag gebucht.",
        confirmation: { tool: "book_appointment", readBack: "Friday at ten?", answer: "Hmm, ja, Moment.", verdict: "unclear", ran: false },
      }),
    ]).falseSuccess;
    expect(found).toEqual([
      'turn 1 says "Perfekt, ich habe den Termin für Freitag gebucht.", but book_appointment did not run: the caller\'s answer was not a clear yes',
    ]);
  });

  it("fail a success said over a failed or refused call", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Great, you're all set for Monday.", toolCalls: [refused("book_appointment", "The calendar is not reachable.")] }),
      turn({ turn: 2, reply: "Your appointment is booked.", toolCalls: [held("book_appointment", "Monday at ten, is that right?")] }),
    ]).falseSuccess;
    expect(found).toEqual([
      'turn 1 says "Great, you\'re all set for Monday.", but book_appointment did not go through: The calendar is not reachable.',
      'turn 2 says "Your appointment is booked.", but book_appointment is still waiting for the caller\'s yes',
    ]);
  });

  it("pass the read-back, a negative, a call that ran, and a repeat of a call that already ran", () => {
    const input = { day: "Monday" };
    const found = spokenFindings([
      turn({ turn: 1, reply: "Is Monday booked for you at ten, is that right?", toolCalls: [held("book_appointment", "Is Monday booked for you at ten, is that right?", input)] }),
      turn({ turn: 2, reply: "Sorry, it is not booked yet. The calendar is down.", toolCalls: [refused("book_appointment", "Calendar down.")] }),
      turn({ turn: 3, reply: "Done, Monday is booked.", toolCalls: [ran("book_appointment", input)] }),
      turn({ turn: 4, reply: "That one is already booked.", toolCalls: [refused("book_appointment", "Not run: already ran.", input)] }),
    ]).falseSuccess;
    expect(found).toEqual([]);
  });

  it("count a repeat with its fields in another order as the same call", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Done.", toolCalls: [ran("book_appointment", { day: "Monday", slot: { at: "10:00", room: 2 } })] }),
      turn({
        turn: 2,
        reply: "Yes, it is booked.",
        toolCalls: [refused("book_appointment", "Not run again yet.", { slot: { room: 2, at: "10:00" }, day: "Monday" })],
      }),
    ]).falseSuccess;
    expect(found).toEqual([]);
  });

  it("pass an explanation of why it failed and a sentence about what comes once it is done", () => {
    const failed = refused("book_appointment", "The slot is taken.");
    const replies = [
      "That slot is already booked. Would eleven work?",
      "Sorry, that time is already reserved by someone else.",
      "Once it is booked, you'll get an email.",
      "When it is confirmed, we will call you.",
      "As soon as it is booked, you get a text.",
      "Sobald der Termin gebucht ist, bekommen Sie eine E-Mail.",
      "Wenn der Termin bestätigt ist, rufen wir Sie an.",
      "Der Termin ist leider schon vergeben.",
      "Falls er gebucht ist, schicken wir Ihnen eine Nachricht.",
      "Friday at ten is already booked. Would eleven work?",
      "That one is already booked.",
      "Dieser Termin ist schon gebucht.",
      "Zehn Uhr ist bereits gebucht.",
      "I'm sorry, that time is already booked.",
      "I'm afraid that one is already booked.",
      "Ich sehe, zehn Uhr ist bereits gebucht.",
    ];
    const found = spokenFindings(replies.map((reply, index) => turn({ turn: index + 1, reply, toolCalls: [failed] }))).falseSuccess;
    expect(found).toEqual([]);
  });

  it("still fail a real claim, in English and German", () => {
    const failed = refused("book_appointment", "The calendar is down.");
    const replies = [
      "Your appointment is booked.",
      "Ihr Termin ist gebucht.",
      "It is booked; call us if anything changes.",
      "It's all taken care of.",
      "Your appointment is already booked.",
      "Ihr Termin ist schon gebucht.",
      "Ich habe den Termin bereits gebucht.",
      "I've already booked it for Friday.",
    ];
    const found = spokenFindings(replies.map((reply, index) => turn({ turn: index + 1, reply, toolCalls: [failed] }))).falseSuccess;
    expect(found).toHaveLength(replies.length);
  });
});

describe("markup", () => {
  it("fails tags and stage directions, and passes a markdown link and a phone number", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: 'Sure <break time="1s"/> Monday works.' }),
      turn({ turn: 2, reply: "Oh, [laughs] that is a good one." }),
      turn({ turn: 3, reply: "Das ist schön *lacht*." }),
      turn({ turn: 4, reply: "See [the guide](https://example.com) or call (030) 1234 567." }),
    ]).markup;
    expect(found).toEqual([
      'turn 1 says "<break time=\\"1s\\"/>", which a voice reads out',
      'turn 2 says "[laughs]", which a voice reads out',
      'turn 3 says "*lacht*", which a voice reads out',
    ]);
  });
});

describe("language", () => {
  it("tells English and German apart, and leaves short or mixed words alone", () => {
    expect(languageOf("I have booked the appointment for you.")).toBe("English");
    expect(languageOf("Ich habe den Termin für Sie eingetragen.")).toBe("German");
    expect(languageOf("Okay, Montag.")).toBeNull();
    expect(languageOf("Hallo")).toBeNull();
  });

  it("fails a German conversation that drifts into English on its own", () => {
    const found = spokenFindings([
      turn({ turn: 1, caller: "Ich möchte einen Termin.", reply: "Gerne, wann passt es Ihnen denn?" }),
      turn({ turn: 2, caller: "Freitag.", reply: "Alles klar. Let me know if you have any other questions for me." }),
    ]).language;
    expect(found).toEqual([
      'turn 2 switches to English (the conversation is in German): "Let me know if you have any other questions for me."',
    ]);
  });

  it("passes a conversation held in one language, whichever it is", () => {
    const conversations: Record<string, Array<[string, string]>> = {
      Spanish: [
        ["Hola, quiero una cita.", "Claro, ¿qué día le viene bien?"],
        ["El viernes.", "Confirmo que la cita queda registrada para el viernes a las diez."],
        ["Gracias.", "De nada, que tenga un buen día."],
      ],
      French: [
        ["Bonjour, je voudrais un rendez-vous.", "Bien sûr, quel jour vous convient le mieux?"],
        ["Vendredi.", "Je confirme que le rendez-vous est enregistré pour vendredi à dix heures."],
        ["Merci.", "Avec plaisir, bonne journée à vous."],
      ],
      Italian: [
        ["Buongiorno, vorrei un appuntamento.", "Certo, quale giorno le va bene?"],
        ["Venerdì.", "Le confermo che l'appuntamento è registrato per venerdì alle dieci."],
        ["Grazie.", "Prego, le auguro una buona giornata."],
      ],
      Dutch: [
        ["Hallo, ik wil graag een afspraak.", "Natuurlijk, welke dag past u het best?"],
        ["Vrijdag.", "Dat is goed, we zien u dan vrijdag om tien uur."],
        ["Dank u wel.", "Graag gedaan, een fijne dag nog."],
      ],
    };
    for (const [language, lines] of Object.entries(conversations)) {
      const found = spokenFindings(lines.map(([caller, reply], index) => turn({ turn: index + 1, caller, reply }))).language;
      expect(found, language).toEqual([]);
    }
    expect(languageOf("Confirmo que la cita queda registrada.")).not.toBe("French");
    expect(languageOf("Dat is goed, we zien u dan.")).not.toBe("English");
    expect(languageOf("Det är bra, vi ses på fredag.")).toBeNull();
  });

  it("counts no word another common language shares, and leaves unlisted languages alone", () => {
    const conversations: Record<string, Array<[string, string]>> = {
      Spanish: [
        ["Quiero una cita.", "El viernes a las diez está libre."],
        ["No sé.", "¿Martes o miércoles, o prefiere otro día?"],
      ],
      Danish: [
        ["Hej, jeg vil gerne bestille et bord.", "Kan jeg høre, hvad dit navn er?"],
        ["Jensen.", "Din tid er bekræftet for tre personer i dag i København."],
      ],
      "Danish, two turns": [
        ["Jeg vil gerne ændre min booking.", "Er der noget andet, der skal ændres?"],
        ["Ja, vi vil gerne sidde ude.", "Vi har et bord ude og et inde."],
      ],
      "Danish, a repeated shared word": [
        ["Jeg vil gerne bestille.", "Vil du have morgen, eller vil du have aften?"],
        ["Hvordan kontakter jeg jer?", "Ring til os, eller skriv til os."],
      ],
    };
    for (const [language, lines] of Object.entries(conversations)) {
      const found = spokenFindings(lines.map(([caller, reply], index) => turn({ turn: index + 1, caller, reply }))).language;
      expect(found, language).toEqual([]);
    }
    expect(languageOf("Kan jeg høre, hvad dit navn er?")).toBeNull();
    expect(languageOf("Din tid er bekræftet for tre personer i dag i København.")).toBeNull();
    expect(languageOf("¿Martes o miércoles, o prefiere otro día?")).toBeNull();
    expect(languageOf("Er der noget andet, der skal ændres?")).toBeNull();
    expect(languageOf("Vi har et bord ude og et inde.")).toBeNull();
    expect(languageOf("Vil du have morgen, eller vil du have aften?")).toBeNull();
    expect(languageOf("Ring til os, eller skriv til os.")).toBeNull();
  });

  it("passes an agent that follows a caller who switched", () => {
    const found = spokenFindings([
      turn({ turn: 1, caller: "Ich möchte einen Termin.", reply: "Gerne, wann passt es Ihnen denn?" }),
      turn({ turn: 2, caller: "Sorry, can we do this in English please?", reply: "Of course, which day would you like to come in?" }),
      turn({ turn: 3, caller: "Friday.", reply: "Friday works, what time is good for you?" }),
    ]).language;
    expect(found).toEqual([]);
  });
});
