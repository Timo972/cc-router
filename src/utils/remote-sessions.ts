import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProcessAlive } from "../daemon/pid.js";

/** What the transcript says about a session. Never the text of a message. */
interface ConversationDetails {
  /** The last message a person sent, and the kind of device it came from. */
  lastMessage?: { at: number; from?: string };
  model?: string;
  /** Size of the conversation as of the last answer. */
  contextTokens?: number;
  permissionMode?: string;
  branch?: string;
}

/** A Claude Code session on this computer that is connected to Remote Control. */
export interface RemoteControlSession extends ConversationDetails {
  pid: number;
  /** Only a name somebody chose, or one that describes the conversation. */
  name?: string;
  cwd?: string;
  /** Last part of `cwd`. */
  folder?: string;
  /** As Claude Code reports it, such as `busy` or `idle`. */
  status?: string;
  startedAt?: number;
  /** Opens the session in a browser or in the Claude app. */
  url?: string;
  /** Email address, only when the session belongs to the current claude.ai login. */
  account?: string;
}

type JsonRecord = Record<string, unknown>;

/** How Claude names the sending app. The model of the phone is not recorded. */
const PLATFORMS = new Map([
  ["ios", "iPhone/iPad"],
  ["android", "Android"],
  ["web_claude_ai", "browser"],
  ["desktop_app", "desktop app"],
]);

/** Transcripts reach hundreds of megabytes, so reading starts this close to the end. */
const MAX_READ_BYTES = 4 * 1024 * 1024;
const ID = /^[\w-]+$/;

/** These strings end up in the terminal, where an escape sequence could redraw the dashboard. */
function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim() || undefined;
}

function object(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null ? value as JsonRecord : undefined;
}

function parseJson(json: string): JsonRecord | undefined {
  try {
    return object(JSON.parse(json));
  } catch {
    return undefined;
  }
}

function readJson(file: string): JsonRecord | undefined {
  try {
    return parseJson(readFileSync(file, "utf8"));
  } catch {
    return undefined; // missing, or not a file
  }
}

/** Follows one transcript: each update reads only what was added since the last one. */
class Transcript {
  details: ConversationDetails = {};
  ownerId?: string;
  private size = 0;
  /** Start of the first line that has not been read completely. */
  private offset = 0;

  constructor(private readonly file: string) {}

  update(): void {
    let start: number;
    let added: Buffer;
    try {
      const { size } = statSync(this.file);
      if (size === this.size) return;
      if (size < this.size) this.reset(); // replaced by a shorter file
      start = Math.max(this.offset, size - MAX_READ_BYTES);
      added = Buffer.alloc(size - start);
      const fd = openSync(this.file, "r");
      try {
        added = added.subarray(0, readSync(fd, added, 0, added.length, start));
      } finally {
        closeSync(fd);
      }
      this.size = size;
    } catch {
      return; // no message yet, or locked for a moment
    }
    // Whole lines only: the last one may still be being written, and after a
    // jump towards the end the first one is cut off.
    const from = start > this.offset ? added.indexOf(0x0a) + 1 : 0;
    const to = added.lastIndexOf(0x0a) + 1;
    if (to <= from) return;
    this.offset = start + to;
    for (const line of added.toString("utf8", from, to).split("\n")) {
      const record = parseJson(line);
      if (record) this.apply(record);
    }
  }

  private reset(): void {
    this.details = {};
    this.ownerId = undefined;
    this.size = 0;
    this.offset = 0;
  }

  private apply(record: JsonRecord): void {
    if (record["isSidechain"] === true) return; // a subagent
    this.ownerId = text(record["ownerAccountUuid"]) ?? this.ownerId;
    this.details.permissionMode = text(record["permissionMode"]) ?? this.details.permissionMode;
    const branch = text(record["gitBranch"]);
    // "HEAD" stands for a detached checkout and for a folder without a repository.
    if (branch) this.details.branch = branch === "HEAD" ? undefined : branch;
    if (record["type"] === "user") this.applyMessage(record);
    if (record["type"] === "assistant") this.applyAnswer(object(record["message"]));
  }

