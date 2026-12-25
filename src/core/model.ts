import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { CustomerConfig, ModelClient, ModelRequest, ModelResponse, PdfReader, Usage } from "./types";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const HAIKU_MODEL = "claude-haiku-5-5";

/** Priser i dollar per miljon tokens. Skrivning till minnet (cache) gäller i fem minuter. */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ModelInfo {
  label: string;
  price: Price;
  /** Över så många tokens i en fråga gäller ett högre pris. */
  longPromptTokens?: number;
  longPrice?: Price;
  /** Om Anthropic själv kan köra om en fråga på en reservmodell när modellen vägrar svara. */
  serverFallback: boolean;
}

/** Modellerna som går att välja för en kund. Priser från Anthropic, december 2026. */
export const MODELS: Record<string, ModelInfo> = {
  [DEFAULT_MODEL]: {
    label: "Sonnet 5.5",
    price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    serverFallback: true,
  },
  [HAIKU_MODEL]: {
    label: "Haiku 5.5",
    price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    longPromptTokens: 100_000,
    longPrice: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    serverFallback: false,
  },
};

export function isSupportedModel(model: unknown): model is string {
  return typeof model === "string" && Object.hasOwn(MODELS, model);
}

/** Serverns modell, från inställningen ANTHROPIC_MODEL. */
export function serverModel(envModel: string | undefined): string {
  return envModel || DEFAULT_MODEL;
}

/** Kundens egen modell om den har valts, annars serverns. */
export function modelFor(config: Pick<CustomerConfig, "model">, envModel: string | undefined): string {
  return config.model && isSupportedModel(config.model) ? config.model : serverModel(envModel);
}

/** Tokens i en enda fråga till AI:n: regler, kunskap och samtal. */
export function promptTokens(usage: Pick<Usage, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/** Vad ett anrop kostade i dollar. Okänd modell ger undefined. */
export function costUsd(model: string, usage: Usage): number | undefined {
  const info = isSupportedModel(model) ? MODELS[model]! : undefined;
  if (!info) return undefined;
  const long = info.longPromptTokens !== undefined && info.longPrice && promptTokens(usage) > info.longPromptTokens;
  const price = long ? info.longPrice! : info.price;
  return (
    (usage.inputTokens * price.input + usage.outputTokens * price.output + usage.cacheReadTokens * price.cacheRead + usage.cacheWriteTokens * price.cacheWrite) /
    1_000_000
  );
}

/** Lägger ihop två anrops förbrukning, till exempel när en fråga körs om på reservmodellen. */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: a.costUsd !== undefined && b.costUsd !== undefined ? a.costUsd + b.costUsd : undefined,
    promptTokens: Math.max(a.promptTokens ?? 0, b.promptTokens ?? 0),
  };
}

/** Det enda som behövs av Anthropics klient. Gör det möjligt att testa utan nätverk. */
export type SendFn = (params: MessageCreateParamsNonStreaming) => Promise<Anthropic.Beta.Messages.BetaMessage>;

/**
 * Bygger själva frågan till AI:n. Regler och kunskap är samma text mellan anrop och cachas,
 * så att de bara kostar en bråkdel från och med andra frågan.
 */
export function buildParams(model: string, { system, knowledge, messages, maxTokens, effort }: ModelRequest): MessageCreateParamsNonStreaming {
  const params: MessageCreateParamsNonStreaming = {
    model,
    max_tokens: maxTokens ?? 4000,
    system: [
      { type: "text", text: system },
      { type: "text", text: knowledge, cache_control: { type: "ephemeral" } },
    ],
    messages,
    // Kundtjänstfrågor är enkla. Låg effort ger snabba och billiga svar.
    output_config: { effort: effort ?? "low" },
  };
  // Om modellens säkerhetsfilter avböjer kör Anthropic om frågan på en reservmodell.
  // Bara vissa modeller har det. Haiku skulle svara med fel om listan skickades med.
  // Okända modeller (satta i ANTHROPIC_MODEL) får serverns reserv, som förut. Bara Haiku saknar den.
  if (MODELS[model]?.serverFallback !== false) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }
  return params;
}

/** Svar och förbrukning från ett anrop. */
async function callOnce(send: SendFn, model: string, request: ModelRequest): Promise<ModelResponse> {
  const response = await send(buildParams(model, request));
  const usage: Usage = {
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
  };
  usage.costUsd = costUsd(model, usage);
  usage.promptTokens = promptTokens(usage);

  if (response.stop_reason === "refusal") return { kind: "refusal", usage };
  // Svaret kan börja med AI:ns tankar. Bara texten visas.
  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  return { kind: "text", text, usage };
}

/**
 * En modell som kan användas av chatten. Modeller utan reserv hos Anthropic (Haiku) frågar
 * standardmodellen en gång om de vägrar svara. Det händer sällan.
 */
export function createModelClient(send: SendFn, model: string): ModelClient {
  return {
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const first = await callOnce(send, model, request);
      if (first.kind !== "refusal" || MODELS[model]?.serverFallback !== false) return first;
      const second = await callOnce(send, DEFAULT_MODEL, request);
      return { ...second, usage: addUsage(first.usage, second.usage) };
    },
  };
}

/** Instruktionen när AI:n skriver av en inskannad PDF-fil. */
const SCAN_PROMPT =
  "Skriv av all text i dokumentet, ordagrant och på dokumentets eget språk. Behåll rubriker och listor. " +
  "Skriv tabeller som rader med | mellan kolumnerna. Beskriv inte bilder och lägg inte till något eget. " +
  "Kan du inte läsa ett ord eller en siffra säkert, skriv [oläsligt]. Svara bara med texten.";

/** Base64 utan att hela filen blir en enda lång sträng på en gång. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Skriver av inskannade PDF-filer med Haiku. Låg effort räcker för att skriva av. */
export function createPdfReaderFrom(send: SendFn): PdfReader {
  return async (bytes) => {
    const response = await send({
      model: HAIKU_MODEL,
      max_tokens: 16_000,
      messages: [
        {
          role: "user",
          content: [
            { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(bytes) } },
            { type: "text", text: SCAN_PROMPT },
          ],
        },
      ],
      output_config: { effort: "low" },
    });
    const usage: Usage = {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
    };
    usage.costUsd = costUsd(HAIKU_MODEL, usage);
    usage.promptTokens = promptTokens(usage);
    // Ett avbrutet eller avböjt svar sparas inte. Halva bruksanvisningar är sämre än ingen.
    if (response.stop_reason !== "end_turn") return { text: "", usage };
    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    return { text, usage };
  };
}

export function createPdfReader(apiKey: string): PdfReader {
  const client = new Anthropic({ apiKey, timeout: 180_000, maxRetries: 1 });
  return createPdfReaderFrom((params) => client.beta.messages.create(params));
}

/**
 * Claude-klient för servern. API-nyckeln finns bara här och lämnar aldrig servern.
 */
export function createClaudeClient(apiKey: string, model: string = DEFAULT_MODEL, options: { timeoutMs?: number } = {}): ModelClient {
  const client = new Anthropic({ apiKey, timeout: options.timeoutMs ?? 45_000, maxRetries: 1 });
  return createModelClient((params) => client.beta.messages.create(params), model);
}
