import { describe, expect, it } from "vitest";
import { asksForAnswer } from "./open-question.js";

describe("asksForAnswer", () => {
  it.each([
    "Is there anything else I can help with?",
    "The card is blocked. Do you have any other questions?",
    "Kann ich sonst noch etwas für Sie tun?",
    "Alles erledigt. Kann ich Ihnen noch weiterhelfen?",
    "Brauchen Sie noch etwas anderes von mir?",
    "Erledigt. Brauchen Sie sonst noch Hilfe?",
    "Puis-je faire autre chose pour vous ?",
    "Posso aiutarla con qualcos'altro?",
    "¿Puedo ayudarle en algo más?",
    "Posso ajudar em mais alguma coisa?",
    "Kan ik nog iets voor u doen?",
    "Czy mogę w czymś jeszcze pomóc?",
    "Vă mai pot ajuta cu altceva?",
  ])("takes an offer of more help for no open question: %s", (reply) => {
    expect(asksForAnswer(reply)).toBe(false);
  });

  it.each([
    "Shall I block the card ending 4821?",
    "Anything else is fine too. What is your date of birth?",
    "Möchten Sie etwas anderes zurückgeben als den Wasserkocher?",
    "Alles notiert, sonst noch Fragen klären wir gleich. Wie ist Ihre Kundennummer?",
    "Möchten Sie einen Ersatz oder Ihr Geld zurück?",
    "Können Sie mir die Nummer noch einmal nennen?",
    "Ist die Adresse noch aktuell?",
    "Quel est votre numéro de client ?",
    "¿Cuál es su fecha de nacimiento?",
  ])("takes a question the next turn needs answered: %s", (reply) => {
    expect(asksForAnswer(reply)).toBe(true);
  });

  it("takes no statement for a question", () => {
    expect(asksForAnswer("Your appointment is booked.")).toBe(false);
  });
});
