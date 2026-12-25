/**
 * Allmän information om att ta körkort, från Trafikverket och Transportstyrelsen.
 * Trafikskolor kan lägga till de här källorna, så att chatten kan svara på allmänna frågor
 * (körkortstillstånd, åldersgränser, riskutbildning, prov och avgifter) med myndighetens egna ord och länkar.
 *
 * Sidorna valdes och kontrollerades 2026-12-06. Båda webbplatserna tillåter att de läses (robots.txt).
 * Sidorna läses om automatiskt, så när myndigheten ändrar något följer chatten med.
 */
import type { SourceDef } from "../core/types";

const TV = "https://www.trafikverket.se/korkort";
const TS = "https://www.transportstyrelsen.se/sv/vagtrafik/korkort/ta-korkort";

/** Läses som en vanlig sida. Menyer och formulär tas bort. */
const official = (id: string, title: string, url: string): SourceDef => ({
  id,
  title,
  url,
  kind: "html",
  // Enkäter till besökare, utskrift och delning är inte fakta om körkort.
  extract: {
    region: "page",
    skipTags: ["form", "nav"],
    dropLines: ["^Senast uppdaterad", "^Dela sidan", "^Skriv ut", "^Svara på (vår )?enkät", "^Vi vill veta vilken information", "^Är du handledare för någon som övningskör"],
  },
});

/** Det som gäller för personbil (B) och moped klass I (AM). */
export const KORKORT_SOURCES: SourceDef[] = [
  official("tv-personbil", "Trafikverket: ta körkort för personbil (B) – teoriprov och körprov", `${TV}/ta-korkort/personbil-och-latt-lastbil/`),
  official("tv-korprov", "Trafikverket: så går körprovet till", `${TV}/ta-korkort/personbil-och-latt-lastbil/sa-gar-korprovet-till/`),
  official("tv-moped", "Trafikverket: ta körkort för moped (AM)", `${TV}/ta-korkort/moped/`),
  official("tv-avgifter", "Trafikverket: priser för prov och fotografering", `${TV}/boka-betala-och-avboka-prov/priser/`),
  official("tv-boka", "Trafikverket: boka, betala och avboka prov", `${TV}/boka-betala-och-avboka-prov/`),
  official("tv-fore", "Trafikverket: före provet (id-handling och foto)", `${TV}/ta-korkort/fore-provet/`),
  official("ts-fragor", "Transportstyrelsen: frågor och svar om att ta körkort (körkortstillstånd, övningskörning med mera)", `${TS}/ta-korkort/`),
  official("ts-personbil", "Transportstyrelsen: behörighet B, personbil och lätt lastbil", `${TS}/valj-behorighet/personbil-och-latt-lastbil/b-personbil-och-latt-lastbil/`),
  official("ts-moped", "Transportstyrelsen: AM-körkort för moped klass I", `${TS}/valj-behorighet/am-korkort-for-moped-klass-i/`),
  official("ts-riskutbildning", "Transportstyrelsen: riskutbildning för personbil", `${TS}/riskutbildning/riskutbildning-bil/`),
  official("ts-handledare", "Transportstyrelsen: bli handledare för privat övningskörning (krav, ansökan och handledarbevis)", `${TS}/handledarskap-och-ovningskorning/handledare/`),
  official("ts-personliga", "Transportstyrelsen: personliga krav för körkort", `${TS}/personliga-krav/`),
  official("ts-medicinska", "Transportstyrelsen: medicinska krav och synkrav", `${TS}/medicinska-krav/`),
];

/** Domänerna som källorna ligger på. Chatten får länka dit. */
export const KORKORT_HOSTS = ["trafikverket.se", "transportstyrelsen.se"];
