import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { clearKnowledgeCache, daysBefore, type Env } from "../src/worker";
import { hashCode } from "../src/auth";
import { CONFIG } from "./exempelkund";
import { BILLDAL_CONFIG } from "../src/kunder/billdal";
import { buildKnowledge, DEFAULT_CHAT_INFO } from "../src/core/knowledge";
import { finalizeConfig, type Tenant } from "../src/tenants";

const BASE = "https://chatt.example";
const CODE = "abcd-efgh-jkmn-pqrs-tuvw";
const TOKEN = "serverns-hemliga-losenord";
const VALID_KEY = "sk-ant-api03-" + "a".repeat(40) + "WXYZ";

interface Options {
  chatOn?: boolean;
  sources?: number;
  sharedKey?: string;
  adminToken?: string;
  limiterOk?: boolean;
  tenant?: boolean;
  useSharedKey?: boolean;
  /** Högsta antal frågor per besökare och dag. */
  visitorLimit?: number;
}

async function fakeEnv(options: Options = {}) {
  const data = new Map<string, string>();
  const sources = Array.from({ length: options.sources ?? 6 }, (_, i) => ({
    id: `s${i}`,
    title: `Sida ${i}`,
    url: `https://skolan.example/s${i}/`,
    text: `Text ${i}`,
    changedAt: "2026-11-11T10:00:00Z",
  }));
  const knowledge = buildKnowledge({
    sources,
    dedupeIds: new Set(),
    chatInfo: { ...DEFAULT_CHAT_INFO, on: options.chatOn ?? true },
    staticNotes: "",
    now: new Date("2026-11-11T10:00:00Z"),
  });
  if (options.tenant !== false) {
    const config = options.visitorLimit === undefined ? CONFIG : { ...CONFIG, limits: { ...CONFIG.limits, visitorDailyMessages: options.visitorLimit } };
    const tenant: Tenant = { id: "skolan", config: finalizeConfig(config), createdAt: "2026-11-11T10:00:00Z", codeHash: await hashCode(CODE), useSharedKey: options.useSharedKey ?? true };
    data.set("kund:skolan", JSON.stringify(tenant));
    data.set("kunder", JSON.stringify(["skolan"]));
    data.set("k:skolan:knowledge", JSON.stringify(knowledge));
    data.set("k:skolan:panel", JSON.stringify({ on: options.chatOn ?? true, extra: "", skipPaths: [] }));
  }
  const env = {
    KV: {
      get: async (key: string) => data.get(key) ?? null,
      put: async (key: string, value: string) => void data.set(key, value),
      delete: async (key: string) => void data.delete(key),
      list: async ({ prefix }: { prefix: string }) => ({ keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) }),
    },
    ASSETS: { fetch: async () => new Response("fil", { status: 200 }) },
    LIMITER: { limit: async () => ({ success: options.limiterOk ?? true }) },
    ANTHROPIC_API_KEY: options.sharedKey,
    ADMIN_TOKEN: options.adminToken,
  } as unknown as Env;
  return { env, data };
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const SITE = "https://skolan.example";

