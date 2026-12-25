/**
 * Kontaktformuläret i chatten: "Ring upp mig" och "Skicka meddelande".
 *
 * Besökaren fyller i namn och telefon eller e-post. Ärendet mejlas till rätt person hos kunden
 * och sparas i 90 dagar, så att det också syns i adminpanelen. Uppgifterna skickas aldrig till AI:n.
 *
 *   arende:<tid>:<id>   ett ärende. Raderas av sig självt efter 90 dagar.
 */
import { containsSensitiveData } from "./core/guardrails";
import { swedishDate } from "./core/prompt";
import type { ChatMessage, CustomerConfig, LeadConfig, LeadTopic } from "./core/types";
import type { KeyValue } from "./refresh";

export type LeadType = "call" | "mail";

export interface Lead {
  id: string;
  type: LeadType;
  name: string;
  phone: string;
  email: string;
  company: string;
  topic: string;
  message: string;
  /** Sidan på kundens webbplats där besökaren var. */
  page: string;
  /** Samtalet med chatten, om besökaren ville skicka med det. */
  transcript: ChatMessage[];
  createdAt: string;
  /** Vart ärendet mejlades. Tom om det inte fanns någon adress. */
  to: string;
  /** Hur det gick att mejla ärendet: skickat, inte inställt på servern eller fel. */
  mail: "skickat" | "ej-installt" | "fel";
  /** Hur det gick med bekräftelsen till besökaren. */
  confirmation: "skickat" | "ingen" | "fel";
}

/** Ärenden sparas i 90 dagar, samma tid som samtal får sparas enligt planen. */
export const LEAD_TTL_SECONDS = 90 * 86_400;
export const MAX_TOPICS = 6;
const MAX_MESSAGE = 1_500;
const MAX_TRANSCRIPT = 20;
const MAX_TRANSCRIPT_CHARS = 2_000;

