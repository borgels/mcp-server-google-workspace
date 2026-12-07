import { z } from 'zod/v4';
import { UNTRUSTED_CONTENT_NOTE } from './google/annotations.js';
import { GoogleClient, GoogleTokenError, type GoogleClientOptions } from './google/client.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type InstancePolicy,
} from './google/policy.js';
import { ConfigError } from './config-env.js';
import { failureFrom, failureMetadata, formatUnknownError, redactDeep, SecretRedactor, type FailureMetadata } from './errors.js';
import { fixedOutputs, withheldResult } from './fallbacks.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import {
  auditRejectedCall,
  GOOGLE_WORKSPACE_TOOLS,
  executeTool,
  findTool,
  validateStartupConfig,
  type CallContext,
  type ToolDefinition,
  type UpstreamOperation,
} from './tools/google.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/google.ts.
 *
 * One instance per connected Google account. Several instances can run in
 * one process. Each instance uses only the credentials passed to
 * createGoogleGateway (the app's client id and secret and the account's
 * refresh token; never GOOGLE_WORKSPACE_CLIENT_ID, GOOGLE_WORKSPACE_CLIENT_SECRET
 * or GOOGLE_WORKSPACE_REFRESH_TOKEN from the environment) and redacts errors
 * with its own secrets only.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of GOOGLE_WORKSPACE_ENABLE_WRITES,
 * GOOGLE_WORKSPACE_DISABLED_TOOLS or GOOGLE_WORKSPACE_AUDIT_LOG,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 *
 * What no policy can turn on: a request outside the client's fixed list of
 * writes (src/google/client.ts, ALLOWED_WRITES). There is no DELETE, and no
 * tool that sends mail, shares a file or changes who owns it.
 */

export type { AuditSink, InstancePolicy } from './google/policy.js';

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
}

export interface GoogleGatewayOptions
  extends Omit<GoogleClientOptions, 'clientId' | 'clientSecret' | 'refreshToken' | 'credentialEnv'> {
  /** The app's OAuth client id. Required; never read from the environment. */
  clientId: string;
  /** The app's OAuth client secret. Required; a secret. */
  clientSecret: string;
  /** The refresh token the account's consent gave. Required; a secret. */
  refreshToken: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
}

/**
 * JSON Schema for a gateway tool, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(tool: ToolDefinition): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.inputSchema, {
    io: 'input',
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const googleGatewayTools: GatewayToolDefinition[] = GOOGLE_WORKSPACE_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `googleGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const googleToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  GOOGLE_WORKSPACE_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
  })),
);

type SecretName = 'clientSecret' | 'refreshToken';

function admittedSecret(options: GoogleGatewayOptions, name: SecretName): string {
  const value: unknown = (options as Partial<GoogleGatewayOptions> | undefined)?.[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createGoogleGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the secret; the refusal is a fixed text that holds no piece of it.
  if (!admitsKey(value.trim())) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

function requiredClientId(options: GoogleGatewayOptions): string {
  const value: unknown = (options as Partial<GoogleGatewayOptions> | undefined)?.clientId;
  // Not a secret, but sent in a form: printable ASCII without spaces.
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,300}$/.test(value.trim())) {
    throw new ConfigError('createGoogleGateway requires options.clientId. Embedded instances do not read credentials from the environment.');
  }
  return value.trim();
}

/** The given form of each secret option, admitted or not, so every error can be masked against it. */
function givenSecrets(options: GoogleGatewayOptions): string[] {
  const forms: string[] = [];
  for (const name of ['clientSecret', 'refreshToken'] as const) {
    const value: unknown = (options as Partial<GoogleGatewayOptions> | undefined)?.[name];
    if (typeof value === 'string' && value !== '') forms.push(value, value.trim());
  }
  return forms;
}

interface GoogleCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Create one gateway instance for one Google account. `clientId`,
 * `clientSecret` and `refreshToken` are required and are the only credentials
 * the instance uses; a missing value fails here.
 */
