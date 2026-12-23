// The types of graft-sdk's public API, written by hand: there is no build step. test/types.test.js checks them
// against the running code. They use no types from Node or the DOM, so they work in any project.

type MaybePromise<T> = T | Promise<T>;

/** A field's type, as Graft checks it. "?" marks an optional field. */
export type FieldType = "string" | "number" | "boolean" | "object" | "array" | "any"
  | "string?" | "number?" | "boolean?" | "object?" | "array?" | "any?";

/** Field name -> its type, like `{ title: "string", count: "number?" }`. */
export type Shape = Record<string, FieldType>;

type FieldValue<T> = T extends "string" ? string
  : T extends "number" ? number
  : T extends "boolean" ? boolean
  : T extends "object" ? Record<string, unknown>
  : T extends "array" ? unknown[]
  : unknown;

/** A JSON Schema (2020-12) of an object. Graft checks it, and refuses keywords it can't check when the surface is made. */
export interface JSONSchema {
  readonly type: "object";
  readonly properties: { readonly [field: string]: unknown };
  readonly required?: readonly string[];
  readonly [keyword: string]: unknown;
}

/** A schema from zod 4.2 or later, or another library with Standard Schema and Standard JSON Schema. */
export interface StandardSchema {
  readonly "~standard": {
    readonly vendor: string;
    readonly validate: (value: unknown) => unknown;
    readonly types?: { readonly input: unknown; readonly output: unknown } | undefined;
  };
}

/** What `run` gets: a schema's output; for JSON Schema, an object to read yourself; for a shape, its checked fields. */
export type InputOf<S> = S extends { readonly "~standard": { readonly types?: infer T } } ? NonNullable<T> extends { readonly output: infer O } ? O : unknown
  : "properties" extends keyof S ? S["properties"] extends FieldType ? ShapeOf<S> : Record<string, unknown>
  : ShapeOf<S>;

/** What a shape lets through. Graft checks the fields themselves, not what is inside an object or an array. */
type ShapeOf<S> = string extends keyof S ? Record<string, unknown> : {
  [K in keyof S as S[K] extends `${string}?` ? never : K]: FieldValue<S[K]>;
} & {
  [K in keyof S as S[K] extends `${string}?` ? K : never]?: S[K] extends `${infer T}?` ? FieldValue<T> : never;
};

export type Effect = "read" | "write" | "destructive";

/** Who a capability runs for. `feature` and `featureId` are null when `graft try --call` calls it without a feature. */
export interface Caller {
  user: string;
  feature: string | null;
  featureId: string | null;
}

/** Something features may call. */
export interface Capability<S = Shape> {
  /** What it does, in a sentence. */
  does: string;
  /**
   * The same for the people who install features: a short sentence, like "Add tags to your bookmarks". Install
   * requests, approvals and the panel show it instead of `does`, which is written for agents. Default: `does`.
   */
  label?: string;
  /** The permission scope it needs. Default: the capability's name. */
  scope?: string;
  /** What a call does to the user's data. Default: "write". */
  effect?: Effect;
  /**
   * The fields it takes, as a shape, a JSON Schema, or a schema you already have, like zod's. Default: none. Write it
   * before `run`, so that `run`'s input gets its type from it.
   */
  input?: S & (Shape | JSONSchema | StandardSchema);
  /** What to use instead, and when this goes. Calls still work; GRAFT.md and the audit log say so. */
  deprecated?: string;
  /**
   * What a call that waits for the user's yes stands for, like the title behind an id: a short text, shown as yours
   * next to the exact input. If it fails or takes over 2 seconds, the approval is asked for without it.
   */
  explain?(input: InputOf<S>, who: Caller): MaybePromise<string | null | undefined>;
  /**
   * Do it, and return JSON-safe data. Throw a plain `new Error(message)` to send that message to the feature; any
   * other error is reported to the feature as an internal error and kept in the audit log.
   */
  run(input: InputOf<S>, who: Caller): unknown;
}

/** Something features may react to: what it means and its payload, in a sentence. `label` is for people, as in Capability. */
export type EventDefinition = string | { means: string; label?: string; deprecated?: string };