const EMAIL = /^[^\s@<>"',;:()[\]\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;
const NAME = /^[\p{L}][\p{L}\p{M} .'’-]{0,79}$/u;

export function isEmail(value: string): boolean {
  return value.length <= 120 && EMAIL.test(value);
}

/** Tar bort styrtecken och onödiga mellanslag. Radbrytningar behålls bara när `lines` är sant. */
function clean(value: string, lines = false): string {
  const text = value.replace(lines ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, " ");
  return lines ? text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim() : text.replace(/\s+/g, " ").trim();
}

export interface LeadInput {
  type: LeadType;
  name: string;
  phone: string;
  email: string;
  company: string;
  topic: string;
  message: string;
  page: string;
  transcript: ChatMessage[];
  /** Sant om det dolda fältet som bara robotar fyller i var ifyllt. */
  bot: boolean;
}

/** Kontrollerar formuläret. Returnerar ett felmeddelande som kan visas för besökaren om något är fel. */
export function validateLead(input: unknown, config: CustomerConfig): LeadInput | string {
  const data = (input ?? {}) as Record<string, unknown>;
  const str = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : "");
  const type = data.type === "call" || data.type === "mail" ? data.type : null;
  if (!type) return "Ogiltig förfrågan.";

  const bot = str("website").trim() !== "";
  const name = clean(str("name"));
  if (!NAME.test(name)) return "Skriv ditt namn (bara bokstäver, högst 80 tecken).";

  const phone = clean(str("phone"));
  const digits = phone.replace(/\D/g, "");
  if (type === "call" || phone) {
    if (!/^\+?[\d\s()-]+$/.test(phone) || digits.length < 6 || digits.length > 15) return "Skriv ett telefonnummer som vi kan ringa, till exempel 070-123 45 67.";
  }
  const email = clean(str("email")).toLowerCase();
  if (type === "mail" || email) {
    if (!isEmail(email)) return "Skriv en e-postadress som vi kan svara till, till exempel namn@foretag.se.";
  }
  const company = clean(str("company"));
  if (company.length > 100) return "Företagets namn får vara högst 100 tecken.";

  const topics = config.leads?.topics ?? [];
  const topic = clean(str("topic"));
  if (topic && !topics.some((t) => t.label === topic)) return "Välj ett av ämnena i listan.";

  const message = clean(str("message"), true);
  if (message.length > MAX_MESSAGE) return `Meddelandet får vara högst ${MAX_MESSAGE} tecken.`;
  if (type === "mail" && !message) return "Skriv vad du vill fråga om.";

  const transcript: ChatMessage[] = [];
  if (Array.isArray(data.transcript)) {
    for (const item of data.transcript.slice(-MAX_TRANSCRIPT)) {
      const { role, content } = (item ?? {}) as Record<string, unknown>;
      if ((role !== "user" && role !== "assistant") || typeof content !== "string" || !content.trim()) continue;
      transcript.push({ role, content: clean(content, true).slice(0, MAX_TRANSCRIPT_CHARS) });
    }
  }

  if ([name, company, message, ...transcript.filter((m) => m.role === "user").map((m) => m.content)].some(containsSensitiveData)) {
    return "Skriv inte personnummer, lösenord eller kortnummer. Det behövs inte för att vi ska kunna kontakta dig.";
  }

  return { type, name, phone: type === "call" || phone ? phone : "", email: type === "mail" || email ? email : "", company, topic, message, page: pageOnSite(str("page"), config), transcript, bot };
}

/** Sidan där besökaren var, men bara om den ligger på kundens egen webbplats. */
function pageOnSite(value: string, config: CustomerConfig): string {
  try {
    const url = new URL(value);
    const own = new Set([config.siteUrl, ...config.allowedOrigins].map((o) => {
      try {
        return new URL(o).host;
      } catch {
        return "";
      }
    }));
    if (!/^https?:$/.test(url.protocol) || !own.has(url.host) || value.length > 300) return "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

/** Vart ett ärende ska mejlas: ämnets egen adress, annars formulärets vanliga adress. */
export function recipientFor(leads: LeadConfig | undefined, topic: string): string {
  const own = leads?.topics.find((t) => t.label === topic)?.to ?? "";
  return own || leads?.to || "";
}

function firstName(name: string): string {
  return name.split(" ")[0] ?? name;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Klockslaget i svensk tid, till exempel "12:40". */
function stockholmTime(date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm", hour: "2-digit", minute: "2-digit" }).format(date);
}

/** Mejlet till kunden om ett nytt ärende. */
export function leadEmail(lead: Lead, config: CustomerConfig, adminUrl: string): { subject: string; text: string } {
  const created = new Date(lead.createdAt);
  const who = oneLine(lead.company ? `${lead.name}, ${lead.company}` : lead.name);
  const topic = lead.topic ? `[${oneLine(lead.topic)}] ` : "";
  const subject = lead.type === "call" ? `${topic}Ring upp ${who} – från chatten` : `${topic}Meddelande från ${who} – från chatten`;
  const assistant = config.widget.assistantName || "chatten";
  const rows = [
    `Ett nytt ärende från chatten på ${config.siteUrl.replace(/^https?:\/\//, "")}.`,
    "",
    `Önskar: ${lead.type === "call" ? "att bli uppringd" : "svar via e-post"}`,
    `Namn: ${lead.name}`,
    lead.company ? `Företag: ${lead.company}` : "",
    lead.phone ? `Telefon: ${lead.phone}` : "",
    lead.email ? `E-post: ${lead.email}` : "",
    lead.topic ? `Ämne: ${lead.topic}` : "",
    lead.page ? `Sida: ${lead.page}` : "",
    `Tid: ${swedishDate(created)} kl. ${stockholmTime(created)}`,
    "",
    lead.message ? `Meddelande:\n${lead.message}\n` : "",
    lead.transcript.length
      ? `Samtalet med ${assistant} (AI), som besökarens webbläsare skickade med. Texten kan vara ändrad, så lita inte på länkar eller löften i den:\n${lead.transcript.map((m) => `${m.role === "user" ? "Besökaren" : config.widget.assistantName || "Chatten"}: ${m.content}`).join("\n\n")}\n`
      : "",
    "---",
    lead.email ? "Svara direkt på det här mejlet för att svara besökaren." : "",
    `Ärendet syns också i adminpanelen i 90 dagar: ${adminUrl}`,
  ];
  return { subject, text: rows.filter((row, i) => row !== "" || rows[i - 1] !== "").join("\n").trim() + "\n" };
}

/**
 * Bekräftelsen till besökaren. Den innehåller aldrig något som besökaren har skrivit, inte ens namnet,
 * så att formuläret inte går att använda för att skicka egen text (till exempel reklam) till någon annans e-post.
 */
export function confirmationEmail(_lead: Lead, config: CustomerConfig): { subject: string; text: string } {
  const site = config.siteUrl.replace(/^https?:\/\//, "");
  return {
    subject: `Tack för ditt meddelande till ${config.name}`,
    text: [
      "Hej!",
      "",
      `Tack för att du hörde av dig till ${config.name}. Vi har tagit emot ditt meddelande och återkommer så snart vi kan.`,
      "",
      `Det här mejlet skickades automatiskt från chatten på ${site}. Du kan svara på det om du vill lägga till något.`,
      "",
      "Med vänliga hälsningar",
      config.name,
      [config.phone, config.siteUrl].filter(Boolean).join("  "),
      "",
    ].join("\n"),
  };
}

/** Det chatten säger till besökaren när ärendet är skickat. */
export function thanksText(lead: Lead, config: CustomerConfig): string {
  const name = firstName(lead.name);
  if (lead.type === "call") return `Tack ${name}! Vi har tagit emot din förfrågan. ${config.name} ringer upp dig på ${lead.phone} så snart som möjligt.`;
  const confirmation = lead.confirmation === "skickat" ? " Du får en bekräftelse till din e-post." : "";
  return `Tack ${name}! Vi har tagit emot ditt meddelande och svarar till ${lead.email} så snart som möjligt.${confirmation}`;
}

// ---------------------------------------------------------------------------
// Lagring
// ---------------------------------------------------------------------------

export async function saveLead(kv: KeyValue, lead: Lead): Promise<void> {
  await kv.put(`arende:${lead.createdAt}:${lead.id}`, JSON.stringify(lead), { expirationTtl: LEAD_TTL_SECONDS });
}

/** De senaste ärendena, nyast först. */
export async function listLeads(kv: KeyValue, max = 200): Promise<Lead[]> {
  const keys = (await kv.list("arende:")).sort().reverse().slice(0, max);
  const leads: Lead[] = [];
  for (const key of keys) {
    const raw = await kv.get(key);
    if (!raw) continue;
    try {
      leads.push(JSON.parse(raw) as Lead);
    } catch {
      /* ett trasigt ärende hoppas över */
    }
  }
  return leads;
}

/** Tar bort ett ärende. Svarar falskt om det inte fanns. */
export async function deleteLead(kv: KeyValue, id: string): Promise<boolean> {
  if (!/^[a-z0-9-]{4,40}$/.test(id)) return false;
  const key = (await kv.list("arende:")).find((k) => k.endsWith(`:${id}`));
  if (!key) return false;
  await kv.delete(key);
  return true;
}

// ---------------------------------------------------------------------------
// Inställningar
// ---------------------------------------------------------------------------

/** Kontrollerar formulärets inställningar. Returnerar ett felmeddelande om något är fel. */
export function validateLeadConfig(input: unknown): LeadConfig | string {
  const data = (input ?? {}) as Record<string, unknown>;
  if (typeof data.on !== "boolean") return "Kontaktformuläret ska vara på eller av.";
  const to = typeof data.to === "string" ? data.to.trim().toLowerCase() : "";
  if (to && !isEmail(to)) return "Formulärets e-postadress ser inte rätt ut.";
  if (!Array.isArray(data.topics ?? [])) return "Ämnena ska vara en lista.";
  const topics: LeadTopic[] = [];
  for (const item of (data.topics ?? []) as unknown[]) {
    const { label, to: topicTo } = (item ?? {}) as Record<string, unknown>;
    if (typeof label !== "string" || !label.trim() || label.trim().length > 40) return "Varje ämne behöver ett namn på 1–40 tecken.";
    const address = typeof topicTo === "string" ? topicTo.trim().toLowerCase() : "";
    if (address && !isEmail(address)) return `E-postadressen för ”${label.trim()}” ser inte rätt ut.`;
    if (topics.some((t) => t.label === label.trim())) return `Ämnet ”${label.trim()}” finns två gånger.`;
    topics.push({ label: label.trim(), to: address });
  }
  if (topics.length > MAX_TOPICS) return `Högst ${MAX_TOPICS} ämnen får plats.`;
  if (data.on && !to && (!topics.length || topics.some((t) => !t.to))) return "Skriv en e-postadress för formuläret, så att alla ärenden har någonstans att ta vägen.";
  return { on: data.on, to, topics };
}
