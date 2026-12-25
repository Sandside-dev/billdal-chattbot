/**
 * Känner igen vilket språk besökaren skriver på, utan AI. Frågetestet 14 december visade att
 * Haiku ofta svarade på svenska när besökaren skrev på danska, tyska, polska, italienska eller finska,
 * eftersom allt runt frågan (regler och utdrag från webbplatsen) är på svenska. Känns ett annat språk
 * igen får AI:n en tydlig påminnelse om att svara på det språket.
 *
 * Igenkänningen räknar vanliga småord som bara finns i ett språk, och några bokstäver (ø, ß, ł).
 * Är det osäkert, till exempel för korta frågor som "Lyftsax 600?", returneras null och reglerna
 * gäller som vanligt ("svara på samma språk som besökaren").
 */

const MARKERS: Record<string, string> = {
  svenska:
    "är och hur vad vilken vilka vilket inte för till finns mycket väger kostar ska jag det någon något nån också skulle kommer behöver går vill ni vår våra hej tack",
  engelska:
    "the is are do does you your what how which where when why much many weigh weighs there any need want please hello hi of with and can have has it this that price cost costs get",
  "danska eller norska":
    "hvor hvad hva hvordan hvilken hvilke hvem jeg ikke er og til noget noe nogen meget mye også skal vil kun hvis dere jeres af være takk tak sælger selger",
  tyska: "haben sie ist der die das und wie was welche welcher gibt es ich für mit nicht ein eine einen kann können viel wieviel kostet wo auch bitte",
  polska: "ile jest jaka jaki jakie czy kosztuje gdzie się dla mam pan pani proszę dzień dobry cześć maksymalna nośność",
  finska: "kuinka paljon mikä mitä onko on ja voi voiko hinta maksaa missä minä te teillä kiitos hei nostaa painaa",
  italienska: "quanto quanta che il la è con di del della pesa costa avete dove sono una posso grazie buongiorno",
  franska: "est le les vous quel quelle combien avez pour des une je pèse coûte où merci bonjour",
  spanska: "cuánto cuanto qué el los las tiene tienen es para con una pesa cuesta dónde hola gracias por del",
};

const WORDS = new Map<string, Set<string>>(Object.entries(MARKERS).map(([lang, list]) => [lang, new Set(list.split(" "))]));

/** Bokstäver som nästan bara finns i ett av språken. */
const LETTERS: [RegExp, string][] = [
  [/[øæ]/, "danska eller norska"],
  [/ß/, "tyska"],
  [/[ąęłśżźćń]/, "polska"],
];

/**
 * Språket som besökaren skriver på, på svenska ("tyska", "danska eller norska"), eller null när det
 * är svenska eller osäkert.
 */
export function detectLanguage(text: string): string | null {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}]+/u).filter(Boolean);
  if (words.length < 2) return null;
  const score = new Map<string, number>();
  for (const [lang, set] of WORDS) score.set(lang, words.filter((w) => set.has(w)).length);
  for (const [pattern, lang] of LETTERS) if (pattern.test(lower)) score.set(lang, score.get(lang)! + 2);
  // "Har I ..." är danska för "Har ni ...". Stort I mitt i en mening är inte svenska.
  if (/\b(har|kan|vil|skal) I\b/i.test(text.replace(/\bi\b/g, ""))) score.set("danska eller norska", score.get("danska eller norska")! + 2);

  const swedish = score.get("svenska")!;
  let best: string | null = null;
  let bestScore = 0;
  for (const [lang, n] of score) {
    if (lang === "svenska") continue;
    if (n > bestScore) {
      best = lang;
      bestScore = n;
    }
  }
  return best && bestScore >= 2 && bestScore > swedish ? best : null;
}