/** An action features may stop or change before you do it. */
export interface BeforeHook {
  /** What is about to happen, and its payload. */
  means: string;
  /** What a feature that listens may do, for the people who install it. Default: `means`. */
  label?: string;
  /** Default: "before.<action>". */
  scope?: string;
  /** The fields features may change. Default: none. */
  changes?: Shape;
  deprecated?: string;
}

/** A key users store with you, which you add to features' requests for one domain. Features never see it. */
export interface SecretDefinition {
  /** The one host it is sent to, like "api.github.com". It must be in `network` too. */
  domain: string;
  /** What it is, for the user storing it. */
  does: string;
  /** Default: "Authorization". */
  header?: string;
  /** Default: "Bearer " for Authorization, "" for other headers. */
  prefix?: string;
}

export interface Limits {
  /** Milliseconds. Default: 5000. */
  ms?: number;
  /** Default: 32. */
  memoryMB?: number;
  /** Capability calls. Default: 1000. */
  calls?: number;
}

/** Where users' secret values live. A Map works, and so does any async key-value store. */
export interface SecretStore {
  get(key: string): MaybePromise<string | null | undefined>;
  set(key: string, value: string): unknown;
  delete?(key: string): unknown;
}

/** Where installs, approvals and features' storage live. A Map works, and so does any async key-value store. */
export interface Store extends SecretStore {
  /**
   * Needed when several processes use one store: save `to` only if the saved text is still `from` (null: nothing is
   * saved), in one atomic step, and return whether it did.
   */
  swap?(key: string, from: string | null, to: string): MaybePromise<boolean>;
}

/** The parts of a fetch response Graft reads. */
export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly type: string;
  readonly headers: { forEach(callback: (value: string, name: string) => void): void };
  readonly body: { getReader(): any } | null;
}

/** What `devMode` returns: a fresh copy of your app on sample data. */
export interface DevSession {
  /** A new surface over the sample data. */
  surface: Surface;
  /** The sample user. */
  user: string;
  /** Steps of your own for `graft try`: `sync` becomes `--sync`. They return titled sections; `ok: false` marks a problem. */
  actions?: Record<string, { does: string; run(input: any): unknown }>;
  /** The sample data, shown after a run, as titled sections. */
  show?(): unknown;
  close?(): unknown;
}

/** Request headers, with names in lowercase. */
export type Headers = Record<string, string>;

/** Options a host may also set for Graft's own surface. */
interface SharedOptions {
  /** Your policy: may this user grant this scope? Asked at install and on every call. Only `true` allows. Default: yes. */
  canGrant?(user: string, scope: string): MaybePromise<boolean>;
  /** Called for every capability call. */
  audit?(entry: AuditEntry): unknown;
  /** For each run of a command or event handler. */
  limits?: Limits;
  /** Domains features may be granted, like "api.example.com" or "*.example.com". Default: none. */
  network?: readonly string[];
  /** Run scheduled events (every.hour, every.day, every.month). Default: false. */
  schedule?: boolean;
  /** Default: in memory, lost on restart. Call `restore()` at startup to run saved installs again. */
  store?: Store;
  /** Effects that need the user's yes for each call. Default: ["destructive"]. */
  approve?: readonly Effect[];
  /** Keys users store with you, by name. */
  secrets?: Record<string, SecretDefinition>;
  /** Apart from `store`. Default: in memory, lost on restart. */
  secretStore?: SecretStore;
  /** The fetch behind net.fetch, for example to go through a proxy. Default: the global one. */
  fetch?(url: string, init: any): Promise<FetchResponse>;
  /** The clock. Default: the system's. */
  now?(): Date;
  /** Each user's IANA time zone, like "Europe/Paris". Default: the zone the app runs in. */
  timeZone?: string | ((user: string) => MaybePromise<string | null | undefined>);
}

/** Graft's own surface on your app, where extensions check every install and receive the audit log. */
export interface ExtensionOptions extends SharedOptions {
  /** Who installs extensions. */
  user: string;
}