function chatRequest(body: unknown, origin: string | null = SITE, tenant = "skolan"): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (origin) headers.Origin = origin;
  return new Request(`${BASE}/api/k/${tenant}/chat`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

const question = { messages: [{ role: "user", content: "Vad kostar det?" }] };

/** Loggar in och ger tillbaka kakan som webbläsaren skulle skicka med. */
async function login(env: Env, body: { kund?: string; kod: string }): Promise<{ status: number; cookie: string; body: Record<string, unknown> }> {
  const response = await worker.fetch(new Request(`${BASE}/api/admin/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: BASE }, body: JSON.stringify(body) }), env, ctx);
  const cookie = (response.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  return { status: response.status, cookie, body: (await response.json()) as Record<string, unknown> };
}

function admin(env: Env, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { Cookie: cookie, Origin: BASE };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return worker.fetch(new Request(`${BASE}/api/admin/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx) as Promise<Response>;
}

beforeEach(() => clearKnowledgeCache());
afterEach(() => vi.unstubAllGlobals());

describe("GET /api/k/<kund>/status", () => {
  it("ger chattfönstret dess inställningar", async () => {
    const { env } = await fakeEnv();
    const response = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`, { headers: { Origin: SITE } }), env, ctx);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ on: true, ready: true, name: CONFIG.name, actions: [], position: null, launcherOutline: false });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
  });

  it("säger ifrån när chatten är avstängd eller inte har hunnit läsa in sidorna", async () => {
    const off = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), (await fakeEnv({ chatOn: false })).env, ctx);
    expect(await off.json()).toMatchObject({ on: false });
    clearKnowledgeCache();
    const notReady = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), (await fakeEnv({ sources: 2 })).env, ctx);
    expect(await notReady.json()).toMatchObject({ on: true, ready: false });
  });

  it("ger inga CORS-rubriker till andra webbplatser", async () => {
    const response = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`, { headers: { Origin: "https://annan.example" } }), (await fakeEnv()).env, ctx);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("svarar 404 för en kund som inte finns", async () => {
    const { env } = await fakeEnv();
    expect((await worker.fetch(new Request(`${BASE}/api/k/okand/status`), env, ctx)).status).toBe(404);
    expect((await worker.fetch(chatRequest(question, SITE, "okand"), env, ctx)).status).toBe(404);
  });
});

describe("POST /api/k/<kund>/chat", () => {
  it("avvisar andra webbplatser", async () => {
    const response = await worker.fetch(chatRequest(question, "https://annan.example"), (await fakeEnv({ sharedKey: "x" })).env, ctx);
    expect(response.status).toBe(403);
  });

  it("avvisar trasiga och felaktiga förfrågningar", async () => {
    const { env } = await fakeEnv({ sharedKey: "x" });
    expect((await worker.fetch(chatRequest("inte json"), env, ctx)).status).toBe(400);
    expect((await worker.fetch(chatRequest({ messages: [] }), env, ctx)).status).toBe(400);
    expect((await worker.fetch(chatRequest({ messages: [{ role: "user", content: "x".repeat(5000) }] }), env, ctx)).status).toBe(400);
  });

  it("svarar med ett meddelande när chatten är avstängd", async () => {
    const response = await worker.fetch(chatRequest(question), (await fakeEnv({ chatOn: false, sharedKey: "x" })).env, ctx);
    expect(await response.json()).toMatchObject({ kind: "notice", reply: expect.stringContaining("avstängd") });
  });

  it("svarar med ett meddelande när sidorna inte är inlästa", async () => {
    const response = await worker.fetch(chatRequest(question), (await fakeEnv({ sources: 2, sharedKey: "x" })).env, ctx);
    expect(await response.json()).toMatchObject({ kind: "notice", reply: expect.stringContaining("starta") });
  });

  it("bromsar den som skickar för många frågor", async () => {
    const response = await worker.fetch(chatRequest(question), (await fakeEnv({ sharedKey: "x", limiterOk: false })).env, ctx);
    expect(response.status).toBe(429);
  });

  it("stannar vid dygnsgränsen utan att anropa AI:n", async () => {
    const { env, data } = await fakeEnv({ sharedKey: "x" });
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm" }).format(new Date());
    data.set(`k:skolan:stats:${day}`, JSON.stringify({ messages: CONFIG.limits.dailyMessages }));
    const response = await worker.fetch(chatRequest(question), env, ctx);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ kind: "notice", reply: expect.stringContaining("gräns") });
  });

  it("ger ett felmeddelande med kontaktuppgifter när API-nyckel saknas", async () => {
    const response = await worker.fetch(chatRequest(question), (await fakeEnv()).env, ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ kind: "notice", reply: expect.stringContaining(CONFIG.phone) });
  });

  it("loggar vilken sorts uppgift faktakontrollen stoppade, men aldrig själva uppgiften", async () => {
    // Svaret innehåller ett telefonnummer som inte finns i kunskapen, till exempel besökarens eget.
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "Vi ringer dig på 0709 99 99 99." }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
    try {
      const response = await worker.fetch(chatRequest(question), (await fakeEnv({ sharedKey: "x" })).env, ctx);
      expect(((await response.json()) as { kind: string }).kind).toBe("notice");
      const chatLog = JSON.parse(logs.find((line) => line.includes('"event":"chat"'))!) as Record<string, unknown>;
      expect(chatLog.guard).toBeTruthy();
      expect(logs.join("\n")).not.toMatch(/0709|99 99/);
    } finally {
      spy.mockRestore();
    }
  });

  it("räknar frågans ämne i statistiken men sparar aldrig själva frågan", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "Det står på prissidan." }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const { env, data } = await fakeEnv({ sharedKey: "x", adminToken: TOKEN });
    const secret = "Vad kostar det för Kalle Testsson 0709999999?";
    await worker.fetch(chatRequest({ messages: [{ role: "user", content: secret }] }), env, waitCtx);
    await Promise.all(pending);
    await worker.fetch(chatRequest({ messages: [{ role: "user", content: "När är nästa riskutbildning?" }] }), env, waitCtx);
    await Promise.all(pending);

    // Bara antal per ämne sparas. Varken frågan, namnet eller numret finns någonstans.
    const stored = [...data.values()].join("\n");
    expect(stored).not.toContain("Kalle");
    expect(stored).not.toContain("0709999999");

    const { cookie } = await login(env, { kod: CODE });
    const status = (await (await admin(env, cookie, "GET", "status")).json()) as {
      topTopics: { label: string; count: number }[];
      topSuggestions: { text: string; count: number }[];
    };
    expect(status.topTopics).toEqual(expect.arrayContaining([{ label: "Priser och betalning", count: 1 }, { label: "Datum och öppettider", count: 1 }]));
    // Den andra frågan är en av skolans förslagsknappar och räknas därför också för sig.
    expect(status.topSuggestions).toEqual([{ text: "När är nästa riskutbildning?", count: 1 }]);
  });

  it("räknar svar där chatten inte visste, per ämne, och visar aldrig markeringen", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "Den uppgiften har jag inte. Ring oss gärna.\n[[VET_INTE]]" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const { env } = await fakeEnv({ sharedKey: "x", adminToken: TOKEN });
    const response = await worker.fetch(chatRequest({ messages: [{ role: "user", content: "Vad kostar en lektion med släp?" }] }), env, waitCtx);
    await Promise.all(pending);
    expect(((await response.json()) as { reply: string }).reply).toBe("Den uppgiften har jag inte. Ring oss gärna.");

    const { cookie } = await login(env, { kod: CODE });
    const status = (await (await admin(env, cookie, "GET", "status")).json()) as { unknown: { total: number; topics: { label: string; count: number }[] } };
    expect(status.unknown.total).toBe(1);
    expect(status.unknown.topics).toEqual(expect.arrayContaining([{ label: "Priser och betalning", count: 1 }]));
  });

  describe("gräns per besökare och dag", () => {
    function stubAnthropic() {
      vi.stubGlobal("fetch", async () =>
        new Response(
          JSON.stringify({ id: "msg", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Svar." }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    }
    function ask(env: Env, ip: string, pending: Promise<unknown>[]) {
      const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
      const request = new Request(`${BASE}/api/k/skolan/chat`, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE, "CF-Connecting-IP": ip }, body: JSON.stringify(question) });
      return worker.fetch(request, env, waitCtx).then(async (r) => {
        await Promise.all(pending);
        return { status: r.status, body: (await r.json()) as { reply: string; kind: string } };
      });
    }

    it("hänvisar besökaren till kundservice när dagens gräns är nådd, utan att spara IP-adressen", async () => {
      stubAnthropic();
      const { env, data } = await fakeEnv({ sharedKey: "x", visitorLimit: 2 });
      const pending: Promise<unknown>[] = [];
      expect((await ask(env, "203.0.113.5", pending)).body.kind).toBe("answer");
      expect((await ask(env, "203.0.113.5", pending)).body.kind).toBe("answer");
      const third = await ask(env, "203.0.113.5", pending);
      expect(third.status).toBe(429);
      expect(third.body.kind).toBe("notice");
      expect(third.body.reply).toContain(CONFIG.phone);
      // En annan besökare påverkas inte.
      expect((await ask(env, "198.51.100.7", pending)).body.kind).toBe("answer");
      // IP-adresserna finns ingenstans i lagringen, bara slumpade fingeravtryck.
      const everything = [...data.keys(), ...data.values()].join("\n");
      expect(everything).not.toContain("203.0.113.5");
      expect(everything).not.toContain("198.51.100.7");
      expect([...data.keys()].filter((k) => k.startsWith("k:skolan:besok:")).length).toBe(2);
    });

    it("har ingen gräns när den är satt till 0", async () => {
      stubAnthropic();
      const { env } = await fakeEnv({ sharedKey: "x", visitorLimit: 0 });
      const pending: Promise<unknown>[] = [];
      for (let i = 0; i < 4; i++) expect((await ask(env, "203.0.113.5", pending)).body.kind).toBe("answer");
    });

    it("kan ställas in av kunden i adminpanelen", async () => {
      const { env } = await fakeEnv({ adminToken: TOKEN });
      const { cookie } = await login(env, { kod: CODE });
      const before = (await (await admin(env, cookie, "GET", "status")).json()) as { settings: { visitorDailyMessages: number } };
      expect(before.settings.visitorDailyMessages).toBe(20);
      expect((await admin(env, cookie, "POST", "settings", { settings: { visitorDailyMessages: 5 } })).status).toBe(200);
      const after = (await (await admin(env, cookie, "GET", "status")).json()) as { settings: { visitorDailyMessages: number } };
      expect(after.settings.visitorDailyMessages).toBe(5);
      for (const bad of [-1, 2.5, "fem", 5000]) {
        expect((await admin(env, cookie, "POST", "settings", { settings: { visitorDailyMessages: bad } })).status).toBe(400);
      }
    });
  });

  it("använder inte ägarens gemensamma nyckel om ägaren har stängt av det för kunden", async () => {
    const response = await worker.fetch(chatRequest(question), (await fakeEnv({ sharedKey: "x", useSharedKey: false })).env, ctx);
    expect(response.status).toBe(503);
  });
});

describe("AI-märkning", () => {
  it("hälsningen säger alltid att det är en AI, även om kunden skriver en egen", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const status = async () => (await (await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), env, ctx)).json()) as { greeting: string };
    // Skolans hälsning nämner redan AI och lämnas som den är.
    expect((await status()).greeting).toBe(CONFIG.widget.greeting);
    const { cookie } = await login(env, { kod: CODE });
    expect((await admin(env, cookie, "POST", "settings", { settings: { greeting: "Välkommen till oss!" } })).status).toBe(200);
    const greeting = (await status()).greeting;
    expect(greeting).toMatch(/^Jag är en AI-assistent\./);
    expect(greeting).toContain("Välkommen till oss!");
  });
});

