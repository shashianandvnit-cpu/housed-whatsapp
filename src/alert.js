// Operator alert for a lead that did not reach the Google Form. One Telegram line with everything needed to
// call the person back. The bot token is a Worker secret and is only ever used inside the request URL: it is
// never logged, and no error text from the Telegram call is logged (fetch errors can echo the URL).
const TG_TIMEOUT_MS = 4000;
const ALERT_DEDUPE_TTL = 60 * 60;
const ALERTS_PER_HOUR = 20;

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
  // One line per phone per hour, so a visitor resubmitting a failing form does not flood the chat; and at most
  // ALERTS_PER_HOUR lines overall, so a stream of bogus submissions cannot either. The marker is written only after a
  // line was delivered, so a failed send is retried on the next attempt.
  const dedupeKey = `tg:${lead.phone}`;
  const hourKey = `tgcount:${Math.floor(Date.now() / 3600000)}`;
  let sentThisHour = 0;
  try {
    if (await env.LEADS.get(dedupeKey)) return false;
    sentThisHour = Number(await env.LEADS.get(hourKey)) || 0;
  } catch {
    // KV trouble must not block the alert: send anyway.
  }
  if (sentThisHour > ALERTS_PER_HOUR) return false;
  const capLine = sentThisHour === ALERTS_PER_HOUR;
  const text = capLine
    ? `More than ${ALERTS_PER_HOUR} lost-lead alerts this hour. Further ones are suppressed until the next hour; check the audit trail (KV audit: records).`
    : formatLostLead(lead, reason);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(env.TELEGRAM_TIMEOUT_MS) || TG_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
      signal: ctl.signal,
    });
    if (!res.ok) {
      console.error(`lost-lead alert not delivered: Telegram answered HTTP ${res.status}`);
      return false;
    }
    try {
      await env.LEADS.put(hourKey, String(sentThisHour + 1), { expirationTtl: 2 * ALERT_DEDUPE_TTL });
      if (!capLine) await env.LEADS.put(dedupeKey, "1", { expirationTtl: ALERT_DEDUPE_TTL });
    } catch {
      // markers are best effort
    }
    return true;
  } catch {
    console.error("lost-lead alert not delivered: the Telegram request failed");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