export interface SurfaceOptions<Inputs = Record<string, any>> extends SharedOptions {
  /** Your app's name. */
  name: string;
  /** One or two sentences about the app, for feature authors. */
  about?: string;
  /** Semver. Change the first number when you remove or narrow something. Default: "0.1.0". */
  version?: string;
  /** What features may call, by name, like "notes.list". */
  capabilities?: { [K in keyof Inputs]: Capability<Inputs[K]> };
  /** What features may react to, by name, like "note.saved". */
  events?: Record<string, EventDefinition>;
  /** Actions features may stop or change before you do them. Call `before()` first. */
  before?: Record<string, BeforeHook>;
  /** A fresh copy of your app on sample data, for `graft try`. */
  devMode?(): MaybePromise<DevSession>;
  extensions?: ExtensionOptions;
  /** For `serve`: the signed-in user's id for a request's headers, or nothing to refuse. Asked on every request. */
  authenticate?(headers: Headers): MaybePromise<string | { user: string; scopes?: readonly string[] } | null | undefined>;
}

/** One capability call, or an install, an install that an extension refused, an uninstall, or a user forgotten. */
export interface AuditEntry {
  at: string;
  user: string;
  feature: string | null;
  /** Null for a refused install. */
  featureId: string | null;
  /** "sha256:<hex>" of the feature's source. */
  featureHash: string | null;
  surfaceVersion: string | null;
  /** The capability called, or "graft.install", "graft.uninstall" or "graft.forget". */
  capability: string;
  ok: boolean;
  ms: number;
  deprecated?: true;
  error?: string;
  /** `error` is an internal one, and may hold a stack trace: keep it for admins. The feature was only told "internal error". */
  internal?: true;
  detail?: string;
  /** The id of the approval it used or waits for. */
  approval?: string;
  /** It didn't run: it waits for the user's yes. Without this, a call with `ok: false` failed. */
  waiting?: true;
  outcome?: "installed" | "refused" | "uninstalled" | "forgotten";
  origin?: string | null;
  grant?: string[];
  /** What each extension that checks installs answered. */
  checks?: { feature: string; ok: boolean; veto?: string; error?: string }[];
}

/** One call that needs a person's yes. */
export interface Approval {
  id: string;
  user: string;
  feature: string;
  featureId: string;
  featureHash: string;
  capability: string;
  /** What the capability does, for agents. */
  does: string;
  /** The same for the user: the capability's `label`, or its `does`. Show it with `input`. */
  label: string;
  /** Exactly what the call would do it with. */
  input: Record<string, unknown>;
  /** What `input` stands for, from the capability's `explain`: up to 300 characters, which may hold names other people chose. */
  explanation: string | null;
  /** The command that asked, to run again after a yes. Null for an event's, or over 10,000 characters. */
  run: { command: string; input: unknown } | null;
  status: "waiting" | "approved" | "denied";
  at: string;
  expiresAt: string;
}

/** An install an agent asked for through `serve`. Show the user its `markdown`. */
export interface InstallRequest {
  id: string;
  user: string;
  status: "waiting" | "denied";
  at: string;
  name: string;
  file: string;
  hash: string;
  /** Exactly the scopes the feature uses. */
  grant: string[];
  needs: string[];
  commands: string[];
  events: string[];
  network: string[];
  secrets: string[];
  /** The agent's own words, or null. */
  why: string | null;
  source: string;
  surfaceVersion: string;
  /** The `graft try` arguments it passed with on the sample data, or null. */
  tried: string[] | null;
  /** The user's installed features of the same name, which saying yes replaces. */
  replaces: { id: string; hash: string; grant: string[] }[];
  markdown: string;
}

export interface InstallOptions {
  /** Who the feature acts for. */
  user: string;
  /** Scopes, "net:<domain>" and "secret:<name>". "*" is every scope of the surface, never network or secrets. */
  grant?: readonly string[];
  /** A stable name keeps the feature's storage across updates. */
  name?: string;
  /** Where the code came from, for your records. */
  origin?: string;
  limits?: Limits;
}

/** What one feature did with an event. */
export type Delivery = { feature: string; id: string } & ({ ok: true; result: unknown } | { ok: false; error: string });

/** What one feature did with a scheduled event. */
export type ScheduledDelivery = Delivery & { event: string };

