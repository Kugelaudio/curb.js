/**
 * The instructions a speech-to-speech model gets on `<Agent s2s>`: the agent's own prompt, the
 * rules and facts it renders at its root, then how to work with the back office and everything
 * the back office can do, in the call's language.
 *
 * The model's protocol has no field for the tools of a back office it does not run, so the
 * instructions carry them: every skill with the tools it adds, read before any skill opens
 * (`AgentSiteRuntime.skillCatalog`), so the model knows what to hand over from the first
 * turn. The rules, the list's title and its fixed items are in the agent's language, so a
 * German agent's instructions are German throughout.
 */

import type { AgentLanguage } from "../../../llm/localized.js";
import type { AgentSiteRuntime, CatalogTool } from "../../../runtime.js";

type Wording = {
  /** Said when the call's language is set (`openai.live({ language })`), from its tag. */
  speak: (tag: string) => string;
  /** How the model works with the back office, one line. */
  rules: string[];
  /** The line right above the list. */
  list: string;
  /** A list item: the caller's answers to the back office's questions go back to it. */
  answers: string;
  /** A list item: ending the call. */
  endCall: string;
  /** Right under the list: what to do with what is not on it. A model that reads this before the
   * list still offers to look such a question up. */
  rest: string;
  /** The line right above what the agent renders at its root. It names no tool and no back office:
   * a line that does and ends in a colon is read by the speech-to-speech endpoint as the title of
   * the back office's list, and a root that starts with bullets would then replace that list. */
  context: string;
  /** A rule, there when the agent renders a root: a step of it that names a tool or a skill is
   * the back office's. */
  steps: string;
  /** The lines above what a back-office turn changed (`stateUpdate`). */
  now: string;
  outdated: string;
};

