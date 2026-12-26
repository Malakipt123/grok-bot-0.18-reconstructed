import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { powershellArgs, powershellString } from "./audio.js";
import type { GrokTool } from "./grok.js";

/** Runs a program with argv only; actions never go through a shell. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<void>;

export const runCommand: CommandRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 15_000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });

/** Like CommandRunner, but returns what the program printed. */
export type CommandReader = (file: string, args: readonly string[]) => Promise<string>;

export const readCommand: CommandReader = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: 15_000, windowsHide: true, maxBuffer: 64 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
  });

export interface ActionContext {
  readonly platform: NodeJS.Platform;
  readonly run: CommandRunner;
  /** Needed only by actions that report something back, such as now_playing. */
  readonly read?: CommandReader;
  readonly notesPath: string;
  readonly now: () => Date;
  readonly locale: string;
}

export type ActionName = "open_app" | "open_url" | "set_volume" | "get_time" | "take_note" | "media_control" | "now_playing";

/** The only player commands; each maps to fixed command text, never to user input. */
const MEDIA_COMMANDS = {
  play: { reply: { pt: "A tocar.", en: "Playing." }, appleScript: "play", playerctl: "play", windowsKey: 179 },
  pause: { reply: { pt: "Em pausa.", en: "Paused." }, appleScript: "pause", playerctl: "pause", windowsKey: 179 },
  next: { reply: { pt: "Próxima música.", en: "Next track." }, appleScript: "next track", playerctl: "next", windowsKey: 176 },
  previous: { reply: { pt: "Música anterior.", en: "Previous track." }, appleScript: "previous track", playerctl: "previous", windowsKey: 177 },
} as const;
type MediaCommand = keyof typeof MEDIA_COMMANDS;

// Reads the track of whichever player is playing; it never starts or changes playback.
const nowPlayingScript = (app: string) => [
  `if application "${app}" is running then`,
  `tell application "${app}" to if player state is playing then return (name of current track) & " — " & (artist of current track)`,
  "end if",
  'return ""',
].join("\n");

const MAC_PLAYERS = ["Spotify", "Music"] as const;

/**
 * Asks each player in its own osascript: a script that names an app which is not
 * installed does not even compile, so one script for both would fail without Spotify.
 */
async function askMacPlayers<T>(ask: (app: string) => Promise<T>): Promise<T[]> {
  const results = await Promise.allSettled(MAC_PLAYERS.map(ask));
  const answers = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  if (answers.length === 0) throw (results[0] as PromiseRejectedResult).reason;
  return answers;
}