/** What one feature answered in a before hook. */
export interface HookDelivery {
  feature: string;
  id: string;
  ok: boolean;
  veto?: string;
  changed?: true;
  error?: string;
}

/** Do the action only if `vetoed` is null, with this `payload`. */
export interface BeforeResult<P> {
  /**
   * The payload, with features' changes. Its fields are `unknown` because features may have written them: check
   * them as you would any input.
   */
  payload: { [K in keyof P]: unknown };
  vetoed: { feature: string; id: string; reason: string } | null;
  deliveries: HookDelivery[];
}

/** A command an installed feature offers, for your command palette or menu. */
export interface Command {
  feature: string;
  id: string;
  command: string;
  does: string | null;
  /** The fields to ask for, or null if the feature didn't say. */
  input: Shape | null;
  run(input?: object): Promise<unknown>;
}

/** The surface as JSON. Save each version's in contracts/ for `graft migrate`. */
export interface Contract {
  spec: string;
  name: string;
  about: string;
  version: string;
  capabilities: { name: string; does: string; label?: string; scope: string; input: Shape | { [keyword: string]: unknown }; effect: Effect; approval: boolean; deprecated?: string }[];
  events: { name: string; means: string; label?: string; deprecated?: string }[];
  before: { name: string; means: string; label?: string; scope: string; changes: Shape | null; deprecated?: string }[];
  builtins: { name: string; does: string; input: Shape }[];
  network: string[];
  secrets: { name: string; does: string; domain: string; header: string }[];
  limits: Required<Limits>;
  devMode: boolean;
}

/** An installed feature. */
export interface Feature {
  readonly id: string;
  readonly name: string;
  readonly user: string;
  /** "sha256:<hex>" of its source. */
  readonly hash: string;
  readonly origin: string | null;
  /** The surface version it was installed for, or moved to because it still fits. */
  readonly surfaceVersion: string;
  /** The scopes the user granted. */
  readonly grant: ReadonlySet<string>;
  readonly needs: readonly string[];
  /** Its commands' names. `surface.commands(user)` has their descriptions and inputs. */
  readonly commands: readonly string[];
  /** The events and before hooks it listens for. */
  readonly on: readonly string[];
  readonly network: readonly string[];
  readonly secrets: readonly string[];
  /** What it logged in this process, the last 100. */
  readonly logs: readonly { at: string; level: string; text: string }[];
  readonly stats: { readonly installedAt: string; readonly runs: number; readonly failures: number; readonly lastRunAt: string | null; readonly byEntry: Readonly<Record<string, number>> };
  /** Run one of its commands. Rejects with a sentence that says what went wrong. */
  run(command: string, input?: object): Promise<unknown>;
  /** A proposal for the app's maintainers, as Markdown: what it does and touches, its real use, and its code. */
  giveBack(context?: { why?: string; request?: string }): string;
  /** Stop it and take it out of the store. */
  uninstall(): Promise<void>;
}

/** What `cause()` returns, to save with a queued job. */
export interface Cause {
  features: string[];
  scopes: string[] | null;
}

/** An open surface. Make one with `surface()`. */
export interface Surface {
  readonly name: string;
  readonly about: string;
  readonly version: string;
  readonly contract: Contract;
  /** Every scope its capabilities and before hooks use. */
  readonly scopes: string[];
  /** This process's last 1,000 audit entries, oldest first. Pass `audit` to keep them all. */
  readonly auditLog: readonly AuditEntry[];
  /** Graft's own surface on your app, or null without the `extensions` option. */
  readonly extensions: Surface | null;

  /** GRAFT.md: the whole contract, for people and coding agents. */
  describe(): string;

