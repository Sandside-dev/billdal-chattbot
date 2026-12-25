/**
 * Skickar mejl från chatten, till exempel ett nytt ärende från kontaktformuläret.
 *
 * Servern använder mejltjänsten Resend (https://resend.com). Den behöver två inställningar,
 * som serverägaren lägger in själv och som aldrig står i koden:
 *   RESEND_API_KEY  nyckeln från Resend (hemlighet: npx wrangler secret put RESEND_API_KEY)
 *   MAIL_FROM       avsändaren, till exempel "Chatten <chatt@sandside.se>". Domänen måste vara godkänd hos Resend.
 * Saknas någon av dem skickas inga mejl. Ärendena sparas ändå och syns i adminpanelen.
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** Vart ett svar på mejlet går, till exempel besökarens egen adress. */
  replyTo?: string;
}

export type MailSender = (message: MailMessage) => Promise<void>;

type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, "ok" | "status">>;

/** Mejl via Resend. Kastar ett fel om mejlet inte gick iväg. */
export function createResendSender(apiKey: string, from: string, fetchFn: FetchLike = (url, init) => fetch(url, init)): MailSender {
  return async (message) => {
    const response = await fetchFn("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Mejltjänsten svarade ${response.status}`);
  };
}

/** Avsändaren som den står i MAIL_FROM. Kontrollerar att det finns en e-postadress i den. */
export function validSender(from: string | undefined): string | null {
  const value = (from ?? "").trim();
  return /[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}/i.test(value) && value.length <= 200 ? value : null;
}