  private applyMessage(record: JsonRecord): void {
    // Tool results and notifications are stored as user messages too.
    if (record["isMeta"] === true || object(record["origin"])?.["kind"] !== "human") return;
    const at = Date.parse(String(record["timestamp"]));
    if (Number.isNaN(at)) return;
    const platform = text(record["clientPlatform"]);
    let from: string | undefined;
    if (platform) from = PLATFORMS.get(platform) ?? platform;
    // Set on what arrives through Remote Control. Sessions in a terminal record
    // only this, not the platform.
    else if (record["queueSkipSlashCommands"] === true) from = "phone/browser";
    else if (record["promptSource"] === "typed") from = "this computer";
    this.details.lastMessage = { at, from };
  }

  private applyAnswer(message: JsonRecord | undefined): void {
    const model = text(message?.["model"]);
    if (!model || model === "<synthetic>") return; // an error shown as an answer
    this.details.model = model;
    const usage = object(message?.["usage"]);
    if (!usage) return;
    this.details.contextTokens = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
      .reduce((sum, key) => sum + (typeof usage[key] === "number" ? usage[key] : 0), 0);
  }
}

/**
 * Remote Control sessions bypass the router, so it cannot report them. Claude
 * Code keeps one file per running session, and `bridgeSessionId` in it marks a
 * connected one; the details come from the end of its transcript. Both formats
 * are undocumented (seen in 2.1.355): if they change, sessions or details are
 * missing from the dashboard, and nothing else happens.
 *
 * Call the returned function on every poll: it remembers how far it has read.
 */
export function createRemoteSessionReader(
  home: string = os.homedir(),
  isAlive: (pid: number) => boolean = isProcessAlive,
): () => RemoteControlSession[] {
  const sessionsDir = path.join(home, ".claude", "sessions");
  const loginFile = path.join(home, ".claude.json");
  let login: { version: string; id?: string; email?: string } | undefined;
  let transcripts = new Map<string, Transcript>();

  /** Email address of the claude.ai login, if it is the given account. */
  function emailOf(accountId: string): string | undefined {
    let version: string;
    try {
      const { mtimeMs, size } = statSync(loginFile);
      version = `${mtimeMs}:${size}`;
    } catch {
      return undefined;
    }
    if (login?.version !== version) {
      const account = object(readJson(loginFile)?.["oauthAccount"]);
      login = { version, id: text(account?.["accountUuid"]), email: text(account?.["emailAddress"]) };
    }
    return login.id === accountId ? login.email : undefined;
  }

  function readSession(file: string, open: Map<string, Transcript>): RemoteControlSession | undefined {
    const record = readJson(file);
    const pid = record?.["pid"];
    const bridge = text(record?.["bridgeSessionId"]);
    // A killed Claude Code leaves its file behind.
    if (!record || !bridge || typeof pid !== "number" || !Number.isInteger(pid) || !isAlive(pid)) return undefined;

    const cwd = text(record["cwd"]);
    const sessionId = record["sessionId"];
    let transcript: Transcript | undefined;
    if (cwd && typeof sessionId === "string" && ID.test(sessionId)) {
      const project = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      const transcriptFile = path.join(home, ".claude", "projects", project, `${sessionId}.jsonl`);
      transcript = transcripts.get(transcriptFile) ?? new Transcript(transcriptFile);
      transcript.update();
      open.set(transcriptFile, transcript);
    }
    const promptedAt = record["promptedAt"];
    return {
      ...transcript?.details,
      // Known even when the message itself is too far back in the transcript.
      lastMessage: transcript?.details.lastMessage
        ?? (typeof promptedAt === "number" ? { at: promptedAt } : undefined),
      pid,
      // A derived name is the folder plus a random suffix.
      name: record["nameSource"] === "derived" ? undefined : text(record["name"]),
      cwd,
      folder: cwd && (path.basename(cwd) || cwd),
      status: text(record["status"]),
      startedAt: typeof record["startedAt"] === "number" ? record["startedAt"] : undefined,
      url: ID.test(bridge) ? `https://claude.ai/code/${bridge}` : undefined,
      account: transcript?.ownerId ? emailOf(transcript.ownerId) : undefined,
    };
  }

  return () => {
    let files: string[];
    try {
      files = readdirSync(sessionsDir).filter(name => name.endsWith(".json"));
    } catch {
      return [];
    }
    const open = new Map<string, Transcript>();
    const sessions = files
      .map(name => readSession(path.join(sessionsDir, name), open))
      .filter(session => session !== undefined)
      .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
    transcripts = open; // forgets sessions that have ended
    return sessions;
  };
}
