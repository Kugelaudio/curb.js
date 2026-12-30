/**
 * The lines a caller hears while a reply takes long (`waiting-line.ts`). None says what came of
 * anything: the turn is still running. A language without lines gets none, never English.
 */

import { AGENT_LANGUAGES, type AgentLanguage } from "../../../llm/localized.js";

export type WaitingWording = {
  /** Said while waiting, in turns: never the same one twice in a row. */
  waiting: readonly [string, string];
  /** Said once when the wait goes on after those, and nothing after it. */
  apology: string;
};

const LINES: Record<AgentLanguage, WaitingWording> = {
  en: {
    waiting: ["One moment, please.", "I am still working on it, thank you for waiting."],
    apology: "I am sorry, this is taking much longer than it should, and I do not have an answer yet.",
  },
  de: {
    waiting: ["Einen Moment, bitte.", "Ich bin noch dabei, danke für Ihre Geduld."],
    apology: "Entschuldigung, das dauert viel länger, als es sollte, und ich habe noch keine Antwort.",
  },
  fr: {
    waiting: ["Un instant, s'il vous plaît.", "Je m'en occupe encore, merci de patienter."],
    apology: "Pardon, cela prend beaucoup plus de temps que prévu et je n'ai pas encore de réponse.",
  },
  it: {
    waiting: ["Un momento, per favore.", "Ci sto ancora lavorando, grazie per l'attesa."],
    apology: "Mi scusi, ci sta volendo molto più del dovuto e non ho ancora una risposta.",
  },
  es: {
    waiting: ["Un momento, por favor.", "Sigo con ello, gracias por esperar."],
    apology: "Perdón, esto está tardando mucho más de lo debido y todavía no tengo una respuesta.",
  },
  pt: {
    waiting: ["Um momento, por favor.", "Ainda estou a tratar disso, obrigado por aguardar."],
    apology: "Desculpe, isto está a demorar muito mais do que devia e ainda não tenho uma resposta.",
  },
  nl: {
    waiting: ["Een moment, alstublieft.", "Ik ben er nog mee bezig, bedankt voor het wachten."],
    apology: "Sorry, dit duurt veel langer dan zou moeten en ik heb nog geen antwoord.",
  },
  pl: {
    waiting: ["Chwileczkę.", "Nadal się tym zajmuję, dziękuję za cierpliwość."],
    apology: "Przepraszam, to trwa znacznie dłużej, niż powinno, i nie mam jeszcze odpowiedzi.",
  },
  ro: {
    waiting: ["Un moment, vă rog.", "Încă mă ocup, vă mulțumesc pentru răbdare."],
    apology: "Îmi pare rău, durează mult mai mult decât ar trebui și încă nu am un răspuns.",
  },
};

/**
 * The lines in the call's language: the TTS language, else the first STT language, else English
 * when neither is set, as the default voice is. Null for a language without lines.
 */
export function waitingWording(settings: { tts: { language?: string }; stt: { language?: string } }): WaitingWording | null {
  const configured = settings.tts.language ?? settings.stt.language ?? "";
  const primary = configured.split(",")[0]!.trim().toLowerCase().split(/[-_]/)[0]!;
  if (primary === "") return LINES.en;
  return (AGENT_LANGUAGES as readonly string[]).includes(primary) ? LINES[primary as AgentLanguage] : null;
}
