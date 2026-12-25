import { beforeEach, describe, expect, it } from "vitest";
import { BROWSER_AGENT, createPageFetcher, forgetPreferredAgents, PLAIN_AGENT } from "../src/fetchpage";

/** Ett låtsasnät som minns vilken presentation (User-Agent) varje anrop hade. */
function fakeNet(answer: (agent: string) => Response | "stängd") {
  const agents: string[] = [];
  const raw = async (_url: string, init: RequestInit) => {
    const agent = (init.headers as Record<string, string>)["User-Agent"]!;
    agents.push(agent);
    const result = answer(agent);
    if (result === "stängd") throw new Error("Network connection lost");
    return result;
  };
  return { raw, agents };
}

beforeEach(() => forgetPreferredAgents());

describe("hämtning av kundens sidor", () => {
  it("hämtar som vanligt när webbplatsen svarar", async () => {
    const net = fakeNet(() => new Response("<p>Hej</p>"));
    const response = await createPageFetcher(net.raw)("https://skolan.example/");
    expect(await response.text()).toBe("<p>Hej</p>");
    expect(net.agents).toEqual([BROWSER_AGENT]);
  });

  it("försöker igen med en ärlig presentation när webbplatsen stänger anslutningen, och minns det", async () => {
    // Som SiteGround: anrop som säger Mozilla men inte är en webbläsare får inget svar alls.
    const net = fakeNet((agent) => (agent.startsWith("Mozilla") ? "stängd" : new Response("ok")));
    const fetchPage = createPageFetcher(net.raw);
    expect(await (await fetchPage("https://billdal.example/")).text()).toBe("ok");
    expect(await (await fetchPage("https://billdal.example/priser/")).text()).toBe("ok");
    expect(net.agents).toEqual([BROWSER_AGENT, PLAIN_AGENT, PLAIN_AGENT]);
  });

  it("försöker igen när Cloudflare gör om en stängd anslutning till felsvaret 520", async () => {
    // Så ser SiteGrounds spärr ut när servern körs hos Cloudflare.
    const net = fakeNet((agent) => (agent.startsWith("Mozilla") ? new Response("", { status: 520 }) : new Response("ok")));
    const response = await createPageFetcher(net.raw)("https://billdal.example/");
    expect(await response.text()).toBe("ok");
    expect(net.agents).toEqual([BROWSER_AGENT, PLAIN_AGENT]);
  });

  it("försöker igen när webbplatsen säger nej (403), men ger upp med webbplatsens svar om båda nekas", async () => {
    const net = fakeNet(() => new Response("nej", { status: 403 }));
    const response = await createPageFetcher(net.raw)("https://skolan.example/");
    expect(response.status).toBe(403);
    expect(net.agents).toEqual([BROWSER_AGENT, PLAIN_AGENT]);
  });

  it("ger ett fel om webbplatsen inte går att nå alls", async () => {
    const net = fakeNet(() => "stängd");
    await expect(createPageFetcher(net.raw)("https://borta.example/")).rejects.toThrow("Network connection lost");
  });
});
