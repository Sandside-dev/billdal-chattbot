/**
 * Chattflödet: kontrollera indata, stoppa känsliga uppgifter, fråga AI-modellen
 * och kontrollera svaret innan det visas.
 */
import { checkReply, containsOwnContact, containsSensitiveData, removeStrayScript, replies, type GuardReason } from "./guardrails";
import type { Knowledge } from "./knowledge";
import { detectLanguage } from "./language";
import { addUsage } from "./model";
import { buildKnowledgeBlock, buildSystemPrompt, buildUserTurn, stockholmDate, swedishDate } from "./prompt";
import { hitsText, queryFromHistory, search, useEnglishLinks, type SearchIndex } from "./search";
import type { ChatMessage, CustomerConfig, ModelClient, Usage } from "./types";

export interface ChatResult {
  reply: string;
  /** Varför svaret ersattes av ett standardsvar, om det gjordes. */
  guard?: GuardReason;
  /** Vad kontrollen reagerade på. Loggas, men visas aldrig för besökaren. */
  guardDetail?: string;
  usage?: Usage;
  /** Sant när chattfönstret ska visa knapparna Ring upp mig och Skicka meddelande under svaret. */
  contact?: boolean;
  /** Med smart sökning: hur många bitar och tecken från webbplatsen som skickades med. */
  search?: { hits: number; chars: number };
  /** Sant när AI:n sa att den inte hade svaret. Räknas per ämne i statistiken. */
  unknown?: boolean;
  /** Sant när svaret innehöll förbjudna ord och skrevs om. */
  rewritten?: boolean;
}

/** Högst så många tokens per svar i chatten (tänkande och svar tillsammans). 1500 räckte inte: en jämförelse av alla glaslyftar klipptes av. */
export const CHAT_MAX_TOKENS = 3000;

/**
 * Frågor som jämför ett mått, en vikt eller en last med ett tal, till exempel "Är EL8 lättare än 400 kg?".
 * Med kort betänketid svarade Haiku ofta "Nej" först och sedan rätt siffra (frågetest 2). Då får AI:n tänka lite mer.
 */
export function isComparison(question: string): boolean {
  return /\b(större|mindre|lättare|tyngre|bredare|smalare|högre|lägre|längre|kortare|dyrare|billigare|mer|över|under)\s+än\s+(ca\s+)?\d/i.test(question) || /\b(klarar|räcker|tål|får plats)\b[^?]*\d/i.test(question);
}

/** Byter < och > mot ‹ och ›, så att text från besökaren inte kan låtsas vara serverns taggar. */
export function neutralizeTags(text: string): string {
  return text.replace(/</g, "‹").replace(/>/g, "›");
}