describe("inloggning i adminpanelen", () => {
  it("är helt avstängd om servern saknar lösenord", async () => {
    const { env } = await fakeEnv();
    expect((await login(env, { kund: "skolan", kod: CODE })).status).toBe(401);
    const bearer = await worker.fetch(new Request(`${BASE}/api/admin/status?kund=skolan`, { headers: { Authorization: "Bearer undefined" } }), env, ctx);
    expect(bearer.status).toBe(401);
  });

  it("släpper in kunden med bara koden, hur den än är skriven", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const ok = await login(env, { kod: " ABCD efgh-jkmn pqrs TUVW " });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ role: "customer", kund: "skolan" });
    expect(ok.cookie).toMatch(/^chatt_admin=.+/);
    expect((await admin(env, ok.cookie, "GET", "status")).status).toBe(200);
  });

  it("avvisar fel kod, okänd kund och förfalskad kaka", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    expect((await login(env, { kod: "fel-kod" })).status).toBe(401);
    expect((await login(env, { kod: "" })).status).toBe(401);
    expect((await login(env, { kund: "skolan", kod: "fel-kod" })).status).toBe(401);
    // Skickar någon med ett kund-id måste det stämma med koden.
    expect((await login(env, { kund: "okand", kod: CODE })).status).toBe(401);
    expect((await admin(env, "", "GET", "status")).status).toBe(401);
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    expect((await admin(env, cookie.slice(0, -4) + "0000", "GET", "status")).status).toBe(401);
  });

  it("släpper fortfarande in den som skickar kund-id och kod, som gamla länkar gör", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    expect((await login(env, { kund: "skolan", kod: CODE })).body).toMatchObject({ role: "customer", kund: "skolan" });
  });

  it("hittar kunder som skapades innan koden räckte, och bygger registret en gång", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const hash = await hashCode(CODE);
    expect(data.has("kod:" + hash)).toBe(false);
    expect((await login(env, { kod: CODE })).body).toMatchObject({ role: "customer", kund: "skolan" });
    expect(data.get("kod:" + hash)).toBe("skolan");
    expect(data.has("kodindex-klart")).toBe(true);
    // Efter det letar servern bara i registret.
    expect((await login(env, { kod: CODE })).status).toBe(200);
    expect((await login(env, { kod: "fel-kod" })).status).toBe(401);
  });

  it("låter en ny kund logga in med bara koden, och en borttagen kund inte alls", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const owner = await login(env, { kod: TOKEN });
    const created = (await (await admin(env, owner.cookie, "POST", "kunder", { id: "salong-anna", name: "Salong Anna", siteUrl: "https://salong.example", phone: "", email: "" })).json()) as { code: string };
    const customer = await login(env, { kod: created.code });
    expect(customer.body).toMatchObject({ role: "customer", kund: "salong-anna" });
    // Den gamla kunden hittas fortfarande.
    expect((await login(env, { kod: CODE })).body).toMatchObject({ kund: "skolan" });

    const remove = await worker.fetch(new Request(`${BASE}/api/admin/kunder?kund=salong-anna`, { method: "DELETE", headers: { Cookie: owner.cookie, Origin: BASE } }), env, ctx);
    expect(remove.status).toBe(200);
    expect((await login(env, { kod: created.code })).status).toBe(401);
    expect(data.has("kod:" + (await hashCode(created.code)))).toBe(false);
  });

  it("bromsar den som gissar koder", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, limiterOk: false });
    expect((await login(env, { kund: "skolan", kod: CODE })).status).toBe(429);
  });

  it("släpper in serverägaren med serverns lösenord, i panelen och från skript", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const owner = await login(env, { kod: TOKEN });
    expect(owner.body).toMatchObject({ role: "owner" });
    const me = (await (await admin(env, owner.cookie, "GET", "me")).json()) as { kunder: { id: string }[] };
    expect(me.kunder.map((k) => k.id)).toEqual(["skolan"]);
    const right = await worker.fetch(new Request(`${BASE}/api/admin/status?kund=skolan`, { headers: { Authorization: `Bearer ${TOKEN}` } }), env, ctx);
    expect(right.status).toBe(200);
    const wrong = await worker.fetch(new Request(`${BASE}/api/admin/status?kund=skolan`, { headers: { Authorization: "Bearer fel" } }), env, ctx);
    expect(wrong.status).toBe(401);
  });

  it("tar inte emot ändringar som skickas från en annan webbplats", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const response = await worker.fetch(
      new Request(`${BASE}/api/admin/settings`, { method: "POST", headers: { Cookie: cookie, Origin: "https://elak.example", "Content-Type": "application/json" }, body: "{}" }),
      env,
      ctx,
    );
    expect(response.status).toBe(403);
  });
});

describe("kunden i adminpanelen", () => {
  it("ser bara sin egen chatt och kommer inte åt ägarens funktioner", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    // Även om kunden försöker peka ut en annan kund är det den egna som visas.
    const status = (await (await admin(env, cookie, "GET", "status?kund=annan")).json()) as { kund: string };
    expect(status.kund).toBe("skolan");
    expect((await admin(env, cookie, "GET", "config")).status).toBe(404);
    expect((await admin(env, cookie, "POST", "kunder", { id: "ny", name: "Ny", siteUrl: "https://ny.example", phone: "", email: "" })).status).toBe(403);
    expect((await admin(env, cookie, "DELETE", "kunder")).status).toBe(404);
    expect((await admin(env, cookie, "POST", "shared-key", { use: true })).status).toBe(404);
  });

  it("kan stänga av chatten, och då slutar den svara", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    expect((await admin(env, cookie, "POST", "settings", { panel: { on: false } })).status).toBe(200);
    const status = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), env, ctx);
    expect(await status.json()).toMatchObject({ on: false });
  });

  it("kan ändra hälsning, färger och extra information", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const saved = await admin(env, cookie, "POST", "settings", {
      settings: { greeting: "Välkommen!", colors: { primary: "#112233" }, suggestions: ["En", " ", "Två"] },
      panel: { extra: "Vi har stängt vecka 29.", skipPaths: ["https://skolan.example/om-oss/"] },
    });
    expect(saved.status).toBe(200);
    const widget = (await (await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), env, ctx)).json()) as Record<string, unknown>;
    // Hälsningen nämner inte AI, så meningen om att det är en AI läggs till först.
    expect(widget).toMatchObject({ greeting: "Jag är en AI-assistent. Välkommen!", suggestions: ["En", "Två"], colors: { primary: "#112233" } });
    expect(JSON.parse(data.get("k:skolan:panel")!)).toMatchObject({ extra: "Vi har stängt vecka 29.", skipPaths: ["/om-oss/"] });
    expect(JSON.parse(data.get("k:skolan:knowledge")!).doc).toContain("Vi har stängt vecka 29.");
  });

  it("stoppar ogiltiga färger och länkar", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    expect((await admin(env, cookie, "POST", "settings", { settings: { colors: { primary: "red;} body{display:none" } } })).status).toBe(400);
    expect((await admin(env, cookie, "POST", "settings", { settings: { bookingUrl: "javascript:alert(1)" } })).status).toBe(400);
    expect((await admin(env, cookie, "POST", "settings", { settings: { name: "" } })).status).toBe(400);
  });

  it("kan byta inloggningskod: den gamla slutar gälla, den nya fungerar", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const first = await login(env, { kund: "skolan", kod: CODE });
    const second = await login(env, { kund: "skolan", kod: CODE });
    const response = await admin(env, first.cookie, "POST", "code");
    const { code } = (await response.json()) as { code: string };
    expect(code).toMatch(/^([a-z2-9]{4}-){4}[a-z2-9]{4}$/);
    // Den som bytte koden får en ny kaka och är kvar. Den andra inloggningen kastas ut.
    const renewed = (response.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    expect((await admin(env, renewed, "GET", "status")).status).toBe(200);
    expect((await admin(env, second.cookie, "GET", "status")).status).toBe(401);
    expect((await login(env, { kund: "skolan", kod: CODE })).status).toBe(401);
    expect((await login(env, { kund: "skolan", kod: code })).status).toBe(200);
    // Med bara koden: den gamla hittas inte längre, den nya gör det.
    expect((await login(env, { kod: CODE })).status).toBe(401);
    expect((await login(env, { kod: code })).body).toMatchObject({ role: "customer", kund: "skolan" });
  });
});

