import { stripAudioTags } from "./assistant.js";
import { AudioPlayer, pcmEnvelope, pcmFromWav, RECORDING_SAMPLE_RATE, startRecording as startSystemRecording, type Recording, type RecordingOptions } from "./audio.js";
import { AudioTagFilter, SpeechPipeline, type SpokenSentence, type SynthesizedSpeech } from "./speech-pipeline.js";
import { loadVoiceAssistantConfig, type VoiceAssistantConfig } from "./config.js";
import { EndOfSpeechDetector } from "./end-of-speech.js";
import { describeError } from "./http.js";
import { createVoiceAssistantRuntime, type VoiceAssistantRuntime } from "./runtime.js";
import { RoutineScheduler } from "./scheduler.js";

// Global push-to-talk for the desktop app. Electron's globalShortcut only
// reports key-down, so the shortcut toggles: press to listen, then stop talking
// or press again to send. Pressing while Jarvis thinks or speaks interrupts it and starts listening.
//
// Replies stream: Grok's tokens go to the HUD word by word as they arrive, and
// each finished sentence is synthesised and played while the next is written.

export const DEFAULT_VOICE_SHORTCUT = "Alt+Space";
/** Windows uses Alt+Space for the window menu and PowerToys Run. */
export const WINDOWS_VOICE_SHORTCUT = "Control+Alt+Space";

export function defaultVoiceShortcut(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? WINDOWS_VOICE_SHORTCUT : DEFAULT_VOICE_SHORTCUT;
}

/** Opens the "type to Jarvis" box; Ctrl+Alt+T would open a terminal on Linux. */
export function defaultTypeShortcut(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "Alt+Shift+Space" : "Control+Alt+J";
}

/**
 * Sends typed text to Jarvis. Deltas are the visible reply (audio tags removed);
 * resolves with the whole reply, or null when it was a "stop" command.
 */
export type DesktopAsk = (text: string, onText: (delta: string) => void) => Promise<string | null>;

/** Silent mode as a menu sees it: a status line and three actions. */
export interface DesktopQuietPort {
  label(): string;
  /** Silent (or, with quiet false, spoken) until `until`. */
  set(quiet: boolean, until: Date): Promise<void>;
  /** Back to the usual quiet hours. */
  reset(): Promise<void>;
  /** When the usual quiet hours next end: "until tomorrow morning". */
  nextMorning(): Date;
}

/** Says a reply out loud on request (the 🔊 button), queued like any announcement. */
export type DesktopSpeak = (text: string) => void;

/** A window to type to Jarvis, for when talking out loud is not an option. */
export interface DesktopTextInputPort {
  open(ask: DesktopAsk, speak: DesktopSpeak): void;
  dispose(): void;
}
export const VOICE_SECRET_KEYS = ["XAI_API_KEY", "ELEVENLABS_API_KEY"] as const;
/** Read from the app's secrets too, but not required to start. */
export const OPTIONAL_VOICE_SECRET_KEYS = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;
const MIN_SPEECH_BYTES = 8_000; // ~0.25 s of 16 kHz mono PCM

export type DesktopVoiceState = "idle" | "listening" | "thinking" | "speaking";

/** What the HUD window draws: the state ring, the live waveform, and the last lines spoken. */
export type DesktopVoiceHudEvent =
  | { readonly type: "state"; readonly state: DesktopVoiceState }
  | { readonly type: "level"; readonly level: number }
  | { readonly type: "text"; readonly speaker: "you" | "jarvis"; readonly text: string }
  /** A new Jarvis reply begins; following deltas append to it. */
  | { readonly type: "reply-start" }
  | { readonly type: "reply-delta"; readonly text: string }
  /** How many words of the current reply have been spoken so far. */
  | { readonly type: "spoken"; readonly words: number };

export interface DesktopVoiceHudPort {
  update(event: DesktopVoiceHudEvent): void;
  dispose(): void;
}

const ENVELOPE_WINDOW_MS = 50;
const SPOKEN_TICK_MS = 60;
const ANNOUNCE_AFTER_IDLE_MS = 600;
const ALL_WORDS = 1_000_000;

