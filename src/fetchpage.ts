/**
 * Hämtar kundens sidor. Används av servern och av skriptet kolla-sajt.
 *
 * Först hämtas sidan som en vanlig webbläsare skulle se den. Vissa webbhotell (till exempel SiteGround)
 * stänger då anslutningen, eftersom anropet säger att det är en webbläsare men inte beter sig som en.
 * Då försöker servern igen och presenterar sig ärligt som chattassistent. Det som fungerade
 * kommer servern ihåg för den webbplatsen.
 */
import type { FetchFn, FetchResult } from "./refresh";

export const BROWSER_AGENT = "Mozilla/5.0 (compatible; chattassistent/1.0)";
export const PLAIN_AGENT = "chattassistent/1.0 (+https://chatt.sandside.workers.dev)";

/**
 * Svar som betyder att webbplatsen inte ville svara den som frågade.
 * När webbhotellet stänger anslutningen gör Cloudflare om det till ett felsvar, oftast 520.
 * Därför försöker servern igen vid alla fel från webbservern (500 och uppåt).
 */
const isRefused = (status: number) => status === 403 || status === 406 || status === 429 || status >= 500;

/** Vilken presentation som fungerade för varje webbplats, så länge servern är igång. */
const preferred = new Map<string, string>();

type RawFetch = (url: string, init: RequestInit) => Promise<Response>;

export function createPageFetcher(rawFetch: RawFetch = (url, init) => fetch(url, init)): FetchFn {
  return async (url: string): Promise<FetchResult> => {
    let host = "";
    try {
      host = new URL(url).host;
    } catch {
      /* en trasig adress får fetch säga ifrån om */
    }
    const first = preferred.get(host) ?? BROWSER_AGENT;
    const agents = first === BROWSER_AGENT ? [BROWSER_AGENT, PLAIN_AGENT] : [first, BROWSER_AGENT];
    let lastError: unknown;
    for (const [i, agent] of agents.entries()) {
      try {
        const response = await rawFetch(url, {
          headers: {
            "User-Agent": agent,
            Accept: "text/html,application/xhtml+xml,application/xml,application/json,application/pdf",
            "Cache-Control": "no-cache",
          },
          // Tiden gäller också nedladdningen, så den räcker för en PDF-meny på ett långsamt webbhotell.
          signal: AbortSignal.timeout(25_000),
        });
        if (isRefused(response.status) && i < agents.length - 1) {
          // Ett svar som inte läses håller annars anslutningen öppen.
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (host) preferred.set(host, agent);
        return response;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Sidan gick inte att hämta");
  };
}

/** Glömmer vad som fungerade. Används i tester. */
export function forgetPreferredAgents(): void {
  preferred.clear();
}