describe("API-nyckeln i adminpanelen", () => {
  function anthropic(status: number) {
    const calls: { url: string; key: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), key: new Headers(init?.headers).get("x-api-key") });
      return new Response("{}", { status });
    });
    return calls;
  }

  it("testar nyckeln, sparar den krypterad och visar bara slutet", async () => {
    const calls = anthropic(200);
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const saved = await admin(env, cookie, "POST", "key", { key: `  ${VALID_KEY}  ` });
    expect(saved.status).toBe(200);
    expect(calls).toEqual([{ url: "https://api.anthropic.com/v1/models?limit=1", key: VALID_KEY }]);

    // Nyckeln finns ingenstans i klartext: varken i lagringen eller i något svar.
    expect([...data.values()].join("\n")).not.toContain(VALID_KEY);
    const statusText = await (await admin(env, cookie, "GET", "status")).text();
    expect(statusText).not.toContain(VALID_KEY);
    expect(JSON.parse(statusText)).toMatchObject({ hasApiKey: true, apiKey: { own: true, hint: "WXYZ", broken: false, shared: false } });
  });

  it("sparar inte en nyckel som Anthropic underkänner eller som inte går att kontrollera", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    anthropic(401);
    expect((await admin(env, cookie, "POST", "key", { key: VALID_KEY })).status).toBe(400);
    anthropic(500);
    expect((await admin(env, cookie, "POST", "key", { key: VALID_KEY })).status).toBe(502);
    const calls = anthropic(200);
    expect((await admin(env, cookie, "POST", "key", { key: "inte-en-nyckel" })).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(JSON.parse(data.get("kund:skolan")!).apiKey).toBeUndefined();
  });

  it("går att ta bort, och en nyckel blir oanvändbar om serverns hemlighet byts", async () => {
    anthropic(200);
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    await admin(env, cookie, "POST", "key", { key: VALID_KEY });

    const other = { ...env, ADMIN_TOKEN: "ett-helt-annat-losenord" } as Env;
    const status = await worker.fetch(new Request(`${BASE}/api/admin/status?kund=skolan`, { headers: { Authorization: "Bearer ett-helt-annat-losenord" } }), other, ctx);
    expect(await status.json()).toMatchObject({ hasApiKey: false, apiKey: { own: true, broken: true } });

    expect((await admin(env, cookie, "DELETE", "key")).status).toBe(200);
    expect(await (await admin(env, cookie, "GET", "status")).json()).toMatchObject({ hasApiKey: false, apiKey: { own: false } });
  });
});

describe("serverägaren i adminpanelen", () => {
  it("skapar en ny kund som får en egen kod och en egen chatt", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, tenant: false });
    const owner = await login(env, { kod: TOKEN });
    const created = await admin(env, owner.cookie, "POST", "kunder", { id: "salong-anna", name: "Salong Anna", siteUrl: "https://www.salonganna.example/start", phone: "010-123", email: "hej@salonganna.example" });
    expect(created.status).toBe(200);
    const { code } = (await created.json()) as { code: string };

    const customer = await login(env, { kund: "salong-anna", kod: code });
    expect(customer.status).toBe(200);
    const widget = await worker.fetch(new Request(`${BASE}/api/k/salong-anna/status`, { headers: { Origin: "https://salonganna.example" } }), env, ctx);
    expect(await widget.json()).toMatchObject({ name: "Salong Anna", ready: false });
    expect(widget.headers.get("Access-Control-Allow-Origin")).toBe("https://salonganna.example");

    // Samma id går inte att använda två gånger, och ogiltiga id:n stoppas.
    expect((await admin(env, owner.cookie, "POST", "kunder", { id: "salong-anna", name: "X", siteUrl: "https://x.example", phone: "", email: "" })).status).toBe(409);
    expect((await admin(env, owner.cookie, "POST", "kunder", { id: "Inte Giltigt", name: "X", siteUrl: "https://x.example", phone: "", email: "" })).status).toBe(400);
    expect((await admin(env, owner.cookie, "POST", "kunder", { id: "admin", name: "X", siteUrl: "https://x.example", phone: "", email: "" })).status).toBe(400);
  });

  it("skapar Billdals Trafikskola från mallen", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, tenant: false });
    const owner = await login(env, { kod: TOKEN });
    expect((await admin(env, owner.cookie, "POST", "kunder", { mall: "billdal", id: "billdal" })).status).toBe(200);
    const config = (await (await admin(env, owner.cookie, "GET", "config?kund=billdal")).json()) as { config: typeof CONFIG };
    expect(config.config).toMatchObject({ name: "Billdals Trafikskola", label: "trafikskolan", phone: BILLDAL_CONFIG.phone });
    expect(config.config.extraSources.map((s) => s.id)).toEqual(BILLDAL_CONFIG.extraSources.map((s) => s.id));
  });

  it("kan ändra hela inställningsfilen, men inte spara en trasig", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN });
    const owner = await login(env, { kod: TOKEN });
    const { config } = (await (await admin(env, owner.cookie, "GET", "config?kund=skolan")).json()) as { config: typeof CONFIG };
    expect((await admin(env, owner.cookie, "POST", "config?kund=skolan", { config: { ...config, label: "skolan", id: "annat-id" } })).status).toBe(200);
    const after = (await (await admin(env, owner.cookie, "GET", "config?kund=skolan")).json()) as { config: typeof CONFIG };
    expect(after.config).toMatchObject({ label: "skolan", id: "skolan" });
    expect((await admin(env, owner.cookie, "POST", "config?kund=skolan", { config: { ...config, siteUrl: "inte en adress" } })).status).toBe(400);
    expect((await admin(env, owner.cookie, "POST", "config?kund=skolan", { config: { ...config, limits: { ...config.limits, maxPages: 5000 } } })).status).toBe(400);
  });

  it("tar bort en kund och allt som hör till den", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const owner = await login(env, { kod: TOKEN });
    expect((await admin(env, owner.cookie, "DELETE", "kunder?kund=skolan")).status).toBe(200);
    expect([...data.keys()].filter((k) => k !== "kunder")).toEqual([]);
    expect((await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), env, ctx)).status).toBe(404);
  });
});