  /** What a feature is and asks for, for an install screen. Nothing is installed, and it can't call anything. */
  inspect(source: string): Promise<Inspection>;
  /** Install a feature for one user. With the `name` of one they have, it replaces that one and keeps its data. */
  install(source: string, options: InstallOptions): Promise<Feature>;
  /** Run saved installs again. Call it once at startup. One that can't run is kept, with the reason in `error`. */
  restore(): Promise<{ id: string; name: string | null; user: string; ok: boolean; error?: string }[]>;
  /** With several processes on one store: bring one user's features up to date before `commands` and `features`. */
  sync(user: string): Promise<void>;
  /** Uninstall a feature by id, running or not. Pass `user`, the person asking, when the id comes from their request. What it saved is deleted too. */
  uninstall(id: string, options?: { user?: string }): Promise<void>;
  /**
   * Delete everything Graft keeps for a user who leaves: features, what they saved, requests, approvals, secrets. End
   * their sessions first. What your `audit` callback saved is yours to delete.
   */
  forget(user: string): Promise<void>;
  /** A user's running features, oldest first. */
  features(user: string): Feature[];
  /** A user's installed features that aren't running, and why: what `restore` couldn't start. */
  kept(user: string): Promise<{ id: string; name: string | null; error: string }[]>;
  /** Every command a user has, for your command palette or menu. */
  commands(user: string): Command[];

  /**
   * What led to the work being done now, as plain JSON, or null if a person or the app itself did. Save it with each
   * job you queue, so that features aren't told of what they caused through a queue either.
   */
  cause(): Cause | null;
  /** Do a queued job as part of what led to it: `cause` is what `cause()` gave when it was queued. */
  causedBy<T>(cause: Cause | null | undefined, fn: () => T | Promise<T>): Promise<T>;

  /** Tell one user's features that something happened, except those whose own capability call led to it. */
  emit(event: string, payload: unknown, options: { user: string }): Promise<Delivery[]>;
  /** Ask one user's features before you do something they may stop or change. */
  before<P extends object>(action: string, payload: P, options: { user: string }): Promise<BeforeResult<P>>;
  /** Fire the scheduled events that are due. With `schedule: true` it runs every minute on its own. */
  tick(now?: Date): Promise<ScheduledDelivery[]>;

  /** Calls waiting for a person's answer, and answers not used yet. Default: everyone's. */
  approvals(user?: string): Promise<Approval[]>;
  /** Let one waiting call through, once. Pass `user`, the person answering, when the id comes from their request. */
  approve(id: string, options?: { user?: string }): Promise<Approval>;
  /** Refuse one waiting call. Takes `user` as `approve` does. */
  deny(id: string, options?: { user?: string }): Promise<Approval>;

  /** Installs agents asked for through `serve`. Default: everyone's. */
  installRequests(user?: string): Promise<InstallRequest[]>;
  /** Install exactly what the request showed. Pass `user`, the person answering, when the id comes from their request. */
  approveInstall(id: string, options?: { user?: string }): Promise<Feature>;
  /** Refuse one install request. Takes `user` as `approveInstall` does. */
  denyInstall(id: string, options?: { user?: string }): Promise<void>;

  /** Store, replace or (with null) remove a user's value for one of the surface's secrets. */
  setSecret(user: string, name: string, value: string | null): Promise<void>;
  /** The surface's secrets, and whether a user has stored each. Never the values. */
  secrets(user: string): Promise<{ name: string; does: string; domain: string; stored: boolean }[]>;

  /** Wait until extensions have been sent every audit entry so far. Call it before the app stops. */
  flush(): Promise<void>;
  /** Stop the scheduler. */
  close(): void;
}

/** What a feature is and asks for. All of it but `scope`, `means`, `effect` and `approval` is the feature's own words. */
export interface Inspection {
  name: string;
  /** "sha256:<hex>" of the source. */
  hash: string;
  commands: { name: string; does: string | null; input: { [field: string]: string } | null }[];
  events: string[];
  /** Every scope it needs, and what that lets it do. One scope may be here more than once. */
  asks: { scope: string; means: string; effect?: Effect; approval?: boolean }[];
}

export interface EndpointOptions {
  /** The path of your graft.dev.js, or a surface with `devMode`. */
  dev: string | Surface;
  /** With a surface as `dev`: the contracts of earlier versions, for `graft migrate`. */
  contracts?(): MaybePromise<Contract[]>;
  /** Told of each new install request. */
  onRequest?(request: InstallRequest): unknown;
  /** The longest a developer-mode call may take, in milliseconds. Default: 60,000. */
  devMs?: number;
}

type Body = string | Uint8Array | ArrayBuffer;

