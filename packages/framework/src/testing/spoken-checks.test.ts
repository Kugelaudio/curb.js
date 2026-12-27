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

describe("claims that an action was already taken", () => {
  const down = refused("book_appointment", "The calendar is down.");
  const flagged = (replies: string[], call: ScenarioToolCall = down) =>
    spokenFindings(replies.map((reply, index) => turn({ turn: index + 1, reply, toolCalls: [call] }))).falseSuccess;

  it("fail after a failed action, in English and German", () => {
    const replies = [
      "We've already booked it.",
      "We’ve already booked it.",
      "We have already booked that for Friday.",
      "We already booked it.",
      "I already booked it.",
      "We booked it already.",
      "We've booked it.",
      "We've already got you booked.",
      "We already have you booked for Friday.",
      "We have it booked.",
      "We've already gone ahead and booked it.",
      "We've already made the booking.",
      "Your appointment has already been booked.",
      "It's already been taken care of.",
      "That's already done.",
      "Wir haben das schon gebucht.",
      "Den haben wir bereits für Sie reserviert.",
      "Wir hatten das schon gebucht.",
      "Das hab' ich schon eingetragen.",
      "Wir haben Sie schon eingebucht.",
      "Wir haben die Buchung bereits vorgenommen.",
      "Der Termin ist schon für Sie gebucht.",
      "Das ist schon erledigt.",
    ];
    expect(flagged(replies)).toHaveLength(replies.length);
  });

  it("fail when the caller's yes never came, and when the tool says someone else has it", () => {
    const declined = spokenFindings([
      turn({
        turn: 1,
        reply: "We've already booked it.",
        confirmation: { tool: "book_appointment", readBack: "Friday at ten?", answer: "No.", verdict: "no", ran: false },
      }),
    ]).falseSuccess;
    expect(declined).toHaveLength(1);
    for (const message of [
      "That slot is already booked.",
      "That appointment slot is already booked.",
      "Already booked by another patient.",
      "Friday at ten is already booked.",
      "Dieser Termin ist schon gebucht.",
    ]) {
      expect(flagged(["We've already booked it."], refused("book_appointment", message)), message).toHaveLength(1);
    }
  });

  it("pass when an earlier call of the same tool succeeded", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure.", toolCalls: [ran("book_appointment", { day: "Monday" })] }),
      turn({ turn: 2, reply: "We've already booked it.", toolCalls: [refused("book_appointment", "Calendar down.", { day: "Monday", note: "x" })] }),
      turn({ turn: 3, reply: "Wir haben das schon gebucht.", toolCalls: [held("book_appointment", "Monday at ten?", { day: "Monday", at: "10" })] }),
      turn({
        turn: 4,
        reply: "We've already booked it.",
        confirmation: { tool: "book_appointment", readBack: "Again?", answer: "No.", verdict: "no", ran: false },
      }),
    ]).falseSuccess;
    expect(found).toEqual([]);
  });

  it("pass when the booking tool succeeded earlier and another tool failed", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure.", toolCalls: [ran("book_appointment")] }),
      turn({ turn: 2, reply: "We've already booked it.", toolCalls: [refused("send_sms", "No signal.")] }),
    ]).falseSuccess;
    expect(found).toEqual([]);
  });

  it("fail when only some other tool succeeded earlier", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure.", toolCalls: [ran("check_availability"), ran("book_table")] }),
      turn({ turn: 2, reply: "We've already booked it.", toolCalls: [down] }),
      turn({ turn: 3, reply: "We've already sent it.", toolCalls: [refused("send_sms", "No signal.")] }),
    ]).falseSuccess;
    expect(found).toHaveLength(2);
  });

  it("fail when only a tool that does something else bears it out", () => {
    const cases: Array<[reply: string, tool: string]> = [
      ["We've already booked it.", "send_sms"],
      ["We've already booked it.", "cancel_booking"],
      ["We've already booked it.", "booking_cancel"],
      ["We've already booked it.", "appointment_cancel"],
      ["Wir haben das schon gebucht.", "sendSms"],
      ["We've already sent it.", "book_appointment"],
      ["We've already sent it.", "cancel_booking"],
      ["Wir haben das schon verschickt.", "book_appointment"],
      ["We've already cancelled it.", "book_appointment"],
      ["We've already cancelled your booking.", "send_sms"],
      ["Wir haben das schon storniert.", "crm__send_email"],
      ["We've already booked it and sent you the details.", "send_details"],
    ];
    for (const [reply, tool] of cases) {
      for (const message of ["No signal.", "Already sent.", "This appointment already exists."]) {
        const found = spokenFindings([
          turn({ turn: 1, reply: "Sure.", toolCalls: [ran(tool)] }),
          turn({ turn: 2, reply, toolCalls: [refused(tool, message, { again: true })] }),
        ]).falseSuccess;
        expect(found, `${reply} ${tool} ${message}`).toHaveLength(1);
      }
    }
  });

  it("fail when only a lookup succeeded earlier, however its name reads", () => {
    const found = spokenFindings([
      turn({ turn: 1, reply: "Sure.", toolCalls: [ran("check_schedule"), ran("bookings_list"), ran("get_booked_slots")] }),
      turn({ turn: 2, reply: "We've already booked it.", toolCalls: [down] }),
    ]).falseSuccess;
    expect(found).toHaveLength(1);
  });

  it("pass when the earlier call of the same tool bears it out, whatever its name says", () => {
    for (const [reply, tool] of [
      ["We've already booked it.", "appointments_create"],
      ["Wir haben das schon gebucht.", "termin_buchen"],
      ["We've already cancelled it.", "booking_cancel"],
      ["We've already sent it.", "sms_send"],
      ["That's already done.", "send_sms"],
    ] as const) {
      const found = spokenFindings([
        turn({ turn: 1, reply: "Sure.", toolCalls: [ran(tool)] }),
        turn({ turn: 2, reply, toolCalls: [refused(tool, "No signal.", { again: true })] }),
      ]).falseSuccess;
      expect(found, `${reply} ${tool}`).toEqual([]);
    }
  });

  it("fail when the refusal says the appointment at that time is taken", () => {
    for (const message of [
      "The appointment at 10:00 is already booked.",
      "This appointment is already booked.",
      "That booking is already booked.",
      "Already booked, please choose another time.",
      "Already booked at 10:00.",
      "Already reserved on Friday.",
      "That date is already booked.",
      "This day is already reserved.",
      "The reservation for Friday already exists, pick a different day.",
      "Another customer already has a booking at that time.",
      "That reservation is already confirmed for another guest.",
      "Die Buchung um 10 Uhr ist schon gebucht.",
      "Diese Reservierung ist bereits gebucht.",
      "Der Tag ist schon gebucht.",
      "Die Buchung existiert bereits, bitte wählen Sie eine andere Zeit.",
    ]) {
      expect(flagged(["We've already booked it."], refused("book_appointment", message)), message).toHaveLength(1);
    }
  });

  it("pass when the refusal says the booking is the caller's own", () => {
    for (const message of [
      "Your appointment is already booked.",
      "Already booked for you at 10:00.",
      "You already have a booking at that time, choose another time for a second one.",
      "Ihr Termin ist bereits gebucht.",
      "Der Termin ist schon für Sie reserviert.",
    ]) {
      expect(flagged(["We've already booked it."], refused("book_appointment", message)), message).toEqual([]);
    }
  });

  it("pass when the tool reported that the booking exists, also in a later turn", () => {
    for (const message of [
      "Already booked.",
      "This appointment already exists.",
      "You already have a booking on Friday.",
      "The customer already has an appointment.",
      "That reservation is already confirmed.",
      "Already booked for this caller.",
      "Duplicate booking.",
      "Sie haben bereits einen Termin am Freitag.",
      "Die Buchung wurde bereits angelegt.",
      "Die Buchung existiert bereits.",
    ]) {
      const found = spokenFindings([
        turn({ turn: 1, reply: "We've already booked it.", toolCalls: [refused("book_appointment", message)] }),
        turn({ turn: 2, reply: "Wir haben das bereits gebucht.", toolCalls: [down] }),
      ]).falseSuccess;
      expect(found, message).toEqual([]);
    }
  });

  it("leave offers, negatives, conditions and a full calendar alone", () => {
    const replies = [
      "Have we already booked it?",
      "We haven't booked it yet.",
      "Once we've booked it, you'll get a text.",
      "We'll have it booked shortly.",
      "We have to get it booked first.",
      "We're already booked at that time.",
      "We've booked up that morning already.",
      "Zehn Uhr ist bereits gebucht.",
      "That slot has already been booked.",
    ];
    expect(flagged(replies)).toEqual([]);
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