export function createGoogleGateway(options: GoogleGatewayOptions) {
  let firstSecret: string | undefined;
  const guard = new SecretRedactor();
  // What the host gave, admitted or not: every error is masked against it.
  const secrets = givenSecrets(options);
  const refusal = () => keyRefusedText(firstSecret ?? '');
  try {
    for (const form of secrets) guard.addSecret(form);
    // Admission of the secrets, before a redactor is built from them.
    const clientSecret = admittedSecret(options, 'clientSecret');
    firstSecret = clientSecret;
    const refreshToken = admittedSecret(options, 'refreshToken');
    if (refreshToken === clientSecret) throw new ConfigError(refusal());
    const credentials: GoogleCredentials = { clientId: requiredClientId(options), clientSecret, refreshToken };
    // Our own fixed texts, the tool list and a construction error are checked by piece (forRecords): none of them
    // holds text from a caller or from the system.
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of a secret.
    if (leaksSecret(fixedOutputs(), guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    const gateway = buildGateway(options, credentials);
    // The tool list leaves the gateway as it is: a secret that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard.forRecords)) {
      throw new ConfigError(refusal());
    }
    return gateway;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    // Redacted, then checked whole as the very last step: a message that still holds a piece of a secret becomes the
    // fixed refusal.
    let message = guard.forRecords.redact(raw);
    if (leaksSecret(message, guard.forRecords)) message = refusal();
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against every secret. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (leaksSecret(final, guard.forRecords)) {
      throw sealedError(new ConfigError(refusal()), ...secrets);
    }
    throw final;
  }
}

function buildGateway(options: GoogleGatewayOptions, credentials: GoogleCredentials) {
  const { policy: hostPolicy, clientId: _c, clientSecret: _s, refreshToken: _r, ...clientOptions } = options;
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, GOOGLE_WORKSPACE_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const client = new GoogleClient({
    ...clientOptions,
    ...credentials,
    credentialEnv: {},
    // A token Google gives later passes the same admission as the host's secrets: the corpus filter, and no piece
    // shared with the fixed fallbacks or the tool list, so the sink check's fallback never holds a piece of it.
    // Checked by piece (forRecords): these are our own fixed texts, not text from a caller or from the system.
    admitToken: token => {
      if (!admitsKey(token)) return false;
      const own = new SecretRedactor().addSecret(token).forRecords;
      return !leaksSecret(fixedOutputs(), own) && !leaksSecret(googleGatewayTools, own);
    },
  });
  const redactor: SecretRedactor = client.redactor;
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T): T => runInCallScope(policy ? { policy, redactor } : { redactor }, work);

  return {
    /** Tools enabled on this instance (the policy's or GOOGLE_WORKSPACE_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => googleGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      // Only a whole secret (as it is, URL-encoded or JSON-escaped) is matched here, never a piece of one: the
      // system's data is passed on as it came, and a text that only shares some characters with a secret is ordinary
      // data. Pieces are redacted in audit records only (SecretRedactor.forRecords).
      return underPolicy(() =>
        runCall(toolName, input, context).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that still holds a whole secret anywhere, outer fields included, is withheld whole.
          result => {
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              withFailureInForm(
                JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
              ),
            );
            return leaksSecret(final, redactor) ? withheldResult() : final;
          },
        ),
      );
    },
  };

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        const reason = `Unsupported Google gateway tool: ${redactor.redact(String(toolName)).slice(0, 100)}`;
        await auditRejectedCall(String(toolName), input, reason, context);
        return errorResult(redactor.redact(reason));
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined);
      const text = tool.returnsUpstreamContent ? `${tool.summary} ${UNTRUSTED_CONTENT_NOTE}` : tool.summary;
      return jsonResult(text, data);
    } catch (error) {
      return errorResult(formatUnknownError(error, redactor), failureOf(error));
    }
  }
}

/** The failure metadata of an error: an HTTP error from a Google API or from its token endpoint. */
function failureOf(error: unknown): GatewayFailure | undefined {
  return error instanceof GoogleTokenError ? failureFrom(error.status, error.requestId) : failureMetadata(error);
}

/** One gateway instance, as returned by createGoogleGateway. */
export type GoogleGateway = ReturnType<typeof createGoogleGateway>;

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, ...rest } = result;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const checked = failureFrom(failure.httpStatus, failure.requestId);
  return checked === undefined ? rest : { ...rest, failure: checked };
}
