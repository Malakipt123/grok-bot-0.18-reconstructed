import type { ActionName } from "./actions.js";
import { looksSecret } from "./memory.js";

// Cheap local routing: obvious commands run instantly without waking Grok.
// Anything that is not clearly a command falls through to the LLM.

export type RoutedIntent =
  | { readonly kind: "action"; readonly action: ActionName; readonly args: Record<string, unknown> }
  | { readonly kind: "stop" }
  | { readonly kind: "remember"; readonly fact: string }
  | { readonly kind: "connect-calendar" }
  | { readonly kind: "join-meeting" }
  | { readonly kind: "snooze"; readonly minutes: number }
  | { readonly kind: "llm" };

const STOP = /^(stop|cancel|shut up|quiet|para|pára|cala-te|cancela|silêncio|chega)[.!]?$/iu;
const TIME = /^(what time is it|what's the time|que horas são|diz-me as horas|que dia é hoje)\??$/iu;
const VOLUME = /^(?:set (?:the )?volume to|volume(?: a| para| to)?|põe o volume a|mete o volume a)\s*(\d{1,3})\s*%?[.!]?$/iu;
// "silêncio" stops Jarvis talking (STOP); "silencia" mutes the computer.
const MUTE = /^(?:silencia|tira o som|mute|mute the (?:sound|volume))[.!]?$/iu;
const MAX_VOLUME = /^(?:(?:põe o |mete o )?volume no máximo|max(?:imum)? volume|volume to max(?:imum)?)[.!]?$/iu;
// Music needs "a música" for play, so a bare "continua" (keep talking) still goes to Grok.
const MEDIA: readonly (readonly [RegExp, "play" | "pause" | "next" | "previous"])[] = [
  [/^(?:pausa|pause)(?: a música| the music)?[.!]?$/iu, "pause"],
  [/^(?:(?:continua|retoma) a música|(?:resume|play) (?:the )?music)[.!]?$/iu, "play"],
  [/^(?:próxima(?: música)?|passa à próxima|salta esta música|next(?: song| track)?|skip(?: this song)?)[.!]?$/iu, "next"],
  [/^(?:(?:música )?anterior|volta à anterior|previous(?: song| track)?)[.!]?$/iu, "previous"],
];
const NOW_PLAYING = /^(?:que música é esta|que música (?:está|estás) a tocar|o que (?:está|estás) a tocar|what(?:'s| is) playing|what song is (?:this|playing))\??$/iu;
const OPEN = /^(?:open|launch|abre|abrir|lança)\s+(?:o |a |the )?(.+?)[.!]?$/iu;
const NOTE = /^(?:take a note|note|anota|toma nota)[:,]?\s+(.+)$/iu;
// Only explicit "remember that …" facts are stored locally; "remind me to …" style requests need Grok.
const REMEMBER = /^(?:remember that|lembra-te (?:de )?que|memoriza que|não te esqueças (?:de )?que)[:,]?\s+(.{3,})$/iu;
// One Google sign-in covers Calendar and Gmail, so any of them starts it.
const CONNECT_CALENDAR = /^(?:(?:liga|ligar|conecta|conectar|associa)(?: o| a)?(?: meu| minha)?(?: google)? (?:calend[aá]rio(?: (?:do )?google)?|gmail|e-?mail|conta(?: (?:do )?google)?)|(?:liga|ligar|conecta|conectar|associa)(?: o)?(?: meu)? google|connect (?:my |the )?(?:google )?(?:calendar|gmail|email|account)|connect (?:my )?google)[.!]?$/iu;
// "a próxima reunião" is the one the joiner already picks: in progress or about to start.
const JOIN_MEETING = /^(?:(?:abre|abrir|entra|entrar|junta-te|liga-me|vamos)(?: (?:na|à|a|o|no|para a))?(?: próxima)? (?:reuni[ãa]o|meet|google meet|chamada|videochamada)|join(?: the| my)?(?: next)? (?:meeting|call|meet)|open(?: the)?(?: next)? (?:meeting|meet|google meet))[.!]?$/iu;
// "adia", "adia 10 minutos", "lembra-me daqui a 5 minutos": repeat the last announcement later.
// "lembra-me daqui a 20 minutos de tirar o bolo" has a subject, so it is a new reminder for Grok.
const SNOOZE = /^(?:adia|adiar|snooze|lembra-me (?:outra vez |de novo )?daqui a|volta a lembrar(?:-me)? daqui a|remind me (?:again )?in)(?:\s+(?:mais\s+)?(\d{1,4}|um|uma|dois|duas|três|cinco|dez|quinze|vinte|trinta|one|two|three|five|ten|fifteen|twenty|thirty)\s*(?:min(?:uto)?s?|minutes?)?)?[.!]?$/iu;
const NUMBER_WORDS: Record<string, number> = { um: 1, uma: 1, one: 1, dois: 2, duas: 2, two: 2, "três": 3, three: 3, cinco: 5, five: 5, dez: 10, ten: 10, quinze: 15, fifteen: 15, vinte: 20, twenty: 20, trinta: 30, thirty: 30 };
const URL_LIKE = /^(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i;
// "Jarvis, abre o Spotify, por favor." is still "abre o Spotify". A trailing name needs a comma,
// so "toma nota ligar ao Jarvis" keeps its last word.
const LEADING_COURTESY = /^(?:(?:(?:ok|hey|olá|ó) )?jarvis|please|por favor)[,!.]? (?:(?:please|por favor),? )?/iu;
const TRAILING_COURTESY = /(?:, jarvis|,? (?:por favor|please))+(?=[.!?]*$)/iu;

/** The command itself, without the wake word or a "por favor". */
export function withoutCourtesy(transcript: string): string {
  return transcript.trim().replace(/\s+/g, " ").replace(LEADING_COURTESY, "").replace(TRAILING_COURTESY, "");
}

export function routeIntent(transcript: string): RoutedIntent {
  const text = withoutCourtesy(transcript);
  if (!text) return { kind: "llm" };
  if (STOP.test(text)) return { kind: "stop" };
  if (TIME.test(text)) return { kind: "action", action: "get_time", args: {} };

  if (NOW_PLAYING.test(text)) return { kind: "action", action: "now_playing", args: {} };
  const media = MEDIA.find(([pattern]) => pattern.test(text));
  if (media) return { kind: "action", action: "media_control", args: { command: media[1] } };
  if (MUTE.test(text)) return { kind: "action", action: "set_volume", args: { level: 0 } };
  if (MAX_VOLUME.test(text)) return { kind: "action", action: "set_volume", args: { level: 100 } };
  const volume = VOLUME.exec(text);
  if (volume?.[1] !== undefined) {
    const level = Number(volume[1]);
    if (level <= 100) return { kind: "action", action: "set_volume", args: { level } };
  }

  if (CONNECT_CALENDAR.test(text)) return { kind: "connect-calendar" };
  const snooze = SNOOZE.exec(text);
  if (snooze) {
    const amount = snooze[1]?.toLowerCase();
    return { kind: "snooze", minutes: amount === undefined ? 5 : NUMBER_WORDS[amount] ?? Number(amount) };
  }
  // Before OPEN, which would otherwise try to launch an app called "reunião".
  if (JOIN_MEETING.test(text)) return { kind: "join-meeting" };

  const remember = REMEMBER.exec(text);
  // Secrets go to Grok, which explains why it will not store them.
  if (remember?.[1] && !looksSecret(remember[1])) return { kind: "remember", fact: remember[1].replace(/[.!]+$/, "") };

  const note = NOTE.exec(text);
  if (note?.[1]) return { kind: "action", action: "take_note", args: { text: note[1] } };

  const open = OPEN.exec(text);
  if (open?.[1]) {
    const target = open[1];
    if (URL_LIKE.test(target)) {
      return { kind: "action", action: "open_url", args: { url: target.includes("://") ? target : `https://${target}` } };
    }
    // Multi-word requests ("open the report I was writing yesterday") need reasoning.
    if (target.split(" ").length <= 3) return { kind: "action", action: "open_app", args: { name: target } };
  }
  return { kind: "llm" };
}
