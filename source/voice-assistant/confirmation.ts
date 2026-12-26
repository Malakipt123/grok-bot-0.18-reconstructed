// Emails and calendar invitations are written by strangers. Once Grok has read
// one, a tool that changes or opens something no longer runs on Grok's word:
// Jarvis asks the user, in words built here and not by Grok, and the exact
// call that was held runs only after a "sim".

export interface HeldCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** Only read-only tools; anything not listed, including tools added later, needs the confirmation. */
const READ_ONLY_TOOLS = new Set([
  "get_time", "now_playing", "gmail_search", "gmail_read", "calendar_list_events", "reminder_list", "email_vip_list", "voice_list",
  "market_price", "simulate_trade", "price_alert_list",
]);
const UNTRUSTED_TOOLS = new Set(["gmail_search", "gmail_read", "calendar_list_events"]);

const YES = /^(?:sim|claro|confirmo|podes?|pode ser|ok|okay|força|avança|faz isso|yes|yeah|yep|sure|go ahead|do it|confirm)(?:[, ]+(?:sim|claro|podes?|pode ser|confirmo|avança|força|faz isso|go ahead|do it))*[.!]*$/iu;
const NO = /^(?:não|nao|nem pensar|deixa estar|esquece|no|nope|don't|never mind)(?:[, ]+(?:obrigad[oa]|deixa estar|esquece|não|thanks|thank you))*[.!]*$/iu;

export function returnsUntrustedContent(tool: string): boolean {
  return UNTRUSTED_TOOLS.has(tool);
}

export function needsConfirmation(tool: string): boolean {
  return !READ_ONLY_TOOLS.has(tool);
}

export function confirmationAnswer(text: string): "yes" | "no" | null {
  if (YES.test(text)) return "yes";
  return NO.test(text) ? "no" : null;
}

export function confirmationQuestion(calls: readonly HeldCall[], language: string): string {
  const portuguese = language.toLowerCase().startsWith("pt");
  const actions = calls.map((call) => describeCall(call, portuguese));
  const list = actions.length > 1 ? `${actions.slice(0, -1).join(", ")} ${portuguese ? "e" : "and"} ${actions.at(-1)}` : actions[0];
  return portuguese
    ? `Isto veio depois de eu ler conteúdo escrito por outras pessoas, por isso confirma: queres mesmo ${list}? Diz sim ou não.`
    : `This came up after I read content written by other people, so please confirm: do you really want to ${list}? Say yes or no.`;
}

function describeCall({ name, args }: HeldCall, portuguese: boolean): string {
  // One short line, without the square brackets that the voice would perform as audio tags.
  const value = (key: string) => String(args[key] ?? "").replace(/[[\]]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
  const pick = (pt: string, en: string) => (portuguese ? pt : en);
  switch (name) {
    case "open_url": return pick(`abrir o site ${hostOf(value("url"))}`, `open the site ${hostOf(value("url"))}`);
    case "open_app": return pick(`abrir a aplicação ${value("name")}`, `open the app ${value("name")}`);
    case "take_note": return pick(`guardar a nota «${value("text")}»`, `save the note "${value("text")}"`);
    case "remember": return pick(`que eu memorize «${value("fact")}»`, `have me remember "${value("fact")}"`);
    case "reminder_set": return pick(`criar o lembrete «${value("text")}» para ${spokenTime(value("at"))}`, `set the reminder "${value("text")}" for ${spokenTime(value("at"))}`);
    case "calendar_create_event": return pick(`criar o evento «${value("title")}» em ${spokenTime(value("start"))}`, `create the event "${value("title")}" on ${spokenTime(value("start"))}`);
    case "calendar_join_meeting": return pick("abrir a videochamada", "open the video call");
    case "email_vip_add": return pick(`passar a avisar sempre dos emails de ${value("sender")}`, `always announce email from ${value("sender")}`);
    case "price_alert_add": return pick(`criar um aviso de preço para ${value("symbol")}`, `set a price alert for ${value("symbol")}`);
    case "price_alert_remove": return pick("apagar avisos de preço", "remove price alerts");
    default: return pick(`usar a função ${name.replaceAll("_", " ")}`, `use ${name.replaceAll("_", " ")}`);
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** "2026-10-23T15:00" → "2026-10-23 15:00". */
function spokenTime(value: string): string {
  return value.replace(/T(\d{2}:\d{2}).*$/, " $1");
}
