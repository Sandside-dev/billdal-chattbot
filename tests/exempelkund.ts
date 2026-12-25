import type { CustomerConfig } from "../src/core/types";
import { TEST_CONFIG } from "./helpers";

/** En påhittad trafikskola som servertesterna använder. */
export const CONFIG: CustomerConfig = {
  ...TEST_CONFIG,
  id: "skolan",
  bookingUrl: "https://boka.example/skolan/ehandel",
  allowedOrigins: ["https://skolan.example", "https://www.skolan.example"],
  widget: {
    ...TEST_CONFIG.widget,
    greeting: "Hej! Jag är Testskolans AI-assistent. Fråga mig om körkort, paket, priser och kursdatum.",
    suggestions: ["Vad kostar det att ta körkort?", "När är nästa riskutbildning?", "Hur bokar jag en testlektion?"],
  },
  limits: { dailyMessages: 300, maxMessageChars: 600, maxHistory: 16, minSources: 5, maxPages: 40, maxKnowledgeChars: 90_000 },
};