const APP_NAME = /^[\p{L}\p{N} ._&+'-]{1,64}$/u;

export const ACTION_TOOLS: readonly GrokTool[] = [
  tool("open_app", "Open or focus a desktop application by name.", {
    name: { type: "string", description: "Application name, e.g. Safari, Spotify, Mail." },
  }, ["name"]),
  tool("open_url", "Open an http(s) URL in the default browser.", {
    url: { type: "string" },
  }, ["url"]),
  tool("set_volume", "Set the system output volume.", {
    level: { type: "integer", minimum: 0, maximum: 100 },
  }, ["level"]),
  tool("get_time", "Get the current local date and time.", {}, []),
  tool("take_note", "Append a short note to the user's notes file.", {
    text: { type: "string" },
  }, ["text"]),
  tool("media_control", "Play, pause or skip music in Spotify or Apple Music.", {
    command: { type: "string", enum: Object.keys(MEDIA_COMMANDS) },
  }, ["command"]),
  tool("now_playing", "Say which song is playing in Spotify or Apple Music.", {}, []),
];

export function isActionName(value: string): value is ActionName {
  return ACTION_TOOLS.some((entry) => entry.function.name === value);
}

/** Opens an http(s) URL in the default browser. */
export async function openInBrowser(url: string, platform: NodeJS.Platform, run: CommandRunner): Promise<void> {
  if (platform === "darwin") await run("open", [url]);
  // Not explorer.exe: it exits with code 1 even when the page opens, which reads as a failure.
  else if (platform === "win32") await run("powershell.exe", powershellArgs(`Start-Process -FilePath ${powershellString(url)}`));
  else await run("xdg-open", [url]);
}

/** Executes one action and returns a short, speakable result string. */
export async function executeAction(name: ActionName, args: Record<string, unknown>, context: ActionContext): Promise<string> {
  const say = (pt: string, en: string) => (context.locale.toLowerCase().startsWith("pt") ? pt : en);
  switch (name) {
    case "open_app": {
      const app = String(args.name ?? "").trim();
      if (!APP_NAME.test(app)) throw new Error(`Refusing to open an app with an unexpected name: ${JSON.stringify(app)}`);
      if (context.platform === "darwin") await context.run("open", ["-a", app]);
      // Not `cmd /c start`: cmd.exe would treat "&" in the name as a command separator.
      else if (context.platform === "win32") await context.run("powershell.exe", powershellArgs(`Start-Process -FilePath ${powershellString(app)}`));
      else await context.run("gtk-launch", [app.toLowerCase()]);
      return say(`A abrir ${app}.`, `Opened ${app}.`);
    }
    case "open_url": {
      const url = new URL(String(args.url ?? ""));
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`Only http(s) URLs can be opened, got ${url.protocol}`);
      await openInBrowser(url.href, context.platform, context.run);
      return say(`A abrir ${url.hostname}.`, `Opened ${url.hostname}.`);
    }
    case "set_volume": {
      const level = Math.round(Number(args.level));
      if (!Number.isFinite(level) || level < 0 || level > 100) throw new Error("Volume must be between 0 and 100");
      if (context.platform === "darwin") await context.run("osascript", ["-e", `set volume output volume ${level}`]);
      else if (context.platform === "linux") await context.run("pactl", ["set-sink-volume", "@DEFAULT_SINK@", `${level}%`]);
      // Windows has no volume CLI: each volume key moves 2 %, so go to 0 and step back up.
      else if (context.platform === "win32") await context.run("powershell.exe", powershellArgs(`$s = New-Object -ComObject WScript.Shell; for ($i = 0; $i -lt 50; $i++) { $s.SendKeys([char]174) }; for ($i = 0; $i -lt ${Math.round(level / 2)}; $i++) { $s.SendKeys([char]175) }`));
      else throw new Error("Volume control is not supported on this platform");
      return say(`Volume a ${level}%.`, `Volume set to ${level}%.`);
    }
    case "get_time":
      return context.now().toLocaleString(context.locale, { dateStyle: "full", timeStyle: "short" });
    case "take_note": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("Note text is empty");
      await mkdir(path.dirname(context.notesPath), { recursive: true });
      await appendFile(context.notesPath, `- ${context.now().toISOString()} ${text.replace(/\s+/g, " ")}\n`);
      return say("Nota guardada.", "Note saved.");
    }
    case "media_control": {
      const name = String(args.command ?? "");
      if (!Object.hasOwn(MEDIA_COMMANDS, name)) throw new Error(`Unknown media command: ${JSON.stringify(name)}`);
      const command = MEDIA_COMMANDS[name as MediaCommand];
      if (context.platform === "darwin") {
        // Only a player that is already running is told; this never launches Spotify or Music.
        await askMacPlayers((app) => context.run("osascript", ["-e", `if application "${app}" is running then tell application "${app}" to ${command.appleScript}`]));
      } else if (context.platform === "linux") await context.run("playerctl", [command.playerctl]);
      // Windows has one play/pause media key, so "play" and "pause" both toggle.
      else if (context.platform === "win32") await context.run("powershell.exe", powershellArgs(`(New-Object -ComObject WScript.Shell).SendKeys([char]${command.windowsKey})`));
      else throw new Error("Media control is not supported on this platform");
      return say(command.reply.pt, command.reply.en);
    }
    case "now_playing": {
      const { read } = context;
      if (!read) throw new Error("This assistant cannot read player output");
      let output: string;
      if (context.platform === "darwin") output = (await askMacPlayers((app) => read("osascript", ["-e", nowPlayingScript(app)]))).find((track) => track.trim()) ?? "";
      else if (context.platform === "linux") output = await read("playerctl", ["metadata", "--format", "{{title}} — {{artist}}"]);
      else throw new Error("Reading the current track is not supported on this platform");
      const track = output.replace(/\s+/g, " ").trim().slice(0, 200);
      return track ? say(`Está a tocar: ${track}.`, `Now playing: ${track}.`) : say("Não está nada a tocar.", "Nothing is playing.");
    }
  }
}

function tool(name: ActionName, description: string, properties: Record<string, unknown>, required: string[]): GrokTool {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } };
}
