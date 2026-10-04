// Operator alert for a lead that did not reach the Google Form. One Telegram line with everything needed to
// call the person back. The bot token is a Worker secret and is only ever used inside the request URL: it is
// never logged, and no error text from the Telegram call is logged (fetch errors can echo the URL).
const TG_TIMEOUT_MS = 4000;
const ALERT_DEDUPE_TTL = 60 * 60;

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

export function formatLostLead(lead, reason) {
  const ids = [["gclid", lead.gclid], ["gbraid", lead.gbraid], ["wbraid", lead.wbraid], ["ctwa_clid", lead.ctwa_clid]]
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${oneLine(v)}`);
  return [
    `LEAD NOT SAVED (${reason}):`,
    `${oneLine(lead.name)} | ${lead.phone} | ${lead.property || "no property"}`,
    ids.length ? ids.join(" ") : "no click id",
    `move-in: ${oneLine(lead.move_in) || "-"}`,
    `owner: ${oneLine(lead.owner) || "-"}`,
    "Call or WhatsApp them and enter the lead by hand.",
  ].join(" | ");
}

export async function alertLostLead(env, lead, reason, fetchImpl = fetch) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.error("lost-lead alert not sent: Telegram secrets are not configured");
    return false;
  }
  // One line per phone per hour, so a visitor resubmitting a failing form does not flood the chat.
  const key = `tg:${lead.phone}`;
  try {
    if (await env.LEADS.get(key)) return false;
    await env.LEADS.put(key, "1", { expirationTtl: ALERT_DEDUPE_TTL });
  } catch {
    // KV trouble must not block the alert: send anyway.
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.TELEGRAM_TIMEOUT_MS) || TG_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: formatLostLead(lead, reason), disable_web_page_preview: true }),
      signal: ctl.signal,
    });
    if (!res.ok) console.error(`lost-lead alert not delivered: Telegram answered HTTP ${res.status}`);
    return res.ok;
  } catch {
    console.error("lost-lead alert not delivered: the Telegram request failed");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