export interface EndpointRequest {
  method?: string;
  /** Node's request headers, a Fetch API `Headers`, or a plain object. */
  headers: { readonly [name: string]: string | readonly string[] | undefined } | { entries(): Iterable<[string, string]> };
  /** The body as it was sent, before any JSON parser, or a function that reads it: null if it is over `max` bytes. */
  body?: Body | null | ((max: number) => MaybePromise<Body | null>);
  /** An AbortSignal that says the caller hung up. */
  signal?: { readonly aborted: boolean; addEventListener(type: "abort", listener: () => void): void; removeEventListener(type: "abort", listener: () => void): void };
}

export interface EndpointResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Open a surface on your app: what features may call, and what they may react to.
 *
 * @example
 * const notes = surface({
 *   name: "Notes",
 *   capabilities: {
 *     "notes.search": {
 *       does: "Search the user's notes.",
 *       effect: "read",
 *       input: { text: "string", limit: "number?" },
 *       run: ({ text, limit }, { user }) => db.search(user, text, limit),
 *     },
 *   },
 * });
 */
export function surface<const Inputs>(options: SurfaceOptions<Inputs>): Surface;

/** The platform's own `Response`, where its types are loaded. */
type WebResponse = typeof globalThis extends { Response: { prototype: infer R } } ? R : unknown;

export interface Endpoint {
  /** A web `Request`, as Next.js and Hono have. */
  (request: Omit<EndpointRequest, "body"> & { readonly bodyUsed: boolean; arrayBuffer(): Promise<ArrayBuffer> }): Promise<WebResponse>;
  /** Node's own request and response, as its `http` and Express have. It answers by itself, and never rejects. */
  (request: { method?: string | undefined; headers: { readonly [name: string]: string | readonly string[] | undefined }; on(event: "data", listener: (chunk: Uint8Array) => void): unknown }, response: { writeHead(status: number, headers: { [name: string]: string | number }): unknown; end(body: string): unknown }): Promise<void>;
  /** For any other server. */
  (request: EndpointRequest): Promise<EndpointResponse>;
}

/** A surface's MCP endpoint, to mount in your own web server, before anything that reads the body. Node only. */
export function endpoint(surface: Surface, options: EndpointOptions): Endpoint;

export interface PanelOptions {
  /** The signed-in user's id, from your app's own session, or nothing to refuse. Gets the request as your server has it. */
  user(request: any): MaybePromise<string | null | undefined | false>;
  /** A user's saved audit entries, any order. Default: what this process has seen. */
  log?(user: string): MaybePromise<readonly AuditEntry[]>;
  /** The address of your `endpoint()`, shown to people who want to connect an agent. */
  mcp?: string | null;
}

export interface Panel {
  /** A web `Request`, as Next.js and Hono have. */
  (request: Omit<EndpointRequest, "body"> & { readonly url: string; readonly bodyUsed: boolean; arrayBuffer(): Promise<ArrayBuffer> }): Promise<WebResponse>;
  /** Node's own request and response, as its `http` and Express have. It answers by itself, and never rejects. */
  (request: { method?: string | undefined; url?: string | undefined; headers: { readonly [name: string]: string | readonly string[] | undefined }; on(event: "data", listener: (chunk: Uint8Array) => void): unknown }, response: { writeHead(status: number, headers: { [name: string]: string | number }): unknown; end(body: string): unknown }): Promise<void>;
  /** For any other server. `user` gets this object. */
  (request: EndpointRequest & { url: string }): Promise<EndpointResponse>;
}

/** The screens for a user's features, to mount at one path, like /graft, for `<graft-panel src="/graft">`. Node only. */
export function panel(surface: Surface, options: PanelOptions): Panel;

/** Serve a surface to its users' agents over MCP, at /mcp. Node only. Put TLS in front of it. */
export function serve(surface: Surface, options: EndpointOptions & {
  /** Default: 8484; 0 for any free one. */
  port?: number;
  /** Default: "127.0.0.1". */
  listen?: string;
}): Promise<{ url: string; port: number; close(): Promise<void> }>;

/** The version of the Graft Protocol this SDK implements. */
export const SPEC: string;
