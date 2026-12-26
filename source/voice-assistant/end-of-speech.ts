// Knows when the user has finished talking, so nobody has to press the
// shortcut twice. Works on loudness alone, on this computer: speech is what
// stands out from the room's own noise, and the turn ends after a pause.

const FRAME_MS = 30;
/** Speech must be this far above the quietest moment heard so far… */
const ABOVE_ROOM_DB = 6;
/** …and no further than this below the loudest, which leaves out a distant TV. */
const BELOW_VOICE_DB = 30;
const QUIETEST_SPEECH_DB = -60;
/**
 * When the voice barely rises over the noise, soft words are lost in it and a
 * sentence could be cut in half. It then never decides: the shortcut still sends.
 */
const CLEAR_VOICE_DB = 18;
/** Shorter sounds are clicks: the shortcut's own key press, a mouse, a tap on the desk. */
const MIN_SOUND_MS = 90;
/** Until this much was said, it keeps waiting for the user to start. */
const MIN_SPEECH_MS = 240;

export interface EndOfSpeechOptions {
  readonly sampleRate: number;
  /** How long a pause ends the turn. */
  readonly silenceMs: number;
}

export class EndOfSpeechDetector {
  readonly #frameBytes: number;
  readonly #silenceMs: number;
  /** Loudness of every frame so far; a 30 s recording has 1000. */
  readonly #levels: number[] = [];
  #rest: Buffer = Buffer.alloc(0);

  constructor(options: EndOfSpeechOptions) {
    this.#frameBytes = Math.round((options.sampleRate * FRAME_MS) / 1000) * 2;
    this.#silenceMs = options.silenceMs;
  }

  /** Takes the next chunk of mono s16le PCM, of any size; true once the user has stopped talking. */
  push(chunk: Uint8Array): boolean {
    const data = Buffer.concat([this.#rest, chunk]);
    let offset = 0;
    for (; offset + this.#frameBytes <= data.length; offset += this.#frameBytes) {
      const level = decibels(data, offset, this.#frameBytes);
      // Some microphones deliver pure zeros while they start; that is not how quiet the room is.
      if (this.#levels.length > 0 || Number.isFinite(level)) this.#levels.push(Math.max(level, -100));
    }
    this.#rest = data.subarray(offset);
    return this.#ended();
  }

  /**
   * Judges the whole recording again each time: someone who starts at once gives
   * no silence to compare with until their first pause.
   */
  #ended(): boolean {
    const levels = this.#levels;
    if (levels.length * FRAME_MS < MIN_SPEECH_MS + this.#silenceMs) return false;
    const smooth = levels.map((level, index) => (level + (levels[index - 1] ?? level) + (levels[index + 1] ?? level)) / 3);
    let quietest = Infinity;
    let loudest = -Infinity;
    for (const level of smooth) {
      quietest = Math.min(quietest, level);
      loudest = Math.max(loudest, level);
    }
    if (loudest - quietest < CLEAR_VOICE_DB) return false;
    const threshold = Math.max(quietest + ABOVE_ROOM_DB, loudest - BELOW_VOICE_DB, QUIETEST_SPEECH_DB);
    let spoken = 0;
    let run = 0;
    let lastSound = -1;
    levels.forEach((level, index) => {
      run = level >= threshold ? run + 1 : 0;
      if (run * FRAME_MS < MIN_SOUND_MS) return;
      spoken += run * FRAME_MS === MIN_SOUND_MS ? run : 1;
      lastSound = index;
    });
    return spoken * FRAME_MS >= MIN_SPEECH_MS && (levels.length - 1 - lastSound) * FRAME_MS >= this.#silenceMs;
  }
}

function decibels(data: Buffer, offset: number, length: number): number {
  let sum = 0;
  for (let index = offset; index < offset + length; index += 2) {
    const value = data.readInt16LE(index) / 32768;
    sum += value * value;
  }
  return 10 * Math.log10(sum / (length / 2));
}