export interface DesktopVoiceShortcutPort {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface DesktopVoiceDeps {
  readonly shortcut: DesktopVoiceShortcutPort;
  readonly notify: (title: string, body: string) => void;
  readonly readSecret: (key: string) => Promise<string | null>;
  readonly requestMicrophoneAccess: () => Promise<boolean>;
  readonly reportFailure: (leg: string, error: unknown) => void;
  readonly env?: NodeJS.ProcessEnv;
  /** Picks the default shortcut; defaults to process.platform. */
  readonly platform?: NodeJS.Platform;
  readonly cue?: (kind: "start" | "stop") => void;
  readonly onStateChange?: (state: DesktopVoiceState) => void;
  /** When present, replies go to the HUD instead of OS notifications. */
  readonly hud?: DesktopVoiceHudPort;
  /** When present, JARVIS_TYPE_SHORTCUT (default Ctrl+Alt+J) opens it. */
  readonly textInput?: DesktopTextInputPort;
  readonly createRuntime?: (config: VoiceAssistantConfig) => Promise<Pick<VoiceAssistantRuntime, "assistant" | "voice" | "profile" | "runRoutine"> & Partial<Pick<VoiceAssistantRuntime, "startReminders" | "quietMode">>>;
  readonly startRecording?: (options: RecordingOptions) => Promise<Recording>;
  readonly player?: { play(wav: Uint8Array, onStart?: () => void): Promise<void>; stop(): void };
  readonly maxRecordingMs?: number;
}

export interface DesktopVoiceAssistant {
  readonly accelerator: string;
  /** The shortcut that opens the typing window, or null when there is none. */
  readonly typeAccelerator: string | null;
  readonly state: DesktopVoiceState;
  toggle(): Promise<void>;
  /** A typed question: answered in text only, never spoken. */
  ask: DesktopAsk;
  /** Silent mode, for menus; null when the runtime has none. */
  readonly quiet: DesktopQuietPort | null;
  /** Speaks text that was only shown, e.g. a typed reply the user wants to hear after all. */
  speak: DesktopSpeak;
  openTextInput(): void;
  dispose(): void;
}

export type DesktopVoiceStartResult =
  | { readonly status: "started"; readonly assistant: DesktopVoiceAssistant }
  | { readonly status: "disabled" | "missing-keys" | "shortcut-unavailable"; readonly detail: string };

/** Resolves API keys from the environment first, then the app's encrypted secrets. */
export async function resolveVoiceEnv(env: NodeJS.ProcessEnv, readSecret: (key: string) => Promise<string | null>): Promise<NodeJS.ProcessEnv> {
  const resolved: NodeJS.ProcessEnv = { ...env };
  for (const key of [...VOICE_SECRET_KEYS, ...OPTIONAL_VOICE_SECRET_KEYS]) {
    if (resolved[key]?.trim()) continue;
    const secret = await readSecret(key).catch(() => null);
    if (secret?.trim()) resolved[key] = secret.trim();
  }
  return resolved;
}

export async function startDesktopVoiceAssistant(deps: DesktopVoiceDeps): Promise<DesktopVoiceStartResult> {
  const env = deps.env ?? process.env;
  const accelerator = env.JARVIS_SHORTCUT?.trim() || defaultVoiceShortcut(deps.platform);
  if (accelerator.toLowerCase() === "off") return { status: "disabled", detail: "JARVIS_SHORTCUT=off" };

  const voiceEnv = await resolveVoiceEnv(env, deps.readSecret);
  const missing = VOICE_SECRET_KEYS.filter((key) => !voiceEnv[key]?.trim());
  if (missing.length > 0) return { status: "missing-keys", detail: `Add ${missing.join(" and ")} as secrets to enable the voice assistant.` };

  const createRuntime = deps.createRuntime
    ?? ((config: VoiceAssistantConfig) => createVoiceAssistantRuntime(config, {
      onMemoryError: (error) => deps.reportFailure("memory", error),
      onNotice: (message) => deps.notify("Jarvis", message),
    }));
  const config = loadVoiceAssistantConfig(voiceEnv);
  const runtime = await createRuntime(config);
  const record = deps.startRecording ?? startSystemRecording;
  const player = deps.player ?? new AudioPlayer();
  const maxRecordingMs = deps.maxRecordingMs ?? 30_000;

  let state: DesktopVoiceState = "idle";
  let recording: Recording | null = null;
  let recordingTimer: NodeJS.Timeout | null = null;
  let microphoneGranted = false;
  let disposed = false;
  // Bumped whenever a new interaction starts, so a stale reply never resets a newer state.
  let generation = 0;

  let envelopeTimer: NodeJS.Timeout | null = null;
  const stopEnvelope = () => {
    if (envelopeTimer) clearInterval(envelopeTimer);
    envelopeTimer = null;
  };
  const hud = deps.hud;
  const setState = (next: DesktopVoiceState) => {
    state = next;
    if (next !== "speaking") stopEnvelope();
    deps.onStateChange?.(next);
    hud?.update({ type: "state", state: next });
    // Announcements that arrived mid-conversation are spoken once Jarvis is free.
    if (next === "idle" && pendingAnnouncements.length > 0) setTimeout(() => void flushAnnouncements(), ANNOUNCE_AFTER_IDLE_MS);
  };

  const fail = (leg: string, error: unknown) => {
    deps.reportFailure(leg, error);
    deps.notify("Jarvis", describeError(error, config.language));
    setState("idle");
  };

  let spokenTimer: NodeJS.Timeout | null = null;
  let wordTimers: NodeJS.Timeout[] = [];
  const stopSpoken = () => {
    if (spokenTimer) clearInterval(spokenTimer);
    spokenTimer = null;
    for (const timer of wordTimers) clearTimeout(timer);
    wordTimers = [];
  };
  let pipeline: SpeechPipeline | null = null;
  let abort: AbortController | null = null;

  const startEnvelope = (wav: Uint8Array, turn: number) => {
    const decoded = hud ? pcmFromWav(wav) : null;
    const envelope = decoded ? pcmEnvelope(decoded.pcm, decoded.sampleRate, ENVELOPE_WINDOW_MS) : [];
    stopEnvelope();
    if (envelope.length === 0) return;
    const startedAt = Date.now();
    envelopeTimer = setInterval(() => {
      const level = envelope[Math.floor((Date.now() - startedAt) / ENVELOPE_WINDOW_MS)];
      if (level === undefined || turn !== generation) return stopEnvelope();
      hud?.update({ type: "level", level });
    }, ENVELOPE_WINDOW_MS);
  };

  // Words light up at their exact start time when ElevenLabs returned alignment,
  // otherwise spread evenly across the sentence's audio.
  const startSpoken = (wordsBefore: number, sentence: SpokenSentence, turn: number) => {
    stopSpoken();
    if (!hud) return;
    const starts = sentence.wordStartsMs;
    if (starts) {
      // One timer per word, fired at the moment ElevenLabs says the word begins.
      wordTimers = starts.map((startMs, index) => setTimeout(() => {
        if (turn === generation) hud.update({ type: "spoken", words: wordsBefore + index + 1 });
      }, startMs));
      return;
    }
    const startedAt = Date.now();
    let last = -1;
    const tick = () => {
      if (turn !== generation) return stopSpoken();
      const fraction = sentence.durationMs > 0 ? Math.min(1, (Date.now() - startedAt) / sentence.durationMs) : 1;
      const words = wordsBefore + Math.min(sentence.words, Math.ceil(fraction * sentence.words));
      if (words !== last) hud.update({ type: "spoken", words });
      last = words;
      if (fraction >= 1) stopSpoken();
    };
    tick();
    spokenTimer = setInterval(tick, SPOKEN_TICK_MS);
  };

  // Word timing needs /with-timestamps; if that endpoint is refused once, plain synthesis is used from then on.
  let timestampsAvailable = Boolean(hud) && typeof runtime.voice.synthesizeWithTimestamps === "function";
  const synthesize = async (text: string, previousText: string, signal: AbortSignal): Promise<SynthesizedSpeech> => {
    if (timestampsAvailable) {
      try {
        return await runtime.voice.synthesizeWithTimestamps(text, { previousText, signal });
      } catch (error) {
        // Only a client error (endpoint or plan refuses timestamps) disables them; outages and rate limits are real failures.
        const status = (error as { status?: unknown } | null)?.status;
        if (typeof status !== "number" || status < 400 || status >= 500 || status === 429) throw error;
        timestampsAvailable = false;
        deps.reportFailure("word-timestamps", error);
      }
    }
    return runtime.voice.synthesize(text, { previousText, signal });
  };

  /**
   * Streams one reply: `produce` feeds text deltas and resolves with the full
   * text, or null when the user said "stop". Speech starts with the first sentence.
   */
  const reply = async (turn: number, produce: (onText: (delta: string) => void, signal: AbortSignal) => Promise<string | null>) => {
    const controller = new AbortController();
    abort = controller;
    let wordsBefore = 0;
    const speech = new SpeechPipeline({
      synthesize: (text, context) => synthesize(text, context.previousText, controller.signal),
      play: (wav, onStart) => player.play(wav, onStart),
      onSentenceStart: (sentence) => {
        if (turn !== generation) return;
        if (state !== "speaking") setState("speaking");
        startEnvelope(sentence.wav, turn);
        startSpoken(wordsBefore, sentence, turn);
        wordsBefore += sentence.words;
      },
    });
    pipeline = speech;
    const filter = new AudioTagFilter();
    let started = false;
    let display = "";
    const showDelta = (visible: string) => {
      if (!visible || turn !== generation) return;
      if (!started) {
        started = true;
        hud?.update({ type: "reply-start" });
      }
      display += visible;
      hud?.update({ type: "reply-delta", text: visible });
    };
    try {
      const text = await produce((delta) => {
        if (turn !== generation) return;
        speech.push(delta);
        showDelta(filter.push(delta));
      }, controller.signal);
      if (text === null || turn !== generation) {
        speech.cancel();
        return;
      }
      showDelta(filter.flush());
      if (!hud && display.trim()) deps.notify("Jarvis", display.trim());
      await speech.end();
      if (turn === generation) hud?.update({ type: "spoken", words: ALL_WORDS });
    } finally {
      stopSpoken();
      if (pipeline === speech) pipeline = null;
      if (abort === controller) abort = null;
    }
    if (turn === generation && state !== "idle" && state !== "listening") setState("idle");
  };

  /** Speaks text Jarvis says on its own (routines, reminders) when idle; otherwise it waits. */
  const pendingAnnouncements: Array<{ readonly text: string; readonly title: string; readonly expiresAt: number }> = [];
  // The state stays "idle" while an announcement is being synthesised, so this flag keeps two from overlapping.
  let announcing = false;
  const announce = async (text: string, title: string, expiresAt: number) => {
    if (state !== "idle" || announcing || disposed) {
      pendingAnnouncements.push({ text, title, expiresAt });
      return;
    }
    announcing = true;
    try {
      await reply(generation, async (onText) => {
        onText(text);
        return text;
      });
    } finally {
      announcing = false;
      if (pendingAnnouncements.length > 0) setTimeout(() => void flushAnnouncements(), ANNOUNCE_AFTER_IDLE_MS);
    }
  };
  const flushAnnouncements = async () => {
    if (announcing || disposed || state !== "idle") return;
    const next = pendingAnnouncements.shift();
    if (!next) return;
    // Too late to be useful as speech (e.g. the meeting already started): a silent notice instead.
    if (Date.now() > next.expiresAt) {
      deps.notify(next.title, stripAudioTags(next.text));
      return flushAnnouncements();
    }
    await announce(next.text, next.title, next.expiresAt).catch((error: unknown) => deps.reportFailure("announce", error));
  };

  const interrupt = () => {
    abort?.abort();
    abort = null;
    pipeline?.cancel();
    pipeline = null;
    stopSpoken();
    player.stop();
  };

  const startListening = async () => {
    const turn = ++generation;
    interrupt();
    if (!microphoneGranted) {
      microphoneGranted = await deps.requestMicrophoneAccess();
      if (!microphoneGranted) {
        deps.notify("Jarvis", "Microphone access is off. Allow it in System Settings → Privacy & Security → Microphone.");
        return;
      }
    }
    const ending = config.autoStopMs === null ? null : new EndOfSpeechDetector({ sampleRate: RECORDING_SAMPLE_RATE, silenceMs: config.autoStopMs });
    const started = await record({
      onLevel: (level) => hud?.update({ type: "level", level }),
      onAudio: (pcm) => {
        if (turn === generation && state === "listening" && ending?.push(pcm)) void finishListening();
      },
    });
    // A second press while the microphone was opening: only this recording is stale, not the newer one.
    if (turn !== generation || disposed) {
      void started.stop().catch(() => undefined);
      return;
    }
    recording = started;
    setState("listening");
    deps.cue?.("start");
    recordingTimer = setTimeout(() => void finishListening(), maxRecordingMs);
  };

  const finishListening = async () => {
    if (state !== "listening" || !recording) return;
    if (recordingTimer) clearTimeout(recordingTimer);
    recordingTimer = null;
    const current = recording;
    recording = null;
    const turn = generation;
    setState("thinking");
    deps.cue?.("stop");
    try {
      const audio = await current.stop();
      if (audio.length < MIN_SPEECH_BYTES) return setState("idle");
      const transcript = await runtime.voice.transcribe(audio);
      // An interrupt during transcription must not still reach Grok (or run its actions).
      if (turn !== generation) return;
      if (!transcript) return setState("idle");
      hud?.update({ type: "text", speaker: "you", text: transcript });
      // Stays in "thinking" until the first sentence plays, so the HUD does not flicker.
      await reply(turn, async (onText, signal) => {
        const answer = await runtime.assistant.handle(transcript, { onText, signal });
        return answer.source === "stop" ? null : answer.text;
      });
    } catch (error) {
      if (turn === generation) fail("turn", error);
    }
  };

  const ask: DesktopAsk = async (text, onText) => {
    if (disposed || !text.trim()) return null;
    const turn = ++generation;
    interrupt();
    if (recordingTimer) clearTimeout(recordingTimer);
    recordingTimer = null;
    void recording?.stop().catch(() => undefined);
    recording = null;
    const controller = new AbortController();
    abort = controller;
    setState("thinking");
    const filter = new AudioTagFilter();
    let shown = false;
    const show = (visible: string) => {
      // A reply that opens with an audio tag would otherwise start with a space.
      const text = shown ? visible : visible.replace(/^\s+/, "");
      if (!text || turn !== generation) return;
      shown = true;
      onText(text);
    };
    try {
      const answer = await runtime.assistant.handle(text.trim(), { onText: (delta) => show(filter.push(delta)), signal: controller.signal });
      show(filter.flush());
      return answer.source === "stop" ? null : stripAudioTags(answer.text);
    } catch (error) {
      // The typing window shows this message as the answer.
      throw new Error(describeError(error, config.language), { cause: error });
    } finally {
      if (abort === controller) abort = null;
      if (turn === generation && state !== "idle") setState("idle");
    }
  };

  const speak: DesktopSpeak = (text) => {
    const clean = stripAudioTags(text);
    if (!clean || disposed) return;
    void announce(clean, "Jarvis", Date.now() + 5 * 60_000).catch((error: unknown) => deps.reportFailure("speak", error));
  };

  let typeShortcut: string | null = null;
  const assistant: DesktopVoiceAssistant = {
    accelerator,
    get typeAccelerator() {
      return typeShortcut;
    },
    ask,
    speak,
    quiet: runtime.quietMode
      ? {
        label: () => runtime.quietMode!.label(),
        set: async (quiet, until) => void (await runtime.quietMode!.set(quiet, until)),
        reset: () => runtime.quietMode!.reset(),
        nextMorning: () => runtime.quietMode!.nextMorning(),
      }
      : null,
    openTextInput() {
      if (!disposed) deps.textInput?.open(ask, speak);
    },
    get state() {
      return state;
    },
    async toggle() {
      if (disposed) return;
      try {
        if (state === "listening") await finishListening();
        else await startListening();
      } catch (error) {
        fail("toggle", error);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation += 1;
      scheduler.stop();
      reminders.stop();
      pendingAnnouncements.length = 0;
      deps.shortcut.unregister(accelerator);
      if (typeShortcut) deps.shortcut.unregister(typeShortcut);
      deps.textInput?.dispose();
      if (recordingTimer) clearTimeout(recordingTimer);
      void recording?.stop().catch(() => undefined);
      recording = null;
      interrupt();
      stopEnvelope();
      hud?.dispose();
    },
  };

  if (!deps.shortcut.register(accelerator, () => void assistant.toggle())) {
    hud?.dispose();
    return { status: "shortcut-unavailable", detail: `${accelerator} is already used by another application. Set JARVIS_SHORTCUT to another accelerator.` };
  }
  // The typing shortcut is a convenience: if another app holds it, the tray menu still opens the window.
  const typeAccelerator = env.JARVIS_TYPE_SHORTCUT?.trim() || defaultTypeShortcut(deps.platform);
  if (deps.textInput && typeAccelerator.toLowerCase() !== "off" && typeAccelerator !== accelerator
    && deps.shortcut.register(typeAccelerator, () => assistant.openTextInput())) {
    typeShortcut = typeAccelerator;
  }

  const scheduler = new RoutineScheduler({
    routines: runtime.profile.routines,
    run: async (routine) => {
      const report = await runtime.runRoutine(routine);
      // A briefing is still worth hearing for a while after a conversation ends.
      await announce(report, `Jarvis · ${routine.name}`, Date.now() + 30 * 60_000);
    },
    onError: (routine, error) => deps.reportFailure(`routine:${routine.name}`, error),
  });
  scheduler.start();

  const reminders = runtime.startReminders?.((reminder) => {
    if (reminder.quiet) return deps.notify(reminder.title, stripAudioTags(reminder.text));
    void announce(reminder.text, reminder.title, reminder.expiresAt).catch((error: unknown) => deps.reportFailure("reminder", error));
  }) ?? { stop() {} };

  return { status: "started", assistant };
}