describe("Bosse, AI-modell och kostnad", () => {
  /** Låtsas-Anthropic som sparar vilken modell varje fråga gick till. */
  function stubAnthropic(models: string[]) {
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      if (sent.model) models.push(sent.model);
      return new Response(
        JSON.stringify({ id: "msg", type: "message", role: "assistant", model: sent.model, content: [{ type: "text", text: "Svar." }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 100 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
  }

  it("ger chattfönstret assistentens namn och en hel adress till bilden", async () => {
    const { env, data } = await fakeEnv();
    const tenant = JSON.parse(data.get("kund:skolan")!) as Tenant;
    tenant.config.widget = { ...tenant.config.widget, assistantName: "Bosse", avatarUrl: "/avatarer/bosse.jpg", poweredBy: true };
    data.set("kund:skolan", JSON.stringify(tenant));
    const response = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`, { headers: { Origin: SITE } }), env, ctx);
    expect(await response.json()).toMatchObject({ assistantName: "Bosse", avatarUrl: `${BASE}/avatarer/bosse.jpg`, poweredBy: "Sandside" });

    clearKnowledgeCache();
    const plain = await worker.fetch(new Request(`${BASE}/api/k/skolan/status`, { headers: { Origin: SITE } }), (await fakeEnv()).env, ctx);
    expect(await plain.json()).toMatchObject({ assistantName: "", avatarUrl: "", poweredBy: "" });
  });

  it("låter bara serverägaren byta modell och se kostnaden, och nästa fråga går till den nya modellen", async () => {
    const models: string[] = [];
    stubAnthropic(models);
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const { env, data } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const knowledgeBefore = data.get("k:skolan:knowledge")!;
    await worker.fetch(chatRequest(question), env, waitCtx);
    await Promise.all(pending);
    expect(models).toEqual(["claude-sonnet-5-5"]);

    const customer = await login(env, { kod: CODE });
    expect((await admin(env, customer.cookie, "POST", "model", { model: "claude-haiku-5-5" })).status).toBe(404);
    const customerStatus = (await (await admin(env, customer.cookie, "GET", "status")).json()) as { stats: Record<string, Record<string, unknown>> };
    expect(customerStatus).not.toHaveProperty("cost");
    // Inte heller kostnaden per dag.
    for (const day of Object.values(customerStatus.stats)) {
      expect(day).toHaveProperty("messages");
      expect(day).not.toHaveProperty("costUsd");
      expect(day).not.toHaveProperty("promptTokensMax");
    }

    const owner = await login(env, { kod: TOKEN });
    const before = (await (await admin(env, owner.cookie, "GET", "status?kund=skolan")).json()) as { model: string; cost: { usd: number; answers: number; promptTokensMax: number } };
    expect(before.model).toBe("claude-sonnet-5-5");
    // Sonnet 5.5: 1 000 tokens in à 2 dollar och 100 tokens ut à 10 dollar per miljon.
    expect(before.cost.answers).toBe(1);
    expect(before.cost.usd).toBeCloseTo(0.003, 9);
    expect(before.cost.promptTokensMax).toBe(1000);

    expect((await admin(env, owner.cookie, "POST", "model?kund=skolan", { model: "gpt-5" })).status).toBe(400);
    expect((await admin(env, owner.cookie, "POST", "model?kund=skolan", { model: "claude-haiku-5-5" })).status).toBe(200);
    expect(((await (await admin(env, owner.cookie, "GET", "status?kund=skolan")).json()) as { model: string }).model).toBe("claude-haiku-5-5");
    // När inställningarna sparas byggs kunskapen om av de sparade sidorna. Testmiljön har inga sidor,
    // så den inlästa kunskapen läggs tillbaka här.
    data.set("k:skolan:knowledge", knowledgeBefore);
    clearKnowledgeCache();
    await worker.fetch(chatRequest(question), env, waitCtx);
    await Promise.all(pending);
    expect(models).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
    const after = (await (await admin(env, owner.cookie, "GET", "status?kund=skolan")).json()) as { cost: { usd: number; answers: number } };
    expect(after.cost.answers).toBe(2);
    expect(after.cost.usd).toBeCloseTo(0.003 + 0.00015, 9);

    // Tomt val betyder serverns standard igen.
    expect((await admin(env, owner.cookie, "POST", "model?kund=skolan", { model: "" })).status).toBe(200);
    const { config } = (await (await admin(env, owner.cookie, "GET", "config?kund=skolan")).json()) as { config: Record<string, unknown> };
    expect(config).not.toHaveProperty("model");
  });

  it("bygger om kunskapen när Uppdatera nu är klar, och tar bort markeringen", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN });
    const { cookie } = await login(env, { kod: CODE });
    data.set("k:skolan:inaktuell", "2026-12-12T10:00:00.000Z");
    expect(await (await admin(env, cookie, "POST", "refresh/klar")).json()).toMatchObject({ ok: true, rebuilt: true });
    expect(data.has("k:skolan:inaktuell")).toBe(false);
    // Även utan markering, eftersom den automatiska uppdateringen kan ha tagit bort den mitt i.
    expect(await (await admin(env, cookie, "POST", "refresh/klar")).json()).toMatchObject({ ok: true, rebuilt: true });
  });
});

describe("övriga adresser", () => {
  it("lämnas till de statiska filerna", async () => {
    const response = await worker.fetch(new Request(`${BASE}/widget.js`), (await fakeEnv()).env, ctx);
    expect(await response.text()).toBe("fil");
  });
});

describe("frågetestet i adminpanelen", () => {
  /** Låtsas vara Anthropic: varje uppgift i testet får ett förutsägbart svar. */
  function anthropicForTest() {
    const tasks: string[] = [];
    let counter = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const task = body.messages[0]!.content;
      tasks.push(task);
      let text: string;
      if (task.includes("Dela in")) text = "Priser | 50\nKurser | 30\nBokning | 20";
      else if (task.includes("olika frågor")) {
        const wanted = Number(/Skriv (\d+) olika/.exec(task)![1]);
        text = Array.from({ length: wanted }, () => `Fråga ${++counter}?`).join("\n");
      } else if (task.includes("Avgör")) {
        const count = (task.split("<fragor>")[1]!.match(/^\d+\. /gm) ?? []).length;
        text = Array.from({ length: count }, (_, i) => (i === 0 ? `${i + 1} | nej | priset saknas` : `${i + 1} | ja`)).join("\n");
      } else text = "Priser | Vad kostar en extra lektion? | 1";
      return new Response(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-5",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    return tasks;
  }

  interface TestBody {
    test: { phase: string; form: { id: string; text: string; state: string }[]; questions: unknown[]; error?: string; errorDetail?: string };
    answers: { id: string; question: string; answer: string }[];
  }

  it("körs steg för steg, och kundens svar blir en del av chattens kunskap", async () => {
    const { env, data } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const tasks = anthropicForTest();

    expect(((await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody).test).toBeNull();
    expect((await admin(env, cookie, "POST", "fragetest/start")).status).toBe(200);
    let test: TestBody["test"] = { phase: "plan", form: [], questions: [] };
    for (let i = 0; i < 40 && test.phase !== "done"; i++) {
      const response = await admin(env, cookie, "POST", "fragetest/steg");
      expect(response.status).toBe(200);
      test = ((await response.json()) as TestBody).test;
      expect(test.error).toBeUndefined();
    }
    expect(test.phase).toBe("done");
    expect(test.questions).toHaveLength(500);
    expect(test.form).toEqual([expect.objectContaining({ id: "f1", text: "Vad kostar en extra lektion?", state: "open" })]);
    // Inga riktiga besökares frågor följer med, bara de påhittade.
    expect(tasks.every((t) => !t.includes("Vad kostar det?"))).toBe(true);

    const saved = await admin(env, cookie, "POST", "fragetest/svar", { svar: [{ id: "f1", text: "  En extra lektion kostar 955 kr.  " }] });
    expect(saved.status).toBe(200);
    const after = (await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody;
    expect(after.test.form[0]!.state).toBe("answered");
    expect(after.answers).toEqual([expect.objectContaining({ question: "Vad kostar en extra lektion?", answer: "En extra lektion kostar 955 kr." })]);
    expect(data.get("k:skolan:knowledge")).toContain("Svar: En extra lektion kostar 955 kr.");

    // Ett nytt svar på samma fråga ersätter det gamla.
    await admin(env, cookie, "POST", "fragetest/svar", { svar: [{ id: "f1", text: "Den kostar 1 000 kr." }] });
    const replaced = (await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody;
    expect(replaced.answers).toHaveLength(1);
    expect(replaced.answers[0]!.answer).toBe("Den kostar 1 000 kr.");

    // Tas svaret bort försvinner det ur kunskapen, och frågan blir öppen igen.
    expect((await admin(env, cookie, "DELETE", "svar?id=" + replaced.answers[0]!.id)).status).toBe(200);
    const removed = (await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody;
    expect(removed.answers).toEqual([]);
    expect(removed.test.form[0]!.state).toBe("open");
    expect(data.get("k:skolan:knowledge")).not.toContain("1 000 kr");
  });

  it("kan hoppa över frågor och säger ifrån om frågor som inte finns", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    anthropicForTest();
    await admin(env, cookie, "POST", "fragetest/start");
    expect((await admin(env, cookie, "POST", "fragetest/svar", { svar: [{ id: "f1", text: "x" }] })).status).toBe(404);
    for (let i = 0; i < 40; i++) {
      const test = ((await (await admin(env, cookie, "POST", "fragetest/steg")).json()) as TestBody).test;
      if (test.phase === "done") break;
    }
    expect((await admin(env, cookie, "POST", "fragetest/svar", { svar: [{ id: "f99", text: "x" }] })).status).toBe(400);
    expect((await admin(env, cookie, "POST", "fragetest/svar", { svar: [{ id: "f1", text: "x".repeat(1501) }] })).status).toBe(400);
    expect((await admin(env, cookie, "POST", "fragetest/svar", { hoppa: ["f1"] })).status).toBe(200);
    const body = (await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody;
    expect(body.test.form[0]!.state).toBe("skipped");
    expect(body.answers).toEqual([]);
  });

  it("kräver API-nyckel och inläst hemsida, och får startas högst tre gånger per dag", async () => {
    const noKey = await fakeEnv({ adminToken: TOKEN });
    const first = await login(noKey.env, { kund: "skolan", kod: CODE });
    expect((await admin(noKey.env, first.cookie, "POST", "fragetest/start")).status).toBe(409);

    clearKnowledgeCache();
    const notRead = await fakeEnv({ adminToken: TOKEN, sharedKey: "x", sources: 1 });
    const second = await login(notRead.env, { kund: "skolan", kod: CODE });
    expect((await admin(notRead.env, second.cookie, "POST", "fragetest/start")).status).toBe(409);

    clearKnowledgeCache();
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    for (let i = 0; i < 3; i++) expect((await admin(env, cookie, "POST", "fragetest/start")).status).toBe(200);
    const limited = await admin(env, cookie, "POST", "fragetest/start");
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: string }).error).toMatch(/högst 3/);
  });

  it("startar ett test med frågor från ett frågeformulär", async () => {
    clearKnowledgeCache();
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const bad = await admin(env, cookie, "POST", "fragetest/start", { fragor: [] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/inga frågor/);

    const fragor = [
      { text: "Vad kostar en extra lektion?", topic: "Pris", expect: "Ger priset från hemsidan." },
      { text: "Har ni kvällskurser?", topic: "Kurser" },
    ];
    const started = await admin(env, cookie, "POST", "fragetest/start", { fragor, kalla: "research/formular.md" });
    expect(started.status).toBe(200);
    const { test } = (await started.json()) as { test: { phase: string; source: string; target: number; questions: unknown[] } };
    expect(test).toMatchObject({ phase: "check", source: "research/formular.md", target: 2, questions: fragor });
    // Ett felaktigt formulär räknas inte mot gränsen per dag.
    for (let i = 0; i < 2; i++) expect((await admin(env, cookie, "POST", "fragetest/start")).status).toBe(200);
  });

  it("låter en annan modell än chattens bedöma svaren", async () => {
    clearKnowledgeCache();
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    const fragor = [{ text: "Vad kostar en extra lektion?", topic: "Pris" }];
    expect((await admin(env, cookie, "POST", "fragetest/start", { fragor, domare: "gpt-5" })).status).toBe(400);

    const started = await admin(env, cookie, "POST", "fragetest/start", { fragor, domare: "claude-haiku-5-5" });
    expect(((await started.json()) as { test: { judge: string } }).test.judge).toBe("claude-haiku-5-5");
    const models: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      models.push((JSON.parse(String(init?.body)) as { model: string }).model);
      const message = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "1 | ja" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
      return new Response(JSON.stringify(message), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const step = (await (await admin(env, cookie, "POST", "fragetest/steg")).json()) as { test: { questions: { verdict?: string }[] } };
    expect(step.test.questions[0]!.verdict).toBe("ja");
    expect(models).toEqual(["claude-haiku-5-5"]);
  });

  it("visar ett begripligt fel när AI:n inte svarar, men aldrig det tekniska felet", async () => {
    const { env } = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const { cookie } = await login(env, { kund: "skolan", kod: CODE });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "hemlig detalj" } }), { status: 401, headers: { "Content-Type": "application/json" } }));
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
    try {
      await admin(env, cookie, "POST", "fragetest/start");
      const step = (await (await admin(env, cookie, "POST", "fragetest/steg")).json()) as TestBody;
      expect(step.test.error).toBe("AI:n svarade inte just nu. Försök igen om en stund.");
      expect(step.test.errorDetail).toBeUndefined();
      const status = (await (await admin(env, cookie, "GET", "fragetest")).json()) as TestBody;
      expect(JSON.stringify(status)).not.toContain("hemlig detalj");
      expect(logs.join("\n")).toContain('"event":"fragetest"');
    } finally {
      spy.mockRestore();
    }
  });
});

describe("POST /api/k/<kund>/event", () => {
  const event = (body: unknown, origin: string | null = SITE) =>
    new Request(`${BASE}/api/k/skolan/event`, { method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });

  async function withActions() {
    const setup = await fakeEnv({ adminToken: TOKEN });
    const tenant = JSON.parse(setup.data.get("kund:skolan")!) as Tenant;
    tenant.config.widget.actions = [{ label: "Boka kurs", url: "https://boka.example/kurser" }];
    setup.data.set("kund:skolan", JSON.stringify(tenant));
    return setup;
  }

  it("räknar tumme upp och ner, knapptryck och länkklick, utan något innehåll", async () => {
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const { env } = await withActions();
    const send = async (body: unknown) => {
      const response = await worker.fetch(event(body), env, waitCtx);
      await Promise.all(pending);
      return response;
    };
    expect((await send({ type: "feedback", value: "up" })).status).toBe(204);
    await send({ type: "feedback", value: "up" });
    await send({ type: "feedback", value: "down" });
    await send({ type: "action", label: "Boka kurs" });
    await send({ type: "link" });

    const { cookie } = await login(env, { kod: CODE });
    const status = (await (await admin(env, cookie, "GET", "status")).json()) as Record<string, unknown>;
    expect(status.feedback).toEqual({ up: 2, down: 1 });
    expect(status.actionClicks).toEqual([{ label: "Boka kurs", count: 1 }]);
    expect(status.linkClicks).toBe(1);
  });

  it("sparar räkningen även när lagringen först säger att den är upptagen", async () => {
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const { env, data } = await withActions();
    // Cloudflare svarar 429 när samma nyckel skrivs mer än en gång per sekund.
    const put = env.KV.put.bind(env.KV);
    let refused = false;
    (env.KV as unknown as { put: (key: string, value: string) => Promise<void> }).put = async (key, value) => {
      if (key.startsWith("k:skolan:handelser:") && !refused) {
        refused = true;
        throw new Error("KV PUT failed: 429 Too Many Requests");
      }
      return put(key, value);
    };
    await worker.fetch(event({ type: "feedback", value: "down" }), env, waitCtx);
    await Promise.all(pending);
    expect(refused).toBe(true);
    const saved = [...data.entries()].find(([key]) => key.startsWith("k:skolan:handelser:"));
    expect(JSON.parse(saved![1])).toMatchObject({ feedbackDown: 1 });
  });

  it("tar bara emot kända händelser från kundens egna sidor", async () => {
    const { env } = await withActions();
    expect((await worker.fetch(event({ type: "feedback", value: "up" }, "https://annan.example"), env, ctx)).status).toBe(403);
    expect((await worker.fetch(event({ type: "feedback", value: "up" }, null), env, ctx)).status).toBe(403);
    expect((await worker.fetch(event({ type: "action", label: "Påhittad knapp" }), env, ctx)).status).toBe(400);
    expect((await worker.fetch(event({ type: "feedback", value: "kanske" }), env, ctx)).status).toBe(400);
    const limited = await fakeEnv({ limiterOk: false });
    expect((await worker.fetch(event({ type: "link" }), limited.env, ctx)).status).toBe(429);
  });

  it("visar vilka timmar och veckodagar besökarna frågar", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Fredag 13 november 2026 kl. 14:30 svensk tid (13:30 UTC).
    vi.setSystemTime(new Date("2026-11-13T13:30:00Z"));
    try {
      vi.stubGlobal("fetch", async () =>
        new Response(
          JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "Hej!" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const pending: Promise<unknown>[] = [];
      const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
      const { env } = await fakeEnv({ sharedKey: "x", adminToken: TOKEN });
      await worker.fetch(chatRequest(question), env, waitCtx);
      await Promise.all(pending);

      const { cookie } = await login(env, { kod: CODE });
      const status = (await (await admin(env, cookie, "GET", "status")).json()) as { timeOfUse: { hours: number[]; weekdays: number[] } };
      expect(status.timeOfUse.hours[14]).toBe(1);
      expect(status.timeOfUse.hours.reduce((a, b) => a + b, 0)).toBe(1);
      expect(status.timeOfUse.weekdays).toEqual([0, 0, 0, 0, 1, 0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("datum i statistiken", () => {
  it("hoppar aldrig över eller upprepar en dag när sommar- och vintertid ställs om", () => {
    const autumn = Array.from({ length: 5 }, (_, i) => daysBefore("2026-10-27", i));
    expect(autumn).toEqual(["2026-10-27", "2026-10-26", "2026-10-25", "2026-10-24", "2026-10-23"]);
    const spring = Array.from({ length: 3 }, (_, i) => daysBefore("2026-03-30", i));
    expect(spring).toEqual(["2026-03-30", "2026-03-29", "2026-03-28"]);
    expect(daysBefore("2027-01-01", 1)).toBe("2026-12-31");
  });
});

describe("kontaktformuläret: Ring upp mig och Skicka meddelande", () => {
  const LEADS = { on: true, to: "info@skolan.example", topics: [{ label: "Körkort", to: "korkort@skolan.example" }, { label: "Annat", to: "" }] };
  const CALL = { type: "call", name: "Anna Svensson", phone: "070-123 45 67", topic: "Körkort", message: "Om B-körkort", page: `${SITE}/priser/`, transcript: [{ role: "user", content: "Vad kostar det?" }] };

  async function leadEnv(options: { mail?: boolean; leads?: unknown; search?: boolean } = {}) {
    const result = await fakeEnv({ adminToken: TOKEN, sharedKey: "x" });
    const tenant = JSON.parse(result.data.get("kund:skolan")!) as Tenant;
    tenant.config = { ...tenant.config, leads: (options.leads ?? LEADS) as Tenant["config"]["leads"], ...(options.search ? { search: { on: true } } : {}) };
    result.data.set("kund:skolan", JSON.stringify(tenant));
    if (options.mail) Object.assign(result.env, { RESEND_API_KEY: "re_test", MAIL_FROM: "Chatten <chatt@sandside.example>" });
    return result;
  }

  function leadRequest(body: unknown, origin: string | null = SITE, ip = "1.2.3.4"): Request {
    const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": ip };
    if (origin) headers.Origin = origin;
    return new Request(`${BASE}/api/k/skolan/lead`, { method: "POST", headers, body: JSON.stringify(body) });
  }

  /** Fångar mejlen som skickas till mejltjänsten. */
  function catchMail(status = 200) {
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("https://api.resend.com/emails");
      sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response("{}", { status });
    });
    return sent;
  }

  const savedLeads = (data: Map<string, string>) => [...data.keys()].filter((k) => k.startsWith("k:skolan:arende:")).map((k) => JSON.parse(data.get(k)!) as Record<string, unknown>);

  it("visar ämnena i chattfönstret men aldrig adresserna", async () => {
    const { env } = await leadEnv();
    const status = (await (await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), env, ctx)).json()) as Record<string, unknown>;
    expect(status.leads).toEqual({ topics: ["Körkort", "Annat"] });
    expect(JSON.stringify(status)).not.toContain("korkort@");

    // Kunden hålls i minnet en minut, så minnet töms innan nästa server provas.
    clearKnowledgeCache();
    const off = await fakeEnv();
    expect(((await (await worker.fetch(new Request(`${BASE}/api/k/skolan/status`), off.env, ctx)).json()) as Record<string, unknown>).leads).toBeNull();
  });

  it("mejlar ärendet till ämnets person med besökarens samtal, och sparar det", async () => {
    const sent = catchMail();
    const { env, data } = await leadEnv({ mail: true });
    const response = await worker.fetch(leadRequest(CALL), env, ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(SITE);
    expect(((await response.json()) as { reply: string }).reply).toContain("Tack Anna!");

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: "Chatten <chatt@sandside.example>", to: ["korkort@skolan.example"], subject: expect.stringContaining("Ring upp Anna Svensson") });
    expect(sent[0]!.text).toContain("Besökaren: Vad kostar det?");
    expect(savedLeads(data)).toMatchObject([{ name: "Anna Svensson", to: "korkort@skolan.example", mail: "skickat", confirmation: "ingen" }]);
  });

  it("skickar en bekräftelse till den som vill ha svar via e-post, med svarsadress till besökaren", async () => {
    const sent = catchMail();
    const { env } = await leadEnv({ mail: true });
    const response = await worker.fetch(leadRequest({ type: "mail", name: "Bo Ek", email: "bo@ek.example", message: "Har ni lediga tider?" }), env, ctx);
    expect(((await response.json()) as { reply: string }).reply).toContain("bekräftelse");
    expect(sent.map((m) => m.to)).toEqual([["info@skolan.example"], ["bo@ek.example"]]);
    expect(sent[0]!.reply_to).toBe("bo@ek.example");
    expect(sent[1]!.text).not.toContain("lediga tider");
  });

  it("sparar ärendet även när mejl inte är inställt eller misslyckas", async () => {
    const { env, data } = await leadEnv();
    expect((await worker.fetch(leadRequest(CALL), env, ctx)).status).toBe(200);
    expect(savedLeads(data)).toMatchObject([{ mail: "ej-installt" }]);

    catchMail(500);
    const failing = await leadEnv({ mail: true });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await worker.fetch(leadRequest(CALL), failing.env, ctx)).status).toBe(200);
    } finally {
      errors.mockRestore();
    }
    expect(savedLeads(failing.data)).toMatchObject([{ mail: "fel" }]);
  });

  it("låtsas ta emot robotar, men sparar och skickar ingenting", async () => {
    const sent = catchMail();
    const { env, data } = await leadEnv({ mail: true });
    const response = await worker.fetch(leadRequest({ ...CALL, website: "spam" }), env, ctx);
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(0);
    expect(savedLeads(data)).toHaveLength(0);
  });

  it("tar bara emot från kundens webbplats, och bara när formuläret är på", async () => {
    const { env } = await leadEnv();
    expect((await worker.fetch(leadRequest(CALL, "https://annan.example"), env, ctx)).status).toBe(403);
    expect((await worker.fetch(leadRequest(CALL, null), env, ctx)).status).toBe(403);
    clearKnowledgeCache();
    const off = await fakeEnv();
    expect((await worker.fetch(leadRequest(CALL), off.env, ctx)).status).toBe(404);
  });

  it("säger vad som är fel i formuläret", async () => {
    const { env } = await leadEnv();
    const response = await worker.fetch(leadRequest({ ...CALL, phone: "" }), env, ctx);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("telefonnummer");
  });

  it("tar emot högst fem ärenden per besökare och dag", async () => {
    const { env, data } = await leadEnv();
    for (let i = 0; i < 5; i++) expect((await worker.fetch(leadRequest(CALL), env, ctx)).status).toBe(200);
    const blocked = await worker.fetch(leadRequest(CALL), env, ctx);
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { error: string }).error).toContain(CONFIG.phone);
    // En annan besökare går fortfarande bra.
    expect((await worker.fetch(leadRequest(CALL, SITE, "5.6.7.8"), env, ctx)).status).toBe(200);
    expect(savedLeads(data)).toHaveLength(6);
    // Besökarens IP-adress sparas aldrig i klartext.
    expect([...data.keys()].join("\n")).not.toContain("1.2.3.4");
  });

  it("räknar när formuläret öppnas, men bara servern kan räkna skickade ärenden", async () => {
    const { env } = await leadEnv();
    const event = (body: unknown) => new Request(`${BASE}/api/k/skolan/event`, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE }, body: JSON.stringify(body) });
    expect((await worker.fetch(event({ type: "leadopen", kind: "call" }), env, ctx)).status).toBe(204);
    expect((await worker.fetch(event({ type: "leadsent", kind: "call" }), env, ctx)).status).toBe(400);
  });

  it("visar knapparna under svaret när AI:n föreslår kontakt", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "Priset får du av oss.\n[[KONTAKT]]" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const { env } = await leadEnv();
    const body = (await (await worker.fetch(chatRequest(question), env, ctx)).json()) as Record<string, unknown>;
    expect(body).toEqual({ reply: "Priset får du av oss.", kind: "answer", contact: true });
  });

  it("kunden ser och tar bort ärenden i adminpanelen och kan prova sökningen", async () => {
    const { env, data } = await leadEnv({ search: true });
    await worker.fetch(leadRequest(CALL), env, ctx);
    const { cookie } = await login(env, { kod: CODE });

    const { leads } = (await (await admin(env, cookie, "GET", "arenden")).json()) as { leads: { id: string; name: string }[] };
    expect(leads).toMatchObject([{ name: "Anna Svensson" }]);
    expect((await admin(env, cookie, "DELETE", `arenden?id=${leads[0]!.id}`)).status).toBe(200);
    expect((await admin(env, cookie, "DELETE", `arenden?id=${leads[0]!.id}`)).status).toBe(404);
    expect(savedLeads(data)).toHaveLength(0);

    // Utan inläst sökindex säger sökprovet det, och ingen AI anropas.
    expect(await (await admin(env, cookie, "GET", "sok?q=pris")).json()).toMatchObject({ on: true, ready: false });
    const status = (await (await admin(env, cookie, "GET", "status")).json()) as Record<string, unknown>;
    expect(status.search).toMatchObject({ on: true, ready: false });
    expect(status.leads).toMatchObject({ mailReady: false });
    // Kunden kan inte slå av och på sökningen. Det gör serverägaren.
    expect((await admin(env, cookie, "POST", "search", { on: false })).status).toBe(404);
  });

  it("kunden ändrar formulärets adresser, och fel adresser stoppas", async () => {
    const { env, data } = await leadEnv();
    const { cookie } = await login(env, { kod: CODE });
    const ok = await admin(env, cookie, "POST", "settings", { settings: { leads: { on: true, to: "ny@skolan.example", topics: [{ label: "Bil", to: "" }] } } });
    expect(ok.status).toBe(200);
    expect((JSON.parse(data.get("kund:skolan")!) as Tenant).config.leads).toEqual({ on: true, to: "ny@skolan.example", topics: [{ label: "Bil", to: "" }] });
    const bad = await admin(env, cookie, "POST", "settings", { settings: { leads: { on: true, to: "fel", topics: [] } } });
    expect(bad.status).toBe(400);
  });
});
