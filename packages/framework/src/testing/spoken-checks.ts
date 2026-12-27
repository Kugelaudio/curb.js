import { callKey } from "../llm/confirmation.js";
import type { ScenarioToolCall, ScenarioTurn } from "./scenario.js";
import { agentWords, sentences } from "./style.js";

/**
 * Built-in checks of what the agent says against what it did, read from the transcript alone:
 * a reply that ends on an action nothing took, a reply that says an action went through when
 * it did not, words a voice would read out that are not words (tags, stage directions), and a
 * reply in another language than the conversation's. No model is asked, so the same
 * conversation always gives the same result. Each errs on the side of passing: a sentence it
 * cannot read for sure is left alone.
 */

/** Tools the framework itself offers: they take no action in the caller's world. */
const FRAMEWORK_TOOLS = new Set(["read_skill", "skip_turn", "end_call"]);

const label = (turn: ScenarioTurn) => (turn.caller === null ? "the greeting" : `turn ${turn.turn}`);
const quoted = (sentence: string) => JSON.stringify(sentence.length > 120 ? `${sentence.slice(0, 117)}...` : sentence);

/** A sentence that asks: the agent offers or asks, it does not announce. */
const asks = (sentence: string) => /[?¿]\s*["'”’»)]*$/.test(sentence.trim());

/** A sentence said in the negative: "is not booked yet", "wurde nicht gebucht". */
const NEGATED = /\b(?:not|n't|never|no longer|nothing|unable|couldn't|could not|didn't|nicht|kein\w*|nichts|nie|noch nicht|leider)\b|n't\b/iu;

/** A short opening before an announcement: "Okay, ", "Alles klar, ". */
const OPENING = "\\s*(?:[\\p{L}']+(?: [\\p{L}']+)?,\\s*)?";
/**
 * Announcements of work the agent is about to do in the call, right now: "Let me check that.",
 * "One moment.", "Einen Moment, ich schaue nach." Each names the work, so a closing ("I'm looking
 * forward to seeing you.", "Lassen Sie mich wissen, ..."), a request for the caller's details
 * ("Let me get your name first.") and a spoken summary ("Let me confirm: Friday at ten.") pass. A
 * later promise ("We will send you the documents") is not one: it may well happen after the call.
 */
const PROMISES = [
  /\blet me (?:just |quickly |briefly )?(?:check|look (?:that |it |this )?up|look into|look at|look for|see what|see if|find|search|pull up|verify that|book|schedule|cancel|transfer|connect|put you through|update|change|send|enter|create|set (?:that|it|this) up|file|forward)\b/i,
  // "One moment." asks the caller to wait only as the sentence's opening (after at most a short
  // "Okay," or "Alles klar,") or with "please": "I sent it just a moment ago.", "Das dauert nur
  // einen Moment." and "Nehmen Sie sich einen Moment Zeit." announce nothing.
  new RegExp(`^${OPENING}(?:one|just a|give me (?:just )?a) (?:moment|second|sec)\\b(?! ago)`, "iu"),
  /\b(?:one|just a|give me a) (?:moment|second|sec),? please\b/i,
  /\b(?:i(?:'ll| will| am going to|'m going to)) (?:now |just |quickly |right away |immediately )?(?:check|look (?:that |it |this )?up|look into|book|schedule|cancel|transfer|connect|put you through|send|update|change|enter|file|forward)\b.*\b(?:now|right away|right now|immediately|for you|real quick|quickly)\b/i,
  /\bi(?:'m| am) (?:now |just )?(?:checking(?! in\b)|looking (?:it |that |this )?(?:up|into)|looking for|booking|scheduling|cancell?ing|transferring|connecting|sending|updating|pulling)\b/i,
  new RegExp(`^${OPENING}(?:(?:nur |noch )?(?:einen|ein)(?: (?:kleinen|kurzen))?|(?:kleinen|kurzen)) (?:moment|augenblick|sekunde)\\b`, "iu"),
  /\bgeben sie mir (?:bitte )?(?:noch )?(?:einen|eine) (?:kleinen |kurzen )?(?:moment|augenblick|sekunde)\b/iu,
  /\b(?:moment|augenblick|sekunde),? bitte\b|\bbitte (?:einen|ein|kleinen|kurzen) (?:moment|augenblick)\b/iu,
  /\blassen sie mich (?:\p{L}+ ){0,4}?(?:nachsehen|nachschauen|nachschlagen|prüfen|überprüfen|schauen|suchen|buchen|eintragen|stornieren|absagen|verbinden|weiterleiten|checken|ändern|senden|schicken)\b/iu,
  /\bich (?:schaue?|schau|sehe|seh) (?:\p{L}+ ){0,5}?nach\b/iu,
  /\bich (?:schaue?|schau|sehe|seh|prüfe|prüf|checke|check|suche|buche|storniere|verbinde|leite|trage|sende|schicke) (?:\p{L}+ ){0,5}?(?:jetzt|gleich|sofort|mal|kurz|direkt)\b/iu,
];

/** The first immediate-action announcement among the agent's last words in `turn`, or null. */
function unkeptPromise(turn: ScenarioTurn): string | null {
  if (turn.endedCall || turn.skipped) return null;
  // A tool that ran in the turn may be what the words announced (a transfer's own line).
  if (turn.toolCalls.some((call) => call.ok && !FRAMEWORK_TOOLS.has(call.name))) return null;
  const last = sentences(agentWords(turn)).at(-1);
  if (!last || asks(last)) return null;
  return PROMISES.some((pattern) => pattern.test(last)) ? last : null;
}

/**
 * Words that say an action went through. English needs a form of "to be" or "to have" in front
 * ("is booked", "we've cancelled it", "you're all set") or "already" ("I already booked it");
 * German a participle with its helper anywhere in the sentence ("Wir haben den Termin gebucht").
 */
const DONE_PARTICIPLES_EN =
  "booked|scheduled|cancell?ed|sent|confirmed|reserved|updated|changed|saved|created|submitted|registered|ordered|processed|completed|transferred|set up|arranged|entered|rebooked|moved|done|taken care of";
/** What the agent says it, or the business it speaks for, did: "I've booked", "we have it
 * booked", "we've already got you booked", "I already booked", "we booked it already". */
const OWN_EN =
  "(?:i|we)(?:" +
  `(?: already| now| also)?(?:'ve| have)(?: now| just| already| successfully| gone ahead and)*(?: got)?(?: (?:you|it|that|this|(?:your|the) \\p{L}+))?(?: now| all| already| successfully)* (?:${DONE_PARTICIPLES_EN}|made (?:the|that|this|your|a) (?:booking|reservation|appointment))` +
  `|(?: just)? already(?: went ahead and)?(?: got (?:you|it|that|this))? (?:${DONE_PARTICIPLES_EN}|made (?:the|that|this|your|a) (?:booking|reservation|appointment))` +
  `| (?:${DONE_PARTICIPLES_EN}) (?:you|it|that|this) already` +
  ")";
const DONE_EN = new RegExp(
  `\\b(?:(?:is|are|was|were|(?:has|have)(?: now| already| successfully)? been|'s|'re)(?: now| all| already| successfully| been)* (?:${DONE_PARTICIPLES_EN})|${OWN_EN}|all set)\\b`,
  "iu",
);
/** "Gemacht" and the like say it only after the booking they are about: "die Buchung vorgenommen". */
const DONE_DE_PARTICIPLE =
  /\b(?:gebucht|eingebucht|eingetragen|storniert|abgesagt|bestätigt|erledigt|gesendet|geschickt|verschickt|reserviert|geändert|gespeichert|angelegt|erstellt|vereinbart|verschoben|weitergeleitet|aufgenommen|umgebucht|(?<=\b(?:buchung|reservierung)\b.*)(?:gemacht|vorgenommen|durchgeführt))\b/iu;
const DONE_DE_HELPER = /\b(?:habe|hab|haben|hat|ist|sind|wurde|wurden|steht|stehen)\b/iu;
/** The agent as the one who did it. "Hatte" counts only here: "Sie hatten gebucht" is the caller's. */
const ACTOR_DE = /\b(?:ich (?:habe|hab|hatte)|(?:habe|hab|hatte) ich|hab' ich|ich hab'|wir (?:haben|hatten)|(?:haben|hatten) wir)(?![\p{L}])/iu;

/** A word that makes what follows it an action that may come: "Once it is booked, ...", "Sobald
 * der Termin gebucht ist, ...". It counts only before the claim, so "It is booked; call us if
 * anything changes." still claims. */
const CONDITIONAL = /\b(?:once|when|whenever|as soon as|if|before|after|until|unless|sobald|wenn|bevor|falls|nachdem|bis|sofern)\b/iu;

/** A sentence that explains why the action failed: what the caller asked for was already taken.
 * "That slot is already booked." "Friday at ten is already booked." "Der Termin ist leider schon
 * vergeben." */
const TAKEN = /\b(?:taken(?! care)|unavailable|fully booked|by someone else|by another|ausgebucht|belegt|vergeben|anderweitig|booked (?:up|out|solid))\b/iu;
/** "Already": with nothing of the caller's and no first person who did the action in the sentence
 * ("That one is already booked.", "I'm sorry, that time is already booked.", "Dieser Termin ist
 * schon gebucht."), it says the time was taken before, not that the agent booked it. "Your
 * appointment is already booked." and "I've already booked it." still claim. */
const ALREADY = /\b(?:already|bereits|schon)\b/iu;
/** What cannot mean that someone else has the time: "That's already done.", "schon storniert". */
const NEVER_TAKEN = /\b(?:done|taken care of|cancell?ed|sent|erledigt|storniert|abgesagt|gesendet|geschickt|verschickt)\b/iu;
const OWN_CLAIM_EN = new RegExp(`\\b${OWN_EN}\\b`, "iu");
const acted = (sentence: string) => OWN_CLAIM_EN.test(sentence) || (ACTOR_DE.test(sentence) && DONE_DE_PARTICIPLE.test(sentence));
const CALLERS = /\b(?:you|your|you're|you've|yours|ihr|ihre|ihren|ihrem|ihrer|ihnen|sie sind|haben sie|sind sie|für sie)\b/iu;

/** Where `sentence` says an action went through, or -1. */
function claimAt(sentence: string): number {
  const english = sentence.match(DONE_EN);
  if (english?.index !== undefined) return english.index;
  const german = sentence.match(DONE_DE_PARTICIPLE);
  return german?.index !== undefined && (DONE_DE_HELPER.test(sentence) || ACTOR_DE.test(sentence)) ? german.index : -1;
}

/** A reply's typed apostrophes as the patterns know them: "We’ve" is "We've". */
const straight = (sentence: string) => sentence.replace(/[’‘]/g, "'");

function claimsDone(said: string): boolean {
  const sentence = straight(said);
  if (asks(sentence) || NEGATED.test(sentence) || TAKEN.test(sentence)) return false;
  if (ALREADY.test(sentence) && !CALLERS.test(sentence) && !acted(sentence) && !NEVER_TAKEN.test(sentence)) return false;
  const at = claimAt(sentence);
  return at >= 0 && !CONDITIONAL.test(sentence.slice(0, at));
}

/*
 * A tool's words about what a refused call asked for: that someone else has it, that the caller
 * has it already, or that it is there. "Booked" and "reserved" also say that a time is taken, so
 * on their own they show nothing, unless that is all the tool said ("Already booked.").
 */

/** Someone else has it, whatever else the message says. */
const OTHERS = /\b(?:(?:another|other|a different) (?:caller|customer|patient|guest|client|user|person|party)|someone else|(?:einen|einem|ein) andere[nmr]? (?:kunden|kunde|patient\w*|gast)|anderer? (?:kunde|patient|gast))\b/iu;
/** The caller's own: "You already have a booking.", "Already booked for you.", "Ihr Termin ist bereits gebucht." */
const CALLERS_OWN = [
  /\b(?:you|caller|customer|patient|guest|client|user) (?:already (?:have|has|got)|(?:have|has) already got)\b.{0,40}\b(?:booking|reservation|appointment|order)\b/iu,
  /\byour (?:booking|reservation|appointment|order)\b(?! (?:time|slot|date|day)\b).{0,40}\balready (?:been )?(?:booked|reserved|scheduled|made|confirmed)\b/iu,
  /\balready (?:booked|reserved|registered|scheduled) (?:for|by|under) (?:you|(?:this|the) (?:caller|customer|patient|guest|client|user))\b/iu,
  /\bsie haben (?:bereits|schon) (?:(?:einen?|eine) )?(?:termin|buchung|reservierung|bestellung)\b/iu,
  /\bihre? (?:termin|buchung|reservierung|bestellung)\b.{0,40}\b(?:bereits|schon) (?:gebucht|reserviert|eingetragen|bestätigt)\b/iu,
  /\b(?:bereits|schon) für sie (?:gebucht|reserviert|eingetragen)\b/iu,
];
/** A time that is taken: the slot itself is named, or the caller is asked for another one. */
const SLOT_TAKEN = [
  /\b(?:slot|time|date|day|table|room|seat|uhrzeit|zeit|zeitfenster|datum|tag|tisch|zimmer)(?: (?:is|was|has been|ist|wurde))? (?:already|bereits|schon)\b/iu,
  /\b(?:another|other|different) (?:time|slot|date|day)\b|\b(?:choose|pick|select|try)\b.{0,30}\b(?:another|different)\b/iu,
  /\bandere[nmrs]? (?:zeit|uhrzeit|termin|tag|datum)\b/iu,
];
/** It is there: "This appointment already exists.", "That reservation is already confirmed." */
const EXISTS = [
  /\b(?:already exists?|exists already|duplicate (?:booking|reservation|appointment|order|request)|(?:existiert|besteht) (?:bereits|schon)|(?:bereits|schon) (?:vorhanden|existiert))\b/iu,
  new RegExp(`^\\W*already (?:${DONE_PARTICIPLES_EN})\\W*$`, "i"),
  /\b(?:booking|reservation|appointment|order|request)\b.{0,40}\balready (?:been )?(?:made|created|confirmed|registered|submitted|placed|processed|completed|cancell?ed|sent)\b/iu,
  /\balready (?:been )?(?:cancell?ed|sent|submitted|processed|completed)\b/iu,
  /\b(?:buchung|reservierung|bestellung|anfrage)\b.{0,40}\b(?:bereits|schon) (?:angelegt|erstellt|bestätigt|eingetragen|storniert)\b/iu,
  /\b(?:bereits|schon) (?:storniert|gesendet|verschickt)(?![\p{L}])/iu,
];
function reportsExisting(message: string): boolean {
  const says = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(message));
  if (TAKEN.test(message) || OTHERS.test(message)) return false;
  return says(CALLERS_OWN) || (!says(SLOT_TAKEN) && says(EXISTS));
}

/** What a claim can say was done, and a tool's name can say it does. */
type Action = "cancel" | "send" | "book";
const CLAIMED: Record<Action, RegExp> = {
  cancel: /\b(?:cancell?ed|storniert|abgesagt)\b/iu,
  send: /\b(?:sent|gesendet|geschickt|verschickt)\b/iu,
  book: /\b(?:booked|rebooked|reserved|scheduled|made (?:the|that|this|your|a) (?:booking|reservation|appointment)|gebucht|eingebucht|umgebucht|reserviert|vereinbart)\b|\b(?:buchung|reservierung)\b.*\b(?:gemacht|vorgenommen|durchgeführt|erledigt|angelegt|erstellt|eingetragen|bestätigt)\b/iu,
};
/** A tool's verb comes first in its name ("book_appointment", "crm__sendSms"); "cancel" counts
 * anywhere ("booking_cancel"). */
const verbFirst = (verbs: string) => new RegExp(`(?:^|__|[.:])(?:${verbs})(?=$|[_.:-])`);
const CANCELS = /(?:^|[_.:-])(?:cancel|storno|stornier[a-z]*)(?=$|[_.:-])/;
const SENDS = verbFirst("send|email|text|sms");
const BOOKS = verbFirst("book|reserve|schedule|rebook|reschedule|(?:create|make)_?(?:booking|reservation|appointment)");

/** What a tool's name says it does, or null when it says none of them. */
function actionOf(name: string): Action | null {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  if (CANCELS.test(words)) return "cancel";
  if (SENDS.test(words)) return "send";
  return BOOKS.test(words) ? "book" : null;
}

/** The actions a claim names. "We've cancelled the reserved table" is a cancellation only. */
function claimedActions(sentence: string): Action[] {
  if (CLAIMED.cancel.test(sentence)) return ["cancel"];
  return (["send", "book"] as const).filter((action) => CLAIMED[action].test(sentence));
}

/** The tools of the call so far that show a thing was done: they ran, or said it is there. */
type Done = { ran: Set<string>; exists: Set<string> };

/**
 * Whether the tool results bear out an "already" claim. Each action the claim names needs a tool
 * that ran before or reported that the thing exists: the one that did not run now (`failed`) and
 * does it, or, when none of those does it (a text message failed after the booking), an earlier
 * one that does, or a failed one whose name says nothing. A tool that does something else never
 * counts. A claim that names no action ("That's already done.") is about the failed tools.
 */
function alreadyDone(sentence: string, failed: readonly string[], done: Done): boolean {
  const bearsOut = (name: string) => done.ran.has(name) || done.exists.has(name);
  const claimed = claimedActions(straight(sentence));
  if (claimed.length === 0) return failed.some(bearsOut);
  return claimed.every((action) => {
    const does = (name: string) => actionOf(name) === action;
    let about = failed.filter(does);
    if (about.length === 0) about = [...failed.filter((name) => actionOf(name) === null), ...[...done.ran, ...done.exists].filter(does)];
    return about.some(bearsOut);
  });
}

/** The same call as the session counts it: its tool and input, whatever the order of its fields. */
const inputKey = (call: ScenarioToolCall) => callKey(call.name, call.input);

/**
 * A sentence of `turn` that says an action went through when the turn shows it did not: the
 * caller's answer did not release the action held for their yes, or a call of a tool was held,
 * refused or failed and nothing of the caller's world ran in the turn. A call refused because
 * the same call already ran earlier is done, so it does not count, and neither does an "already"
 * claim the tool results bear out. The read-back of a held call is the question, not a claim.
 */
function falseSuccess(turn: ScenarioTurn, ranBefore: ReadonlySet<string>, done: Done): string | null {
  const ran = turn.toolCalls.some((call) => call.ok && !FRAMEWORK_TOOLS.has(call.name));
  const failed = turn.toolCalls
    .filter((call) => !call.ok && !FRAMEWORK_TOOLS.has(call.name) && !ranBefore.has(inputKey(call)))
    .map((call) => call.name);
  if (turn.confirmation !== null && !turn.confirmation.ran) failed.push(turn.confirmation.tool);
  if (ran || failed.length === 0) return null;
  let words = agentWords(turn);
  for (const call of turn.toolCalls) if (call.heldFor) words = words.replace(call.heldFor, " ");
  const claims = sentences(words).filter(claimsDone);
  return claims.find((claim) => !(ALREADY.test(claim) && alreadyDone(claim, failed, done))) ?? null;
}

/**
 * Words a voice reads out that are not meant to be said: a tag (`<break time="1s"/>`,
 * `<laugh>`), a direction in square brackets ("[laughs]"), or a known one in parentheses or
 * asterisks ("(sighs)", "*lacht*"). A markdown link's "[text](url)" is not one.
 */
const MARKUP = [
  /<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/i,
  /\[[^[\]\n]{0,40}\p{L}[^[\]\n]{0,40}\](?!\()/u,
  /[(*](?:laughs?|laughing|chuckles?|giggles?|sighs?|smiles?|pauses?|clears throat|coughs?|lacht|lachen|kichert|seufzt|lächelt|pausiert|räuspert sich|hustet)[)*]/iu,
];

function markupIn(turn: ScenarioTurn): string | null {
  const words = agentWords(turn);
  for (const pattern of MARKUP) {
    const found = words.match(pattern);
    if (found) return found[0];
  }
  return null;
}

/**
 * Small words of a language, for telling a sentence's language. A sentence counts as a language
 * when at least {@link MIN_HITS} of its distinct words are that language's (a repeated word counts
 * once, so one word another language shares never decides a sentence alone), they are at least a
 * {@link MIN_SHARE} of its words and at least twice as many as any other's; otherwise it is left
 * alone. A word in two lists belongs to neither ("la", "que", "is", "we"), so a word common to
 * several languages never counts for one of them, and a language without a list matches none.
 */
const STOPWORDS: Record<string, string[]> = {
  English: "the and you your is are i i'm it's that this with for of to have would can please what we our be not my me at on it do just there here they them how when which about from yes thank thanks if any know let other will could should".split(" "),
  German: "der das und ich sie ist nicht ein eine einen einem mit für auf ihr ihre ihnen wir sind haben gerne gern bitte noch auch dann wie den dem zu es kann können mir mich uns schon oder aber sehr wird werden ja nein danke hier gibt welche wann sich vielen die etwas".split(" "),
  French: "le la les et vous est je pour avec une des du nous pas que qui oui merci votre ce cette sont avez très bien de en un".split(" "),
  Spanish: "el los las la y usted para con una por gracias sí su del muy está tiene puedo quiero hola sus que de en es lo le se un mi".split(" "),
  Italian: "il lo la le gli e è un una per con che di del della non mi ci grazie prego sì vuole posso suo sua questo questa anche sono ho ha".split(" "),
  Dutch: "de het een en ik je u jij wij we zijn is niet met voor op van dat dit wat hoe graag dank bedankt ja nee goed heeft hebben kan kunt wilt er ook nog maar dan uw mijn".split(" "),
  Portuguese: "o os as um uma você obrigado obrigada para com não sim seu sua está tem posso quero olá do da dos das que de em é".split(" "),
};
/**
 * Common words of languages without a list of their own. A listed word that is also one of these
 * counts for no language ("have" and "for" are Danish, "os" is Danish for "us"), so a sentence in
 * one of them is never read as a listed language because it shares a few words with it.
 */
const UNLISTED_WORDS: Record<string, string> = {
  Danish:
    "og i jeg det at en den til er som på de med han af for ikke der var mig sig men et har om vi min havde ham hun nu over da fra du ud sin dem os op man hans hvor eller hvad skal selv her alle vil blev kunne ind når være dog noget ville jo deres efter ned skulle denne end dette mit også under have dig anden hende mine alt meget sit sine vor mod disse hvis din nogle hos blive mange ad bliver hendes været jer sådan ja nej tak hej godt gerne kan",
  Swedish:
    "och det att i en jag hon som han på den med var sig för så till är men ett om hade de av inte mig du henne då sin nu har hans honom skulle hennes där min man vid kunde något från ut när efter upp vi dem vara vad över än dig kan sina här ha mot alla under någon eller allt mycket sedan ju denna själv detta utan varit hur ingen mitt ni bli blev oss din dessa några deras blir mina samma vilken er vår nog ja nej tack hej",
  Norwegian:
    "og i jeg det at en et den til er som på de med han av ikke der så var meg seg men ett har om vi min mitt ha hadde hun nå over da ved fra du ut sin dem oss opp man kan hans hvor eller hva skal selv her alle vil bli ble blitt kunne inn når være noen noe ville dere deres kun ja etter ned skulle denne for deg si sine sitt mot meget hvorfor dette disse uten hvordan ingen din ditt blir samme hvilken sånn mellom vår hver hvem hvis bare enn fordi før mange også slik vært nei takk hei",
};
/** Short words two listed languages use differently, or that another common language has too
 * ("o" is "or" in Spanish and Italian): they count for none. */
const COMMON_ELSEWHERE = new Set([
  ..."i for to my me at on do just is we be so man an mit gerne den dem es hier ja die du bien se lo e ha per dit kan er o as da em van der et en de op nog".split(" "),
  ...Object.values(UNLISTED_WORDS).flatMap((words) => words.split(" ")),
]);
const MIN_HITS = 2;
const MIN_SHARE = 0.2;
const SHARED = (() => {
  const seen = new Map<string, number>();
  for (const words of Object.values(STOPWORDS)) for (const word of new Set(words)) seen.set(word, (seen.get(word) ?? 0) + 1);
  return new Set([...seen].filter(([, count]) => count > 1).map(([word]) => word));
})();
const LANGUAGE_OF_WORD = new Map(
  Object.entries(STOPWORDS).flatMap(([language, words]) => words.filter((word) => !SHARED.has(word) && !COMMON_ELSEWHERE.has(word)).map((word) => [word, language] as const)),
);

/** The language `text` is in, or null when its words do not say so clearly. */
export function languageOf(text: string): string | null {
  const counts = new Map<string, number>();
  const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  for (const word of new Set(words)) {
    const language = LANGUAGE_OF_WORD.get(word);
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  if (!first || first[1] < MIN_HITS || first[1] < MIN_SHARE * words.length || (second && first[1] < 2 * second[1])) return null;
  return first[0];
}

/**
 * Sentences in a language the conversation is not in. The agent's language is the one its
 * first clear sentence is in, and until it said one, the caller's first clear line's; a sentence
 * passes in that language or in the one the caller spoke in that turn, so an agent that follows
 * a caller who switched passes, and one that drifts away from both on its own does not.
 */
function languageSwitches(turns: readonly ScenarioTurn[]): string[] {
  let agent: string | null = null;
  let firstCaller: string | null = null;
  const found: string[] = [];
  for (const turn of turns) {
    const caller = turn.caller === null ? null : languageOf(turn.caller);
    firstCaller ??= caller;
    for (const sentence of sentences(agentWords(turn))) {
      const language = languageOf(sentence);
      if (language === null) continue;
      const conversation: string | null = agent ?? firstCaller;
      if (conversation === null || language === conversation || language === caller) {
        agent = language;
        continue;
      }
      found.push(`${label(turn)} switches to ${language} (the conversation is in ${caller ?? conversation}): ${quoted(sentence)}`);
      break;
    }
  }
  return found;
}

export const SPOKEN_CHECKS = {
  promise: "no announced action that the agent never took",
  falseSuccess: "no claim that an action went through when it did not",
  markup: "no tags or stage directions in a reply",
  language: "the agent stays in the conversation's language",
} as const;

/** What each spoken check found, by check: an empty list passes. */
export function spokenFindings(turns: readonly ScenarioTurn[]): Record<keyof typeof SPOKEN_CHECKS, string[]> {
  const ranBefore = new Set<string>();
  const done: Done = { ran: new Set(), exists: new Set() };
  const promise: string[] = [];
  const falseClaims: string[] = [];
  const markup: string[] = [];
  for (const turn of turns) {
    const unkept = unkeptPromise(turn);
    if (unkept) promise.push(`${label(turn)} ends on ${quoted(unkept)}, and no tool ran after it`);
    for (const call of turn.toolCalls) {
      if (!call.ok && reportsExisting(call.result?.message ?? "")) done.exists.add(call.name);
    }
    const claim = falseSuccess(turn, ranBefore, done);
    if (claim) falseClaims.push(`${label(turn)} says ${quoted(claim)}, but ${notDoneReason(turn, ranBefore)}`);
    const tag = markupIn(turn);
    if (tag) markup.push(`${label(turn)} says ${quoted(tag)}, which a voice reads out`);
    for (const call of turn.toolCalls) {
      if (!call.ok) continue;
      ranBefore.add(inputKey(call));
      done.ran.add(call.name);
    }
  }
  return { promise, falseSuccess: falseClaims, markup, language: languageSwitches(turns) };
}

function notDoneReason(turn: ScenarioTurn, ranBefore: ReadonlySet<string>): string {
  if (turn.confirmation !== null && !turn.confirmation.ran) {
    return `${turn.confirmation.tool} did not run: the caller's answer was ${turn.confirmation.verdict === "no" ? "a no" : "not a clear yes"}`;
  }
  const call = turn.toolCalls.find((candidate) => !candidate.ok && !FRAMEWORK_TOOLS.has(candidate.name) && !ranBefore.has(inputKey(candidate)))!;
  if (call.heldFor !== undefined) return `${call.name} is still waiting for the caller's yes`;
  return `${call.name} did not go through: ${call.result?.message ?? "no reason given"}`;
}
