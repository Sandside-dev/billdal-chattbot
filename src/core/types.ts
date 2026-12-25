import type { ExtractOptions } from "./extract";

/** En källa som chatten läser sin kunskap från. */
export interface SourceDef {
  /** Unikt id, till exempel "sida:/paket-och-priser-korkort/" eller "kurser". */
  id: string;
  /** Rubrik som visas för AI-modellen. */
  title: string;
  /** Adressen som hämtas. */
  url: string;
  /** Adressen som besökare ska skickas till, om den skiljer sig från `url`. */
  publicUrl?: string;
  /**
   * - "html": en vanlig webbsida
   * - "wp-page": en WordPress-sida som hämtas via WordPress eget gränssnitt (används för Chattinfo)
   * - "pdf": en PDF-fil, till exempel en meny eller prislista
   */
  kind: "html" | "wp-page" | "pdf";
  extract?: Omit<ExtractOptions, "baseUrl">;
  /** Sant för sidor som ingår i jämförelsen där avsnitt som upprepas på flera sidor bara tas med en gång. */
  dedupe?: boolean;
  /** Sant om det är i sin ordning att källan saknar text, till exempel en sidfot som inte finns på alla webbplatser. */
  optional?: boolean;
  /**
   * För PDF-filer: leta upp filen via en länk på en sida, till exempel knappen "SE MENY".
   * Då hittas en ny meny även om filens adress ändras. `url` används bara om ingen sådan inställning finns.
   */
  linkOn?: { url: string; text: string };
}

/** En hämtad och textomvandlad källa, så som den sparas. */
export interface SourceText {
  id: string;
  title: string;
  url: string;
  text: string;
  /** När innehållet senast ändrades (ISO-tid). */
  changedAt: string;
  /** Fingeravtryck av filen, för källor som är filer. Om filen inte har ändrats behöver den inte läsas om. */
  fingerprint?: string;
  /** PDF-filer som sidan länkar till, när kunden har slagit på linkedPdfs. */
  pdfs?: PdfLink[];
  /** Adressen till sidans engelska version, om sidan själv anger en (hreflang="en"). */
  english?: string;
}

/** En länk till en PDF-fil på en sida, till exempel knappen "Bruksanvisning". */
export interface PdfLink {
  url: string;
  /** Länkens text, till exempel "Bruksanvisning". */
  text: string;
}

/**
 * PDF-filer som webbplatsens sidor länkar till, till exempel bruksanvisningar, produktblad och
 * reservdelslistor. Servern hittar dem när sidorna läses och läser sedan filerna som egna källor.
 */
export interface LinkedPdfConfig {
  on: boolean;
  /**
   * Låt AI:n skriva av inskannade filer, som saknar text. Görs en gång per fil och kostar några öre.
   * Kostnaden räknas in i kundens kostnad.
   */
  readScanned?: boolean;
  /** Filer vars adress innehåller någon av texterna hoppas över, till exempel "-no.pdf" för norska versioner. */
  skip?: string[];
}

/** En knapp som alltid syns i chattfönstret och öppnar en sida, till exempel "Boka rum". */
export interface WidgetAction {
  label: string;
  url: string;
}

/** Var chattknappen sitter. Används när hemsidan redan har en egen knapp i hörnet. */
export interface WidgetPosition {
  /** Höger eller vänster hörn. */
  side: "right" | "left";
  /** Avstånd från nederkanten i pixlar. Normalt 20 på dator och 12 på mobil. */
  bottom: number;
}

export interface WidgetConfig {
  greeting: string;
  suggestions: string[];
  /** Högst tre knappar under rubriken i chattfönstret. Får saknas. */
  actions?: WidgetAction[];
  /** Var chattknappen sitter. Saknas den sitter knappen nere till höger. */
  position?: WidgetPosition;
  /** Sant ger chattknappen en kant i huvudfärgen, så att den syns på sidor med samma färg som knappen. */
  launcherOutline?: boolean;
  /** Assistentens namn, till exempel "Bosse". Saknas det heter den bara AI-assistenten. */
  assistantName?: string;
  /**
   * Bild på assistenten: en hel https-adress eller en fil på chattservern, till exempel "/avatarer/bosse.jpg".
   * Syns på chattknappen, i rubriken och bredvid svaren. Saknas den visas en pratbubbla.
   */
  avatarUrl?: string;
  /** Sant visar raden "Drivs av Sandside" längst ned i chattfönstret. Bara serverägaren ändrar den. */
  poweredBy?: boolean;
  /** Text under inmatningsfältet. */
  disclaimer: string;
  colors: { primary: string; primaryText: string; accent: string; accentText: string };
}

/** Smart sökning för stora webbplatser: bara de delar som passar frågan skickas till AI:n. */
export interface SearchConfig {
  on: boolean;
  /** Högst så många tecken från sökningen per fråga. Saknas det gäller 14 000. */
  contextChars?: number;
  /** Sidor som alltid följer med i sin helhet, till exempel kontaktsidan ("/kontakt/"). Högst fem. */
  alwaysPaths?: string[];
  /**
   * Ord som besökarna använder men som webbplatsen inte gör. Börjar ett ord i frågan med `word`
   * söks även orden i `also`, till exempel "renover" → "remanufacturing". Högst 30.
   */
  synonyms?: SearchSynonym[];
  /**
   * Där webbplatsens kategorisidor ligger, till exempel "/produktkategori/". Produkterna som en
   * kategorisida länkar till får kategorins namn i sidkartan, så att listor som "allt för vägunderhåll" blir hela.
   */
  categoryPath?: string;
}

