import { describe, expect, it } from "vitest";
import {
  confirmationEmail,
  deleteLead,
  leadEmail,
  listLeads,
  recipientFor,
  saveLead,
  thanksText,
  validateLead,
  validateLeadConfig,
  type Lead,
} from "../src/leads";
import { createResendSender, validSender } from "../src/mail";
import type { CustomerConfig } from "../src/core/types";
import { memoryKv, TEST_CONFIG } from "./helpers";

const CONFIG: CustomerConfig = {
  ...TEST_CONFIG,
  widget: { ...TEST_CONFIG.widget, assistantName: "Bosse" },
  leads: { on: true, to: "info@skolan.example", topics: [{ label: "Bygg", to: "bygg@skolan.example" }, { label: "Annat", to: "" }] },
};

const CALL = { type: "call", name: "Anna Svensson", phone: "070-123 45 67", company: "Bygg AB", topic: "Bygg", message: "Om lyftsaxen", page: "https://skolan.example/lyftsax/" };
const MAIL = { type: "mail", name: "Anna Svensson", email: "Anna@Bygg.example", message: "Vad kostar en lyftsax?" };

function lead(overrides: Partial<Lead> = {}): Lead {
  return {
    id: "abc123def456",
    type: "call",
    name: "Anna Svensson",
    phone: "070-123 45 67",
    email: "",
    company: "Bygg AB",
    topic: "Bygg",
    message: "Om lyftsaxen",
    page: "https://skolan.example/lyftsax/",
    transcript: [
      { role: "user", content: "Vad är maxlasten?" },
      { role: "assistant", content: "600 kg." },
    ],
    createdAt: "2026-12-13T11:40:00.000Z",
    to: "bygg@skolan.example",
    mail: "ej-installt",
    confirmation: "ingen",
    ...overrides,
  };
}

describe("kontroll av formuläret", () => {
  it("godkänner Ring upp mig och Skicka meddelande", () => {
    expect(validateLead(CALL, CONFIG)).toMatchObject({ type: "call", name: "Anna Svensson", phone: "070-123 45 67", email: "", topic: "Bygg", bot: false });
    expect(validateLead(MAIL, CONFIG)).toMatchObject({ type: "mail", email: "anna@bygg.example", phone: "" });
  });

  it("kräver nummer för uppringning och adress och meddelande för e-post", () => {
    expect(validateLead({ ...CALL, phone: "" }, CONFIG)).toContain("telefonnummer");
    expect(validateLead({ ...CALL, phone: "ring mig" }, CONFIG)).toContain("telefonnummer");
    expect(validateLead({ ...MAIL, email: "inte-en-adress" }, CONFIG)).toContain("e-postadress");
    expect(validateLead({ ...MAIL, message: "  " }, CONFIG)).toContain("fråga");
    expect(validateLead({ ...CALL, name: "" }, CONFIG)).toContain("namn");
    expect(validateLead({ ...CALL, type: "sms" }, CONFIG)).toBe("Ogiltig förfrågan.");
  });

  it("tar bara emot ämnen som finns i listan", () => {
    expect(validateLead({ ...CALL, topic: "Påhittat" }, CONFIG)).toContain("ämnena");
  });

  it("stoppar personnummer och kortnummer, även i samtalet som skickas med", () => {
    expect(typeof validateLead({ ...CALL, message: "Mitt personnummer är 19811228-9874" }, CONFIG)).toBe("string");
    expect(typeof validateLead({ ...CALL, transcript: [{ role: "user", content: "kort 4111 1111 1111 1111" }] }, CONFIG)).toBe("string");
  });

  it("märker robotar som fyller i det dolda fältet", () => {
    expect(validateLead({ ...CALL, website: "http://spam.example" }, CONFIG)).toMatchObject({ bot: true });
  });

  it("sparar bara sidadresser från kundens egen webbplats", () => {
    expect(validateLead({ ...CALL, page: "https://annan.example/" }, CONFIG)).toMatchObject({ page: "" });
  });

  it("rensar samtalet: bara besökare och chatt, högst 20 meddelanden", () => {
    const transcript = [{ role: "system", content: "x" }, ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }))];
    const result = validateLead({ ...CALL, transcript }, CONFIG);
    if (typeof result === "string") throw new Error(result);
    expect(result.transcript).toHaveLength(20);
    expect(result.transcript.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });
});

describe("vem ärendet går till", () => {
  it("går till ämnets egen adress, annars till formulärets", () => {
    expect(recipientFor(CONFIG.leads, "Bygg")).toBe("bygg@skolan.example");
    expect(recipientFor(CONFIG.leads, "Annat")).toBe("info@skolan.example");
    expect(recipientFor(CONFIG.leads, "")).toBe("info@skolan.example");
  });
});