const WORDING: Record<AgentLanguage, Wording> = {
  en: {
    // English is also the wording of a language without one here, so it names the language.
    speak: (tag) => `Speak ${languageName(tag)} with the caller.`,
    rules: [
      "A back office works behind you: it can do the work listed below and run its tools, and you cannot.",
      "Hand over only what needs one of them, a question about a listed topic included, and never say something was done until the back office reports it.",
      "Answer everything else yourself, right away and without saying that you will check: small talk, and every question that your instructions or the facts you already have answer.",
      "When the back office gives you a question or a line to confirm, ask it. Keep every name, number, date and time exactly as written.",
      "You cannot hang up. When the caller is finished or says goodbye, do not say goodbye yourself: hand that over, and the back office ends the call and gives you the goodbye to say.",
    ],
    list: "The back office does this:",
    answers:
      "The caller's answer to a question the back office asked, even a short yes or no, a name, a number or a date: hand it over, the back office is waiting for it.",
    endCall: "Ending the call, when the caller is finished or says goodbye.",
    rest: "Anything on this list you always hand over, a question about one of its topics too. A question that neither this list nor anything above covers you do not hand over: say right away that you have no information on it. Never say that you will check when nothing on the list does it, and never make anything up.",
    context: "What applies on this call:",
    steps: "When a step above names a tool or a skill, hand that step over.",
    now: "The facts now:",
    outdated: "No longer true:",
  },
  de: {
    speak: () => "Sprich mit dem Anrufer Deutsch.",
    rules: [
      "Hinter dir arbeitet ein Backoffice: Es kann die unten aufgeführten Aufgaben erledigen und ihre Werkzeuge ausführen, du nicht.",
      "Gib nur ab, was eines davon braucht, auch eine Frage zu einem aufgeführten Thema, und sag nie, dass etwas erledigt ist, bevor das Backoffice es meldet.",
      "Alles andere beantwortest du selbst, sofort und ohne anzukündigen, dass du nachsiehst: Small Talk und jede Frage, die deine Anweisungen oder die dir schon bekannten Fakten beantworten.",
      "Wenn das Backoffice dir eine Frage oder einen Satz zum Bestätigen gibt, stell sie. Übernimm jeden Namen, jede Zahl, jedes Datum und jede Uhrzeit genau so, wie sie dastehen.",
      "Du kannst nicht auflegen. Wenn der Anrufer fertig ist oder sich verabschiedet, verabschiede dich nicht selbst: Gib das ab, dann beendet das Backoffice den Anruf und gibt dir den Abschiedssatz.",
    ],
    list: "Das Backoffice übernimmt:",
    answers:
      "Die Antwort des Anrufers auf eine Frage des Backoffice, auch ein kurzes Ja oder Nein, ein Name, eine Zahl oder ein Datum: Gib sie ab, das Backoffice wartet darauf.",
    endCall: "Den Anruf beenden, wenn der Anrufer fertig ist oder sich verabschiedet.",
    rest: "Was auf dieser Liste steht, gibst du immer ab, auch eine Frage zu einem ihrer Themen. Eine Frage, zu der weder auf dieser Liste noch weiter oben etwas steht, gibst du nicht ab: Sag sofort, dass du dazu keine Information hast. Sag nie, dass du nachschaust, wenn nichts auf der Liste das erledigt, und erfinde nie etwas.",
    context: "Was in diesem Gespräch gilt:",
    steps: "Wo ein Schritt oben ein Werkzeug oder einen Skill nennt, gib diesen Schritt ab.",
    now: "Das gilt jetzt:",
    outdated: "Das gilt nicht mehr:",
  },
  fr: {
    speak: () => "Parle français avec l'appelant.",
    rules: [
      "Un back-office travaille derrière toi : il peut accomplir les tâches listées ci-dessous et utiliser leurs outils, toi non.",
      "Transmets-lui seulement ce qui en a besoin, y compris une question sur un sujet de la liste, et ne dis jamais qu'une chose est faite avant que le back-office ne le confirme.",
      "Réponds toi-même à tout le reste, tout de suite et sans annoncer que tu vas vérifier : la conversation courante et chaque question à laquelle tes instructions ou les faits que tu connais déjà répondent.",
      "Quand le back-office te donne une question ou une phrase à confirmer, pose-la. Garde chaque nom, nombre, date et heure exactement tels qu'ils sont écrits.",
      "Tu ne peux pas raccrocher. Quand l'appelant a terminé ou dit au revoir, ne dis pas au revoir toi-même : transmets-le, le back-office termine l'appel et te donne la phrase d'adieu.",
    ],
    list: "Le back-office s'occupe de ceci :",
    answers:
      "La réponse de l'appelant à une question du back-office, même un simple oui ou non, un nom, un nombre ou une date : transmets-la, le back-office l'attend.",
    endCall: "Terminer l'appel, quand l'appelant a fini ou dit au revoir.",
    rest: "Ce qui est sur cette liste, transmets-le toujours, y compris une question sur l'un de ses sujets. Une question dont ni cette liste ni rien de ce qui précède ne parle, ne la transmets pas : dis tout de suite que tu n'as pas d'information à ce sujet. Ne dis jamais que tu vas vérifier si rien dans la liste ne le fait, et n'invente jamais rien.",
    context: "Ce qui vaut pour cet appel :",
    steps: "Quand une étape ci-dessus nomme un outil ou un skill, transmets cette étape.",
    now: "Les faits actuels :",
    outdated: "Ce qui n'est plus vrai :",
  },
  it: {
    speak: () => "Parla italiano con chi chiama.",
    rules: [
      "Dietro di te lavora un back office: può svolgere i compiti elencati qui sotto e usare i loro strumenti, tu no.",
      "Passagli solo ciò che ne ha bisogno, anche una domanda su un argomento dell'elenco, e non dire mai che qualcosa è fatto finché il back office non lo conferma.",
      "A tutto il resto rispondi tu, subito e senza annunciare che controlli: le chiacchiere e ogni domanda a cui rispondono le tue istruzioni o i fatti che già conosci.",
      "Quando il back office ti dà una domanda o una frase da confermare, falla. Mantieni ogni nome, numero, data e ora esattamente come sono scritti.",
      "Non puoi riagganciare. Quando chi chiama ha finito o saluta, non salutare tu: passalo al back office, che chiude la chiamata e ti dà il saluto da dire.",
    ],
    list: "Il back office si occupa di:",
    answers:
      "La risposta di chi chiama a una domanda del back office, anche un semplice sì o no, un nome, un numero o una data: passala, il back office la sta aspettando.",
    endCall: "Chiudere la chiamata, quando chi chiama ha finito o saluta.",
    rest: "Ciò che è in questo elenco lo passi sempre, anche una domanda su uno dei suoi argomenti. Una domanda di cui non parla né questo elenco né quanto scritto sopra non la passi: di' subito che non hai informazioni al riguardo. Non dire mai che controlli se nulla nell'elenco lo fa, e non inventare mai nulla.",
    context: "Ciò che vale in questa chiamata:",
    steps: "Dove un passaggio qui sopra nomina uno strumento o uno skill, passa quel passaggio al back office.",
    now: "I fatti attuali:",
    outdated: "Non più vero:",
  },
  es: {
    speak: () => "Habla español con quien llama.",
    rules: [
      "Detrás de ti trabaja un back office: puede hacer las tareas de la lista de abajo y usar sus herramientas, y tú no.",
      "Pásale solo lo que necesite una de ellas, también una pregunta sobre un tema de la lista, y nunca digas que algo está hecho hasta que el back office lo confirme.",
      "Responde tú a todo lo demás, enseguida y sin anunciar que vas a mirarlo: la charla y cada pregunta que respondan tus instrucciones o los datos que ya conoces.",
      "Cuando el back office te dé una pregunta o una frase para confirmar, hazla. Mantén cada nombre, número, fecha y hora tal como están escritos.",
      "No puedes colgar. Cuando quien llama termine o se despida, no te despidas tú: pásalo al back office, que termina la llamada y te da la despedida.",
    ],
    list: "El back office se encarga de:",
    answers:
      "La respuesta de quien llama a una pregunta del back office, incluso un simple sí o no, un nombre, un número o una fecha: pásasela, el back office la está esperando.",
    endCall: "Terminar la llamada, cuando quien llama haya terminado o se despida.",
    rest: "Lo que está en esta lista lo pasas siempre, también una pregunta sobre uno de sus temas. Una pregunta de la que no habla ni esta lista ni nada de lo anterior no la pases: di enseguida que no tienes información sobre eso. Nunca digas que vas a mirarlo si nada de la lista lo hace, y nunca inventes nada.",
    context: "Lo que vale en esta llamada:",
    steps: "Donde un paso de arriba nombre una herramienta o un skill, pasa ese paso al back office.",
    now: "Los datos actuales:",
    outdated: "Ya no es cierto:",
  },
  pt: {
    speak: () => "Fale português com quem liga.",
    rules: [
      "Um back office trabalha por trás de você: ele pode fazer as tarefas listadas abaixo e usar as ferramentas delas, e você não.",
      "Passe para ele só o que precisar de uma delas, também uma pergunta sobre um tema da lista, e nunca diga que algo foi feito antes que o back office confirme.",
      "Responda você mesmo a todo o resto, na hora e sem anunciar que vai verificar: a conversa do dia a dia e cada pergunta que as suas instruções ou os fatos que você já conhece respondem.",
      "Quando o back office lhe der uma pergunta ou uma frase para confirmar, faça-a. Mantenha cada nome, número, data e hora exatamente como estão escritos.",
      "Você não pode desligar. Quando quem liga terminar ou se despedir, não se despeça você: passe isso ao back office, que encerra a chamada e lhe dá a despedida.",
    ],
    list: "O back office cuida de:",
    answers:
      "A resposta de quem liga a uma pergunta do back office, mesmo um simples sim ou não, um nome, um número ou uma data: passe-a, o back office está esperando por ela.",
    endCall: "Encerrar a chamada, quando quem liga terminar ou se despedir.",
    rest: "O que está nesta lista você sempre passa, também uma pergunta sobre um dos seus temas. Uma pergunta de que nem esta lista nem nada acima trata você não passa: diga na hora que não tem informação sobre isso. Nunca diga que vai verificar se nada da lista faz isso, e nunca invente nada.",
    context: "O que vale nesta chamada:",
    steps: "Onde um passo acima citar uma ferramenta ou um skill, passe esse passo ao back office.",
    now: "Os fatos atuais:",
    outdated: "Não é mais verdade:",
  },
  nl: {
    speak: () => "Spreek Nederlands met de beller.",
    rules: [
      "Achter je werkt een backoffice: die kan de taken hieronder uitvoeren en hun tools gebruiken, jij niet.",
      "Geef alleen door waarvoor een van die taken nodig is, ook een vraag over een onderwerp uit de lijst, en zeg nooit dat iets gedaan is voordat de backoffice het meldt.",
      "Al het andere beantwoord je zelf, meteen en zonder te zeggen dat je het nakijkt: een praatje en elke vraag waarop je instructies of de feiten die je al kent antwoord geven.",
      "Als de backoffice je een vraag of een zin om te bevestigen geeft, stel die. Neem elke naam, elk getal, elke datum en elke tijd precies zo over als ze er staan.",
      "Je kunt niet ophangen. Als de beller klaar is of gedag zegt, zeg zelf geen gedag: geef dat door, dan beëindigt de backoffice het gesprek en geeft je de afscheidszin.",
    ],
    list: "De backoffice regelt:",
    answers:
      "Het antwoord van de beller op een vraag van de backoffice, ook een kort ja of nee, een naam, een getal of een datum: geef het door, de backoffice wacht erop.",
    endCall: "Het gesprek beëindigen, als de beller klaar is of gedag zegt.",
    rest: "Wat op deze lijst staat, geef je altijd door, ook een vraag over een van de onderwerpen. Een vraag waarover niets op deze lijst of hierboven staat, geef je niet door: zeg meteen dat je daar geen informatie over hebt. Zeg nooit dat je het nakijkt als niets op de lijst dat doet, en verzin nooit iets.",
    context: "Wat in dit gesprek geldt:",
    steps: "Noemt een stap hierboven een tool of een skill, geef die stap dan door.",
    now: "De feiten nu:",
    outdated: "Niet meer waar:",
  },
  pl: {
    speak: () => "Mów do rozmówcy po polsku.",
    rules: [
      "Za tobą pracuje back office: może wykonać zadania wymienione poniżej i użyć ich narzędzi, a ty nie.",
      "Przekazuj tylko to, co wymaga któregoś z nich, także pytanie o temat z listy, i nigdy nie mów, że coś zostało zrobione, zanim back office to potwierdzi.",
      "Na wszystko inne odpowiadaj samodzielnie, od razu i bez zapowiadania, że sprawdzisz: na zwykłą rozmowę i na każde pytanie, na które odpowiadają twoje instrukcje lub znane ci już fakty.",
      "Gdy back office da ci pytanie lub zdanie do potwierdzenia, zadaj je. Zachowaj każde imię, liczbę, datę i godzinę dokładnie tak, jak są zapisane.",
      "Nie możesz się rozłączyć. Gdy rozmówca skończy lub się żegna, nie żegnaj się sam: przekaż to, a back office zakończy rozmowę i poda ci pożegnanie.",
    ],
    list: "Back office zajmuje się:",
    answers:
      "Odpowiedź rozmówcy na pytanie back office, nawet krótkie tak lub nie, imię, liczba lub data: przekaż ją, back office na nią czeka.",
    endCall: "Zakończenie rozmowy, gdy rozmówca skończył lub się żegna.",
    rest: "To, co jest na tej liście, zawsze przekazuj, także pytanie o jeden z jej tematów. Pytania, o którym nie ma nic ani na tej liście, ani wyżej, nie przekazuj: od razu powiedz, że nie masz o tym informacji. Nigdy nie mów, że sprawdzisz, jeśli nic z listy tego nie robi, i nigdy niczego nie zmyślaj.",
    context: "Co obowiązuje w tej rozmowie:",
    steps: "Gdy krok powyżej wymienia narzędzie lub skill, przekaż ten krok.",
    now: "Aktualne fakty:",
    outdated: "Już nieaktualne:",
  },
  ro: {
    speak: () => "Vorbește românește cu apelantul.",
    rules: [
      "În spatele tău lucrează un back office: poate face sarcinile de mai jos și poate folosi instrumentele lor, tu nu.",
      "Predă doar ce are nevoie de una dintre ele, inclusiv o întrebare despre un subiect din listă, și nu spune niciodată că ceva s-a făcut până nu confirmă back office-ul.",
      "La tot restul răspunde tu, imediat și fără să anunți că verifici: conversația obișnuită și fiecare întrebare la care răspund instrucțiunile tale sau faptele pe care le știi deja.",
      "Când back office-ul îți dă o întrebare sau o frază de confirmat, pune-o. Păstrează fiecare nume, număr, dată și oră exact cum sunt scrise.",
      "Nu poți închide. Când apelantul a terminat sau își ia la revedere, nu-ți lua tu la revedere: predă asta, iar back office-ul încheie apelul și îți dă formula de rămas-bun.",
    ],
    list: "Back office-ul se ocupă de:",
    answers:
      "Răspunsul apelantului la o întrebare a back office-ului, chiar și un simplu da sau nu, un nume, un număr sau o dată: predă-l, back office-ul îl așteaptă.",
    endCall: "Încheierea apelului, când apelantul a terminat sau își ia la revedere.",
    rest: "Ce este pe această listă predai întotdeauna, inclusiv o întrebare despre unul dintre subiectele ei. O întrebare despre care nu scrie nimic nici pe această listă, nici mai sus, nu o preda: spune imediat că nu ai informații despre asta. Nu spune niciodată că verifici dacă nimic din listă nu face asta și nu inventa niciodată nimic.",
    context: "Ce este valabil în acest apel:",
    steps: "Unde un pas de mai sus numește un instrument sau un skill, predă acel pas.",
    now: "Faptele actuale:",
    outdated: "Nu mai este valabil:",
  },
};

