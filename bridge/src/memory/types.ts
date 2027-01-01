import type { Project } from "./project.js";

export type Scope = "personal" | "agent" | "project" | "session" | "shared";
export const SCOPES: readonly Scope[] = ["personal", "agent", "project", "session", "shared"];
export const TYPES = ["preference", "decision", "solution", "failure", "environment", "progress", "howto", "fact", "event"] as const;
export type MemoryKind = (typeof TYPES)[number];

/** One entry of an agent's own memory, read from that agent's files and never written back. */
export interface NativeMemory {
  /** Stable within its provider: a relative path, plus a section where one file holds several. */
  locator: string;
  title: string;
  body: string;
  /** `memory`: what the agent chose to remember. `summary`: written by the agent's own background job. */
  form: "memory" | "summary" | "profile";
  scope: "global" | "project" | "agent";
  /** The working directory it applies to, where the agent recorded one. */
  cwd?: string;
  type?: string;
  file: string;
  /** The conversation it came from, as the agent's own session id. */
  session?: string;
  created?: number;
  updated: number;
}

/** A conversation file or database row that can be indexed. */
export interface NativeConversation {
  backendId: string;
  file: string;
  size: number;
  mtime: number;
  /** Known before reading, e.g. from an index the agent keeps. */
  title?: string;
  cwd?: string;
  archived?: boolean;
  parent?: string;
}

export interface TranscriptDoc {
  seq: number;
  role: "user" | "assistant" | "tool" | "summary";
  t: number;
  text: string;
}

export interface TranscriptInfo {
  title?: string;
  cwd?: string;
  branch?: string;
  remote?: string;
  parent?: string;
  created?: number;
}

/** Turns the lines of one transcript format into what a person could see. Keeps no hidden reasoning. */
export interface LineParser {
  /** `n` is the line number. Returns nothing for lines that are not part of the visible conversation. */
  line(raw: Buffer, n: number): TranscriptDoc[] | undefined;
  /** What the parser learned about the conversation so far. */
  info: TranscriptInfo;
  files?: string[];
  /** A message that may still be growing: where it began and, if `full`, its text so far. */
  open?(full?: boolean): { doc?: TranscriptDoc; since: number } | undefined;
}

export interface ProviderStatus {
  id: string;
  name: string;
  /** Agents in the bridge's configuration that use this memory. */
  agents: string[];
  installed: boolean;
  root?: string;
  capabilities: { memory: boolean; conversations: boolean; summaries: boolean };
  /** What this provider deliberately leaves out, for the user to see. */
  notes?: string;
  error?: string;
  entries?: number;
  conversations?: number;
  checkedAt?: number;
  custom?: boolean;
}

/**
 * Reads one agent's native memory and history. Adapters never write, never start the agent,
 * and report what they cannot do rather than guessing.
 */
export interface MemoryProvider {
  readonly id: string;
  readonly name: string;
  readonly agents: string[];
  readonly notes?: string;
  readonly custom?: boolean;
  root(): string | undefined;
  installed(): boolean;
  readonly capabilities: { memory: boolean; conversations: boolean; summaries: boolean };
  /** Cheap fingerprint of the memory files; the entries are read again only when it changes. */
  signature?(): Promise<string>;
  memories?(): Promise<NativeMemory[]>;
  /** Newest first. */
  conversations?(): Promise<NativeConversation[]>;
  parser?(c: NativeConversation): LineParser;
  /** For histories that are not line files, e.g. a database. Reads messages after `after`. */
  read?(c: NativeConversation, after: number): Promise<{ docs: TranscriptDoc[]; info: TranscriptInfo; next: number; reset?: boolean; files?: string[] }>;
}

export interface Hit {
  /** `mem_…`, `nat:…` or `conv:…#seq`, prefixed with `<bridgeId>/` when it is on another computer. */
  ref: string;
  kind: "memory" | "native_memory" | "conversation";
  title: string;
  excerpt: string;
  score: number;
  agent: string;
  provider?: string;
  project?: string;
  projectKey?: string;
  scope?: string;
  type?: string;
  form?: string;
  sessionId?: string;
  updated: number;
  created?: number;
  bridgeId?: string;
  bridge?: string;
  /** Other places in the same conversation that match. */
  more?: { ref: string; role: string; excerpt: string; at: number }[];
  archived?: boolean;
  revision?: number;
  status?: string;
  cached?: boolean;
  branch?: string;
  /** Set when permissions allow the summary but not the text. */
  summaryOnly?: boolean;
}

export type { Project };
