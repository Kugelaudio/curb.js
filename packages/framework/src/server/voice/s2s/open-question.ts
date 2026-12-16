/**
 * Whether a reply of the back office leaves a question open that its next turn needs answered.
 * "Anything else I can help with?" does not: nothing waits for what the caller says next, so
 * the model answers it, or hands it over, as it would any other line.
 */

const ENDS_ON_QUESTION = /\?[\s"'»«“”„)\]]*$/u;

/** An offer of more help, in the languages the framework has wording for. A reply that is taken for
 * one by mistake only loses the fallback: the model still hands the answer over by itself. */
const CLOSING_OFFER = new RegExp(
  [
    // en
    "(?:any|some)thing else|anything more|what else can (?:i|we)|(?:any|more) (?:other |more |further )?questions",
    // de
"sonst noch|(?:et)?was anderes (?:für|von|tun|wissen|besprechen)|noch (?:etwas|was) (?:für sie|für dich|von mir|tun|anderes|wissen)|noch (?:irgendwie |weiter |meine )?(?:hilfe|helfen|behilflich)|weiterhelfen|(?:weitere|noch) fragen",
    // fr
    "autre chose|d['’]autres questions|encore vous aider|vous aider (?:davantage|encore)",
    // it
    "qualcos['’]altro|altro (?:che|di cui|in cui|per)|(?:serve|c['’]è|bisogno di) altro|altre domande",
    // es
    "algo más|otra cosa|(?:otra|más) (?:pregunta|duda)",
    // pt
    "mais alguma coisa|algo mais|outra coisa|(?:mais alguma|outra) (?:dúvida|pergunta)",
    // nl
    "nog iets|verder (?:nog )?(?:helpen|van dienst)|(?:andere|nog) vragen",
    // pl
    "coś jeszcze|jeszcze (?:w )?(?:czymś|coś)|w czymś jeszcze|jeszcze jakieś pytania",
    // ro
    "altceva|alte întrebări|mai pot ajuta",
  ].join("|"),
  "iu",
);

export function asksForAnswer(reply: string): boolean {
  if (!ENDS_ON_QUESTION.test(reply)) return false;
  const question = reply.trim().split(/(?<=[.!?…])\s+/u).at(-1)!;
  return !CLOSING_OFFER.test(question);
}