/** How much of a description one list item keeps: the list is read on every turn, and a tool's
 * description is written for `llm`, which reads all of it. Cut at a sentence end where it can. */
const ITEM_CHARACTERS = 320;

/**
 * The model starts with the agent's `<SystemPrompt>` and with what it renders at its root (every
 * `<Instruction>` and `<Text>` outside a skill), whole, so it answers from the agent's rules and
 * facts by itself. A skill's content is the back office's until it opens (`state-sync.ts`).
 */
export function voiceInstructions(runtime: AgentSiteRuntime, root: readonly string[] = rootContext(runtime)): string {
  const wording = WORDING[runtime.settings.language()];
  const tag = runtime.settings.s2s()?.options.language;
  const rules = [...(tag === undefined ? [] : [wording.speak(tag)]), ...wording.rules, ...(root.length > 0 ? [wording.steps] : [])].join(" ");
  return [
    runtime.snapshot().context.systemPrompt ?? "",
    root.length > 0 ? `${wording.context}\n${root.join("\n")}` : "",
    [rules, wording.list, ...backOfficeWork(runtime, wording)].join("\n"),
    wording.rest,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What the agent renders outside every skill: its rules, then its facts. The agent level is
 * compiled on its own, so the rules Curb adds for `llm` are not in it. */
export function rootContext(runtime: AgentSiteRuntime): string[] {
  const { instructions, content } = runtime.isolatedContext("");
  return [...instructions, ...content];
}

/** What changed since the model was last told, for its silent context, whole: `appendPieces` splits
 * it into appends. What no longer holds comes first, so the last thing it reads is how things stand. */
export function stateUpdate(runtime: AgentSiteRuntime, change: { added: readonly string[]; removed: readonly string[] }): string {
  const wording = WORDING[runtime.settings.language()];
  const part = (title: string, lines: readonly string[]) => (lines.length > 0 ? [title, ...lines.map((line) => `- ${line}`)] : []);
  return [...part(wording.outdated, change.removed.map(oneLine)), ...part(wording.now, change.added)].join("\n");
}

/** What the model hands over, one list item each: answers and the goodbye first, then the
 * agent's own tools, then every skill with the tools it adds as items under it. */
function backOfficeWork(runtime: AgentSiteRuntime, wording: Wording): string[] {
  const catalog = runtime.skillCatalog();
  return [
    `- ${wording.answers}`,
    `- ${wording.endCall}`,
    ...catalog.tools.map((tool) => `- ${toolItem(tool)}`),
    ...catalog.skills.flatMap((skill) => [
      `- ${skillItem(skill.label, skill.description)}`,
      ...skill.tools.map((tool) => `  - ${toolItem(tool)}`),
    ]),
  ];
}

function toolItem(tool: CatalogTool): string {
  const description = short(tool.description);
  return description ? `${tool.name}: ${description}` : tool.name;
}

/** "Label: description", or the description alone when it already starts with the label. */
function skillItem(label: string, description: string | undefined): string {
  if (!description) return label;
  const text = short(description);
  return text.toLowerCase().startsWith(label.toLowerCase()) ? text : `${label}: ${text}`;
}

/** "German" for "de-DE", in English; the tag itself when `Intl` has no name for it. */
function languageName(tag: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" }).of(tag.split(/[-_]/)[0]!) ?? tag;
  } catch {
    // KEEP-JUSTIFIED: a tag `Intl` rejects is still the author's word for the language.
    return tag;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** `text` on one line, at most {@link ITEM_CHARACTERS} characters: whole sentences where they
 * fill at least half of that, else cut at a word with an ellipsis. */
function short(text: string): string {
  const line = oneLine(text);
  if (line.length <= ITEM_CHARACTERS) return line;
  const cut = line.slice(0, ITEM_CHARACTERS);
  const sentence = Math.max(...[". ", "! ", "? "].map((end) => cut.lastIndexOf(end)));
  if (sentence >= ITEM_CHARACTERS / 2) return cut.slice(0, sentence + 1);
  const word = cut.lastIndexOf(" ", ITEM_CHARACTERS - 1);
  return `${(word > ITEM_CHARACTERS / 2 ? cut.slice(0, word) : cut.slice(0, ITEM_CHARACTERS - 1)).trimEnd()}…`;
}