describe("mejlen", () => {
  it("mejlet till kunden har allt som behövs för att ringa upp, och samtalet med chatten", () => {
    const { subject, text } = leadEmail(lead(), CONFIG, "https://chatt.example/admin");
    expect(subject).toBe("[Bygg] Ring upp Anna Svensson, Bygg AB – från chatten");
    expect(text).toContain("Telefon: 070-123 45 67");
    expect(text).toContain("Ämne: Bygg");
    expect(text).toContain("Samtalet med Bosse (AI), som besökarens webbläsare skickade med.");
    expect(text).toContain("Besökaren: Vad är maxlasten?");
    expect(text).toContain("https://chatt.example/admin");
  });

  it("bekräftelsen till besökaren innehåller inget som besökaren har skrivit", () => {
    const { text } = confirmationEmail(lead({ type: "mail", name: "Köp billigt klockor.example", message: "Reklam här" }), CONFIG);
    expect(text).not.toContain("klockor");
    expect(text).not.toContain("Reklam");
    expect(text).toContain("Testskolan");
  });

  it("tackar med förnamnet och berättar hur kunden hör av sig", () => {
    expect(thanksText(lead(), CONFIG)).toContain("Tack Anna!");
    expect(thanksText(lead(), CONFIG)).toContain("070-123 45 67");
    expect(thanksText(lead({ type: "mail", email: "anna@bygg.example", confirmation: "skickat" }), CONFIG)).toContain("bekräftelse");
  });

  it("skickar via Resend med svarsadress, och säger ifrån om det misslyckas", async () => {
    const calls: { url: string; body: Record<string, unknown>; auth: string }[] = [];
    const send = createResendSender("re_test", "Chatten <chatt@sandside.example>", async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).Authorization! });
      return { ok: true, status: 200 };
    });
    await send({ to: "info@skolan.example", subject: "Hej", text: "Text", replyTo: "anna@bygg.example" });
    expect(calls[0]).toMatchObject({ url: "https://api.resend.com/emails", auth: "Bearer re_test", body: { to: ["info@skolan.example"], reply_to: "anna@bygg.example" } });

    const failing = createResendSender("re_test", "chatt@sandside.example", async () => ({ ok: false, status: 422 }));
    await expect(failing({ to: "x@y.example", subject: "s", text: "t" })).rejects.toThrow("422");
  });

  it("godkänner bara en avsändare med e-postadress", () => {
    expect(validSender("Chatten <chatt@sandside.se>")).toBe("Chatten <chatt@sandside.se>");
    expect(validSender("Chatten")).toBeNull();
    expect(validSender(undefined)).toBeNull();
  });
});

describe("lagring av ärenden", () => {
  it("sparar i 90 dagar, listar nyast först och tar bort", async () => {
    const kv = memoryKv();
    await saveLead(kv, lead({ id: "forsta000001", createdAt: "2026-12-12T10:00:00.000Z" }));
    await saveLead(kv, lead({ id: "andra0000002", createdAt: "2026-12-13T10:00:00.000Z" }));
    expect((await listLeads(kv)).map((l) => l.id)).toEqual(["andra0000002", "forsta000001"]);
    expect(await deleteLead(kv, "forsta000001")).toBe(true);
    expect(await deleteLead(kv, "forsta000001")).toBe(false);
    expect(await deleteLead(kv, "../annat")).toBe(false);
    expect((await listLeads(kv)).map((l) => l.id)).toEqual(["andra0000002"]);
  });
});

describe("inställningar för formuläret", () => {
  it("godkänner en adress och ämnen med egna adresser", () => {
    expect(validateLeadConfig({ on: true, to: " Info@Skolan.example ", topics: [{ label: "Bygg", to: "bygg@skolan.example" }] })).toEqual({
      on: true,
      to: "info@skolan.example",
      topics: [{ label: "Bygg", to: "bygg@skolan.example" }],
    });
  });

  it("kräver att varje ärende har någonstans att ta vägen", () => {
    expect(validateLeadConfig({ on: true, to: "", topics: [] })).toContain("e-postadress");
    expect(validateLeadConfig({ on: true, to: "", topics: [{ label: "Bygg", to: "" }] })).toContain("e-postadress");
    expect(validateLeadConfig({ on: false, to: "", topics: [] })).toEqual({ on: false, to: "", topics: [] });
  });

  it("stoppar fel adresser, dubbla ämnen och för många ämnen", () => {
    expect(validateLeadConfig({ on: true, to: "fel" })).toContain("ser inte rätt ut");
    expect(validateLeadConfig({ on: true, to: "a@b.example", topics: [{ label: "A" }, { label: "A" }] })).toContain("två gånger");
    expect(validateLeadConfig({ on: true, to: "a@b.example", topics: Array.from({ length: 7 }, (_, i) => ({ label: `Ämne ${i}` })) })).toContain("Högst 6");
  });
});
