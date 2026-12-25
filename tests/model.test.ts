import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, HAIKU_MODEL, buildParams, costUsd, createModelClient, createPdfReaderFrom, modelFor, type SendFn } from "../src/core/model";

const request = { system: "Regler", knowledge: "<kunskap>Fakta</kunskap>", messages: [{ role: "user" as const, content: "Hej" }] };

/** Ett svar som ser ut som Anthropics. */
function reply(stop: "end_turn" | "refusal", text: string, usage: { input: number; output: number; read?: number; write?: number }) {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "x",
    stop_reason: stop,
    content: [
      { type: "thinking", thinking: "", signature: "abc" },
      { type: "text", text },
    ],
    usage: { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.read ?? 0, cache_creation_input_tokens: usage.write ?? 0 },
  } as unknown as Awaited<ReturnType<SendFn>>;
}

function recorder(answers: Awaited<ReturnType<SendFn>>[]) {
  const calls: Parameters<SendFn>[0][] = [];
  const send: SendFn = async (params) => {
    calls.push(params);
    const next = answers.shift();
    if (!next) throw new Error("Inga fler svar");
    return next;
  };
  return { send, calls };
}

describe("modellen", () => {
  it("skickar reservlistan till Sonnet men inte till Haiku", () => {
    const sonnet = buildParams(DEFAULT_MODEL, request);
    expect(sonnet.fallbacks).toBe("default");
    expect(sonnet.betas).toEqual(["server-side-fallback-2026-07-01"]);

    const haiku = buildParams(HAIKU_MODEL, request);
    expect(haiku.model).toBe(HAIKU_MODEL);
    expect(haiku.fallbacks).toBeUndefined();
    expect(haiku.betas).toBeUndefined();
    expect(haiku.output_config).toEqual({ effort: "low" });
    // Kunskapen cachas för båda.
    expect(JSON.stringify(haiku.system)).toContain("ephemeral");

    // En modell som inte finns i pristabellen (satt i ANTHROPIC_MODEL) behåller serverns reserv, som förut.
    expect(buildParams("claude-opus-5-5", request).fallbacks).toBe("default");
  });

  it("visar bara texten, inte AI:ns tankar", async () => {
    const { send } = recorder([reply("end_turn", "Hej på dig!", { input: 10, output: 5 })]);
    const response = await createModelClient(send, HAIKU_MODEL).generate(request);
    expect(response).toMatchObject({ kind: "text", text: "Hej på dig!" });
  });

  it("frågar Sonnet en gång när Haiku vägrar svara, och räknar ihop kostnaden", async () => {
    const { send, calls } = recorder([
      reply("refusal", "", { input: 1000, output: 0, write: 30_000 }),
      reply("end_turn", "Här är svaret.", { input: 1000, output: 200, write: 30_000 }),
    ]);
    const response = await createModelClient(send, HAIKU_MODEL).generate(request);
    expect(calls.map((c) => c.model)).toEqual([HAIKU_MODEL, DEFAULT_MODEL]);
    expect(calls[1]!.fallbacks).toBe("default");
    expect(response.kind).toBe("text");
    const haikuCost = costUsd(HAIKU_MODEL, { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 30_000 })!;
    const sonnetCost = costUsd(DEFAULT_MODEL, { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 30_000 })!;
    expect(response.usage?.costUsd).toBeCloseTo(haikuCost + sonnetCost, 10);
    expect(response.usage?.inputTokens).toBe(2000);
    // Den största enskilda frågan, inte summan av två.
    expect(response.usage?.promptTokens).toBe(31_000);
  });

  it("kör inte om när Sonnet vägrar, eftersom Anthropic redan har provat reservmodellen", async () => {
    const { send, calls } = recorder([reply("refusal", "", { input: 10, output: 0 })]);
    const response = await createModelClient(send, DEFAULT_MODEL).generate(request);
    expect(calls).toHaveLength(1);
    expect(response.kind).toBe("refusal");
  });

  it("räknar kostnaden efter modellens pris", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(costUsd(DEFAULT_MODEL, usage)).toBeCloseTo(12, 10);
    expect(costUsd("okand-modell", usage)).toBeUndefined();
    // Haiku under 100 000 tokens i frågan.
    expect(costUsd(HAIKU_MODEL, { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 50_000, cacheWriteTokens: 0 })).toBeCloseTo((1000 * 0.1 + 1000 * 0.5 + 50_000 * 0.01) / 1e6, 12);
    // Över 100 000 tokens gäller det högre priset.
    expect(costUsd(HAIKU_MODEL, { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 120_000, cacheWriteTokens: 0 })).toBeCloseTo((1000 * 0.5 + 1000 * 2.5 + 120_000 * 0.05) / 1e6, 12);
  });

  it("väljer kundens modell före serverns", () => {
    expect(modelFor({}, undefined)).toBe(DEFAULT_MODEL);
    expect(modelFor({}, "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(modelFor({ model: HAIKU_MODEL }, "claude-opus-5-5")).toBe(HAIKU_MODEL);
    // En modell som inte går att välja ignoreras.
    expect(modelFor({ model: "gpt" }, undefined)).toBe(DEFAULT_MODEL);
  });
});

describe("avskrift av inskannade PDF-filer", () => {
  it("skickar filen till Haiku och svarar med texten och kostnaden", async () => {
    const { send, calls } = recorder([reply("end_turn", " BRUKSANVISNING\nMaxlast 300 kg ", { input: 3000, output: 200 })]);
    const result = await createPdfReaderFrom(send)(new TextEncoder().encode("%PDF-1.4 bild"));
    expect(result.text).toBe("BRUKSANVISNING\nMaxlast 300 kg");
    expect(result.usage.costUsd).toBeCloseTo(costUsd(HAIKU_MODEL, { inputTokens: 3000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 })!);
    const params = calls[0]! as unknown as { model: string; messages: { content: { type: string; source?: { media_type: string; data: string } }[] }[] };
    expect(params.model).toBe(HAIKU_MODEL);
    const doc = params.messages[0]!.content[0]!;
    expect(doc.type).toBe("document");
    expect(doc.source!.media_type).toBe("application/pdf");
    expect(atob(doc.source!.data)).toBe("%PDF-1.4 bild");
  });

  it("sparar ingen halv avskrift", async () => {
    const cut = { ...reply("end_turn", "Halv text", { input: 1, output: 1 }), stop_reason: "max_tokens" } as Awaited<ReturnType<SendFn>>;
    const { send } = recorder([cut]);
    expect((await createPdfReaderFrom(send)(new Uint8Array([37, 80, 68, 70]))).text).toBe("");
  });
});
