/**
 * The lines a caller hears while a reply takes long (`waiting-line.ts`). None says what came of
 * anything: the turn is still running. A language without lines gets none, never English.
 */

import { AGENT_LANGUAGES, type AgentLanguage } from "../../../llm/localized.js";

export type WaitingWording = {
  /** The first line of a turn, one of these in turns. */
  opening: readonly [string, string];
  /** Every later line, in turns; none says anything before an opening line has. */
  still: readonly [string, string, ...string[]];
  /** Said once as the third line, when the wait goes on. */
  apology: string;
};

const LINES: Record<AgentLanguage, WaitingWording> = {
  en: {
    opening: ["One moment, please.", "Let me check that for you."],
    still: [
      "I am still working on it, thank you for waiting.",
      "I am still checking, please bear with me.",
      "This is still in progress, please stay with me.",
      "I have not forgotten you, I am still on it.",
    ],
    apology: "I am sorry, this is taking much longer than it should, and I do not have an answer yet.",
  },
  de: {
    opening: ["Einen Moment, bitte.", "Ich schaue kurz nach."],
    still: [
      "Ich bin noch dabei, danke für Ihre Geduld.",
      "Ich prüfe das noch, bitte haben Sie etwas Geduld.",
      "Es läuft noch, bleiben Sie bitte dran.",
      "Ich habe Sie nicht vergessen, ich bin noch dran.",
    ],
    apology: "Entschuldigung, das dauert viel länger, als es sollte, und ich habe noch keine Antwort.",
  },
  fr: {
    opening: ["Un instant, s'il vous plaît.", "Laissez-moi vérifier."],
    still: [
      "Je m'en occupe encore, merci de patienter.",
      "Je vérifie toujours, merci pour votre patience.",
      "C'est toujours en cours, restez avec moi.",
      "Je ne vous oublie pas, j'y travaille encore.",
    ],
    apology: "Pardon, cela prend beaucoup plus de temps que prévu et je n'ai pas encore de réponse.",
  },
  it: {
    opening: ["Un momento, per favore.", "Mi faccia controllare."],
    still: [
      "Ci sto ancora lavorando, grazie per l'attesa.",
      "Sto ancora controllando, abbia pazienza.",
      "È ancora in corso, resti in linea.",
      "Sono qui e ci sto ancora lavorando.",
    ],
    apology: "Mi scusi, ci sta volendo molto più del dovuto e non ho ancora una risposta.",
  },
  es: {
    opening: ["Un momento, por favor.", "Déjeme comprobarlo."],
    still: [
      "Sigo con ello, gracias por esperar.",
      "Todavía lo estoy comprobando, tenga un poco de paciencia.",
      "Aún está en curso, no cuelgue, por favor.",
      "Sigo aquí y continúo trabajando en ello.",
    ],
    apology: "Perdón, esto está tardando mucho más de lo debido y todavía no tengo una respuesta.",
  },
  pt: {
    opening: ["Um momento, por favor.", "Deixe-me verificar."],
    still: [
      "Ainda estou a tratar disso, obrigado por aguardar.",
      "Ainda estou a verificar, peço-lhe um pouco de paciência.",
      "Ainda está em curso, não desligue, por favor.",
      "Continuo aqui a trabalhar no seu pedido.",
    ],
    apology: "Desculpe, isto está a demorar muito mais do que devia e ainda não tenho uma resposta.",
  },
  nl: {
    opening: ["Een moment, alstublieft.", "Ik kijk het even voor u na."],
    still: [
      "Ik ben er nog mee bezig, bedankt voor het wachten.",
      "Ik controleer het nog, even geduld alstublieft.",
      "Het loopt nog, blijft u even aan de lijn.",
      "Ik ben u niet vergeten, ik werk er nog aan.",
    ],
    apology: "Sorry, dit duurt veel langer dan zou moeten en ik heb nog geen antwoord.",
  },
  pl: {
    opening: ["Chwileczkę.", "Już sprawdzam."],
    still: [
      "Nadal się tym zajmuję, dziękuję za cierpliwość.",
      "Wciąż to sprawdzam, proszę o jeszcze trochę cierpliwości.",
      "To jeszcze trwa, proszę się nie rozłączać.",
      "Jestem tu i nadal nad tym pracuję.",
    ],
    apology: "Przepraszam, to trwa znacznie dłużej, niż powinno, i nie mam jeszcze odpowiedzi.",
  },
  ro: {
    opening: ["Un moment, vă rog.", "Să verific."],
    still: [
      "Încă mă ocup, vă mulțumesc pentru răbdare.",
      "Încă verific, vă rog să mai aveți puțină răbdare.",
      "Este încă în lucru, rămâneți la telefon, vă rog.",
      "Sunt aici și lucrez în continuare la asta.",
    ],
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
