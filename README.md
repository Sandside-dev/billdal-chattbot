# Bosse: chattbot för Billdals Trafikskola

En AI-chatt till [Billdals Trafikskolas](https://billdalstrafikskola.se/) hemsida, byggd av Sandside UF. Den läser skolans hemsida, bokningssidan och myndigheternas körkortssidor automatiskt och svarar med Claude. Servern är en Cloudflare Worker i TypeScript.

## Prova på din egen dator

Du behöver [Node.js](https://nodejs.org/) och en egen API-nyckel från [Claude Platform](https://platform.claude.com). Varje fråga i chatten kostar lite pengar på den nyckeln.

```bash
npm install
cp .dev.vars.example .dev.vars   # fyll i ANTHROPIC_API_KEY och hitta på ett ADMIN_TOKEN
npm run dev                      # startar servern på http://localhost:8787
```

Öppna ett nytt terminalfönster och kör:

```bash
npm run prova                    # skapar Billdals chatt och läser in sidorna
```

Öppna sedan http://localhost:8787/?kund=billdal. Adminpanelen finns på http://localhost:8787/admin.

**Lägg aldrig upp `.dev.vars` på GitHub.** Där ligger nyckeln och lösenordet. Filen står i `.gitignore`.

## Kommandon

| Kommando | Vad det gör |
|---|---|
| `npm run dev` | Startar servern lokalt |
| `npm run prova` | Gör Billdals chatt redo på den lokala servern |
| `npm run nyckel` | Lägger in API-nyckeln i `.dev.vars` utan att den syns på skärmen |
| `npm run uppdatera` | Läser om alla sidor direkt |
| `npm run kolla-sajt` | Visar vad chatten får veta, utan server och utan AI |
| `npm run fragetest` | Testar chatten med många frågor. Kostar pengar. |
| `npm test` | Kör testerna, utan nätverk och utan AI |
| `npm run typecheck` | Kontrollerar TypeScript |
| `npm run deploy` | Publicerar en egen testversion (`billdal-chattbot-test`) på ditt Cloudflare-konto. Den riktiga chatten ändras inte. |

## Var saker finns

| Plats | Innehåll |
|---|---|
| `src/kunder/billdal.ts` | Bosses inställningar: regler, svarsbank, knappar, färger och källor |
| `src/kunder/korkort.ts` | Sidorna från Trafikverket och Transportstyrelsen |
| `src/core/` | Chattmotorn: läser sidor, bygger kunskapen, regler till AI:n, skydd och anropet till Claude |
| `src/refresh.ts` | Hämtar och sparar sidorna |
| `src/worker.ts` | Servern: chatten, adminpanelen, spärrar och statistik |
| `public/widget.js` | Chattfönstret som visas på hemsidan |
| `public/admin.*` | Adminpanelen |
| `tests/` | Testerna |

Ändringar i `src/kunder/billdal.ts` syns lokalt efter `npm run prova`. De ändrar inte chatten på skolans riktiga hemsida.

## Integritet

Chattarnas innehåll sparas inte. Statistiken räknar bara antal och ämnen.