export interface SearchSynonym {
  word: string;
  also: string;
}

/** Ett ämne i kontaktformuläret, till exempel "Bygg", och vart ärendet skickas. */
export interface LeadTopic {
  label: string;
  /** E-postadressen som får ärenden om ämnet. Tom betyder formulärets vanliga adress. */
  to: string;
}

/** Kontaktformuläret i chatten: "Ring upp mig" och "Skicka meddelande". */
export interface LeadConfig {
  on: boolean;
  /** Dit ärenden skickas när ämnet saknar egen adress. */
  to: string;
  /** Ämnen som besökaren väljer bland. Högst sex. Får vara tom. */
  topics: LeadTopic[];
}

export interface CustomerConfig {
  id: string;
  name: string;
  /** Orten. Får vara tom. */
  city: string;
  /** Vad företaget är, med artikel: "en trafikskola", "en frisörsalong", "ett företag". */
  kind: string;
  /** Hur företaget omtalas i bestämd form: "trafikskolan", "salongen", "företaget". */
  label: string;
  /** Vad besökare brukar fråga om: "utbildningar, paket, priser, kursdatum och villkor". */
  topics: string;
  /** Egna regler till AI:n för just den här kunden, en per rad. Får vara tom. */
  extraRules: string;
  /**
   * Ord och fraser som aldrig får stå i ett svar, till exempel "vill du" för en kund som vill att chatten
   * säljer självsäkert. Står något av dem i svaret får AI:n skriva om svaret en gång. Får saknas.
   */
  bannedPhrases?: string[];
  siteUrl: string;
  phone: string;
  email: string;
  /** Vart besökaren skickas för att boka och köpa. Får vara tom. */
  bookingUrl: string;
  contactUrl: string;
  privacyUrl: string;
  /** Webbplatser som får bädda in chatten. */
  allowedOrigins: string[];
  /** Webbplatser som chatten får länka till. */
  allowedLinkHosts: string[];
  /** Sitemap som listar sidorna som ska läsas. Tom betyder att servern letar upp den själv. */
  sitemapUrl: string;
  /** Sidor i sitemapen som inte ska läsas (sökvägar). "/en/*" hoppar över allt under /en/. */
  excludePaths: string[];
  /** Inställningar för hur sidorna på kundens webbplats läses. */
  pageExtract: Omit<ExtractOptions, "baseUrl">;
  /** Källor utöver sidorna i sitemapen. */
  extraSources: SourceDef[];
  /** Läs också PDF-filerna som sidorna länkar till. Saknas det läses de inte. */
  linkedPdfs?: LinkedPdfConfig;
  /** Ta med länkar till YouTube-filmer som visas på sidorna, så att chatten kan tipsa om dem. */
  linkedVideos?: boolean;
  /** Valfri WordPress-sida där kunden skriver extra information. Tom betyder att bara adminpanelen används. */
  chatInfoUrl: string;
  /** Fast text som alltid följer med, till exempel länkar som inte står på någon sida. */
  staticNotes: string;
  /** AI-modellen för just den här kunden. Saknas den gäller serverns modell. Bara serverägaren kan ändra den. */
  model?: string;
  /** Smart sökning. Saknas den skickas hela kunskapen med varje fråga, som förut. Bara serverägaren ändrar den. */
  search?: SearchConfig;
  /** Kontaktformuläret i chatten. Saknas det finns inget formulär. */
  leads?: LeadConfig;
  widget: WidgetConfig;
  limits: {
    /** Högsta antal meddelanden per dygn, totalt för alla besökare. */
    dailyMessages: number;
    /**
     * Högsta antal frågor per besökare och dag. Därefter hänvisas besökaren till kundens telefon och e-post.
     * 0 betyder ingen gräns. Saknas den gäller 20.
     */
    visitorDailyMessages?: number;
    maxMessageChars: number;
    /** Högsta antal meddelanden i ett samtal. */
    maxHistory: number;
    /** Så många sidor måste vara inlästa innan chatten svarar. */
    minSources: number;
    /** Högsta antal sidor som läses från webbplatsen. */
    maxPages: number;
    /** Högsta antal tecken i kunskapen. Mer text gör varje svar dyrare. */
    maxKnowledgeChars: number;
  };
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Vad svaret kostade i dollar. Saknas när modellens pris inte är känt. */
  costUsd?: number;
  /** Tokens i den största enskilda frågan till AI:n. Priset för Haiku beror på den. */
  promptTokens?: number;
}

export interface ModelRequest {
  /** Fasta regler. */
  system: string;
  /** Kunskapen från webbplatsen. Samma text mellan anrop, så att den kan cachas. */
  knowledge: string;
  messages: ChatMessage[];
  /** Högst så många tokens i svaret. Utan värde gäller 4000. */
  maxTokens?: number;
  /** Hur mycket AI:n tänker innan den svarar. Utan värde gäller "low". */
  effort?: "low" | "medium";
}

export type ModelResponse = { kind: "text"; text: string; usage?: Usage } | { kind: "refusal"; usage?: Usage };

/** Skriver av texten i en inskannad PDF-fil med AI. */
export type PdfReader = (bytes: Uint8Array) => Promise<{ text: string; usage: Usage }>;

/** Det enda chatten behöver av AI-leverantören. Gör logiken testbar utan nätverk. */
export interface ModelClient {
  generate(request: ModelRequest): Promise<ModelResponse>;
}