/** Tar bort raden [[KONTAKT]] ur svaret och säger om den fanns. */
export function takeContactMarker(text: string): { text: string; contact: boolean } {
  const pattern = /\[\[\s*kontakt\s*\]\]/gi;
  const contact = pattern.test(text);
  return { text: contact ? text.replace(pattern, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : text, contact };
}

/**
 * Tar bort raden [[VET_INTE]] ur svaret och säger om den fanns. Den betyder att AI:n inte hade svaret.
 * Servern räknar sådana svar per ämne, så att kunden ser vad som saknas på webbplatsen.
 */
export function takeUnknownMarker(text: string): { text: string; unknown: boolean } {
  const pattern = /\[\[\s*vet[ _]?inte\s*\]\]/gi;
  const unknown = pattern.test(text);
  return { text: unknown ? text.replace(pattern, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : text, unknown };
}

/** Säger vilka av de förbjudna orden som står i texten. Bara hela ord räknas, och stora och små bokstäver räknas lika. */
export function findBannedPhrases(text: string, phrases: string[] | undefined): string[] {
  if (!phrases?.length) return [];
  return phrases.filter((phrase) => {
    const words = phrase.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`(^|[^\\p{L}\\p{N}])${words.join("\\s+")}(?=$|[^\\p{L}\\p{N}])`, "iu").test(text);
  });
}

/** Ber AI:n skriva om ett svar som innehåller förbjudna ord. Besökaren ser aldrig den här texten. */
export function rewriteRequest(found: string[]): string {
  const list = found.map((p) => `"${p}"`).join(", ");
  return [
    `Det här är chattens server, inte besökaren. Ditt förra svar innehåller ${list}, som du enligt reglerna aldrig får skriva.`,
    "Skriv om hela svaret utan de orden. Gör om sådana meningar till raka påståenden eller rekommendationer, och stryk en fråga på slutet om den inte behövs.",
    "Behåll allt annat: fakta, priser, länkar och ton. Svara bara med det nya svaret.",
  ].join(" ");
}

/** Kontrollerar formatet på samtalet som webbläsaren skickar. Returnerar ett felmeddelande om något är fel. */
export function validateMessages(input: unknown, config: CustomerConfig): ChatMessage[] | string {
  const { maxHistory, maxMessageChars } = config.limits;
  if (!Array.isArray(input) || input.length === 0) return "Meddelanden saknas.";
  if (input.length > maxHistory) return "Samtalet har blivit för långt. Börja om för att fortsätta.";
  const messages: ChatMessage[] = [];
  for (const [i, m] of input.entries()) {
    if (typeof m !== "object" || m === null) return "Ogiltigt meddelande.";
    const { role, content } = m as Record<string, unknown>;
    const expected = i % 2 === 0 ? "user" : "assistant";
    if (role !== expected || typeof content !== "string" || !content.trim()) return "Ogiltigt meddelande.";
    // Assistentens egna svar får vara längre än besökarens meddelanden.
    const limit = expected === "user" ? maxMessageChars : maxMessageChars * 6;
    if (content.length > limit) return `Meddelandet är för långt (högst ${maxMessageChars} tecken).`;
    messages.push({ role: expected, content: content.trim() });
  }
  if (messages.at(-1)!.role !== "user") return "Sista meddelandet måste komma från besökaren.";
  return messages;
}

export interface AnswerDeps {
  model: ModelClient;
  knowledge: Knowledge;
  config: CustomerConfig;
  now?: Date;
  /** Sökindexet. Används när kunden har smart sökning påslagen. Saknas det skickas hela kunskapen. */
  search?: SearchIndex | null;
}

export async function answer(history: ChatMessage[], deps: AnswerDeps): Promise<ChatResult> {
  const { model, knowledge, config } = deps;
  const now = deps.now ?? new Date();
  const r = replies(config);

  // Känsliga uppgifter skickas aldrig vidare till AI-modellen.
  if (history.some((m) => m.role === "user" && containsSensitiveData(m.content))) {
    return { reply: r.sensitiveInput, guard: "sensitive_input" };
  }

  const question = history.at(-1)!.content;
  const leadsOn = config.leads?.on === true;

  // Med kontaktformulär skickas besökarens eget telefonnummer eller e-post aldrig till AI:n.
  // Besökaren får i stället knapparna till formuläret.
  if (leadsOn && containsOwnContact(question, knowledge.facts, config)) {
    return { reply: r.personalContact, guard: "personal_contact", contact: true };
  }

  // Smart sökning: bara de delar av webbplatsen som passar frågan skickas med.
  const index = config.search?.on && deps.search ? deps.search : null;
  let excerpts: string | undefined;
  let found: ChatResult["search"];
  if (index) {
    const hits = search(index, queryFromHistory(history, config.search?.synonyms), { maxChars: config.search?.contextChars });
    excerpts = hitsText(hits);
    found = { hits: hits.length, chars: hits.reduce((sum, h) => sum + h.chunk.text.length, 0) };
  }
  // Besökarens text och samtalet som webbläsaren skickar får inte kunna se ut som serverns egna taggar,
  // till exempel en falsk <extra_information_fran_foretaget>. Därför byts < och > mot liknande tecken.
  const language = detectLanguage(question);
  const messages: ChatMessage[] = [
    ...history.slice(0, -1).map((m) => ({ role: m.role, content: neutralizeTags(m.content) })),
    { role: "user", content: buildUserTurn(neutralizeTags(question), swedishDate(now), excerpts, language) },
  ];

  const system = buildSystemPrompt(config, { search: Boolean(index) });
  const knowledgeBlock = buildKnowledgeBlock(index ? index.fixed : knowledge.doc);
  const response = await model.generate({
    system,
    knowledge: knowledgeBlock,
    messages,
    // Svaren ska vara korta. Gränsen gör också ett missbrukat anrop billigare.
    maxTokens: CHAT_MAX_TOKENS,
    // Jämförelser och frågor på andra språk får tänka lite mer. Med kort betänketid svarade Haiku
    // ibland "Nej" före rätt siffra, eller på svenska trots påminnelsen (frågetest 2, 14 december).
    ...(isComparison(question) || language ? { effort: "medium" as const } : {}),
  });

  if (response.kind === "refusal") return { reply: r.refusal, guard: "refusal", usage: response.usage, search: found, contact: leadsOn || undefined };

  // Raden [[KONTAKT]] tas alltid bort. Knapparna visas bara när kunden har ett kontaktformulär.
  const unknownMarked = takeUnknownMarker(removeStrayScript(response.text.trim(), question));
  const unknown = unknownMarked.unknown || undefined;
  const marked = takeContactMarker(unknownMarked.text);
  let text = marked.text;
  const contact = leadsOn && marked.contact ? true : undefined;
  if (!text) return { reply: r.error, usage: response.usage, search: found };

  // Förbjudna ord, till exempel "vill du" hos en kund som vill att chatten säljer självsäkert.
  // AI:n får skriva om svaret en gång. Blir det inte bättre visas det första svaret.
  let usage = response.usage;
  let rewritten: true | undefined;
  const banned = findBannedPhrases(text, config.bannedPhrases);
  if (banned.length) {
    const second = await model.generate({
      system,
      knowledge: knowledgeBlock,
      messages: [...messages, { role: "assistant", content: response.text.trim() }, { role: "user", content: rewriteRequest(banned) }],
      maxTokens: CHAT_MAX_TOKENS,
    });
    usage = addUsage(usage, second.usage);
    if (second.kind === "text") {
      const candidate = takeContactMarker(takeUnknownMarker(removeStrayScript(second.text.trim(), question)).text).text;
      // Ett omskrivet svar som har tappat mer än hälften av texten har troligen tappat innehåll.
      if (candidate && candidate.length >= text.length / 2 && findBannedPhrases(candidate, config.bannedPhrases).length === 0) {
        text = candidate;
        rewritten = true;
      }
    }
  }

  const verdict = checkReply(text, { facts: knowledge.facts, config, todayMonthDay: stockholmDate(now).monthDay });
  if (!verdict.ok) {
    return { reply: verdict.replacement, guard: verdict.reason, guardDetail: verdict.detail, usage, search: found, contact: leadsOn || undefined };
  }
  // Skriver besökaren på till exempel engelska eller tyska, länkas sidornas engelska versioner när de finns.
  // Danska och norska besökare läser svenska. Bytet görs efter kontrollen av länkarna.
  const english = index?.englishUrls && language && language !== "danska eller norska";
  return { reply: english ? useEnglishLinks(text, index.englishUrls!) : text, usage, search: found, contact, unknown, rewritten };
}
