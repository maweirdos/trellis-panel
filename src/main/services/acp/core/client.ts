import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as AcpError from "./errors.ts";
import * as AcpProtocol from "./protocol.ts";
import * as AcpRpcs from "./rpc.ts";
import * as AcpSchema from "./compat.ts";
import * as V1 from "./schema-v1.ts";
import * as AcpSchemaV2 from "./_generated/schema.gen.ts";
import { AGENT_METHODS, CLIENT_METHODS } from "./_generated/meta.gen.ts";
import {
  callRpc,
  decodeExtNotificationRegistration,
  decodeExtRequestRegistration,
  isolateNotificationHandler,
  runHandler,
} from "./_internal/shared.ts";
import { makeChildStdio, makeTerminationError } from "./_internal/stdio.ts";
import { sessionUpdateIsReplay } from "./runtime-model.ts";

// ACP session notices postdate the pinned v2 alpha.3 schema, so they arrive as unknown updates.
const decodeNoticeUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionUpdate: Schema.Literal("notice"),
    severity: Schema.String,
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    _meta: Schema.optionalKey(
      Schema.NullOr(Schema.Record(Schema.String, Schema.Json)),
    ),
  }),
);

/**
 * crux note: `session/prompt` insertion and
 * turn completion are distinct facts. `onInsertion` runs once the agent has
 * acknowledged the prompt write; the returned Effect still settles only when
 * the session reaches idle or the prompt fails.
 */
export interface AcpPromptOptions {
  readonly onDispatch?: () => void;
  readonly onInsertion?: (response: AcpSchema.PromptResponse) => void;
  readonly acceptIdle?: (notification: AcpSchema.SessionNotification) => boolean;
}

export interface AcpClientOptions {
  readonly onIncomingRequest?: AcpProtocol.AcpPatchedProtocolOptions["onIncomingRequest"];
  readonly onTermination?: AcpProtocol.AcpPatchedProtocolOptions["onTermination"];
  readonly onOutgoingResponseFailure?: AcpProtocol.AcpPatchedProtocolOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpProtocol.AcpPatchedProtocolOptions["onOutgoingResponse"];
  readonly transformStdout?: (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ) => AcpProtocol.AcpStdio["stdin"];
  readonly transformSessionUpdate?: (
    notification: AcpSchema.SessionNotification,
  ) => AcpSchema.SessionNotification;
}

type AcpClientRaw = {
  /**
   * Inbound notifications. Unread ones are kept best-effort: the newest 32 whose
   * JSON lines fit in 16Mi characters, always including the latest. Ends with the
   * connection.
   */
  readonly notifications: Stream.Stream<AcpProtocol.AcpIncomingNotification>;
  readonly request: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<unknown, AcpError.AcpError>;
  readonly notify: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<void, AcpError.AcpError>;
};

export type AcpRequestHandler<Request, Response> =
  AcpProtocol.AcpRequestHandler<Request, Response>;

export class AcpClient extends Context.Service<
  AcpClient,
  {
    readonly raw: AcpClientRaw;
    readonly agent: {
      readonly initialize: (
        payload: AcpSchema.InitializeRequest,
        allowedVersions?: readonly AcpSchema.ProtocolVersion[],
      ) => Effect.Effect<AcpSchema.InitializeResponse, AcpError.AcpError>;
      readonly authenticate: (
        payload: AcpSchema.AuthenticateRequest,
      ) => Effect.Effect<AcpSchema.AuthenticateResponse, AcpError.AcpError>;
      readonly logout: (
        payload: AcpSchema.LogoutRequest,
      ) => Effect.Effect<AcpSchema.LogoutResponse, AcpError.AcpError>;
      readonly createSession: (
        payload: AcpSchema.NewSessionRequest,
      ) => Effect.Effect<AcpSchema.NewSessionResponse, AcpError.AcpError>;
      readonly listSessions: (
        payload: AcpSchema.ListSessionsRequest,
      ) => Effect.Effect<AcpSchema.ListSessionsResponse, AcpError.AcpError>;
      readonly forkSession: (
        payload: AcpSchema.ForkSessionRequest,
      ) => Effect.Effect<AcpSchema.ForkSessionResponse, AcpError.AcpError>;
      readonly resumeSession: (
        payload: AcpSchema.ResumeSessionRequest,
      ) => Effect.Effect<AcpSchema.ResumeSessionResponse, AcpError.AcpError>;
      readonly loadSession: (
        payload: AcpSchema.LoadSessionRequest,
      ) => Effect.Effect<AcpSchema.LoadSessionResponse, AcpError.AcpError>;
      readonly closeSession: (
        payload: AcpSchema.CloseSessionRequest,
      ) => Effect.Effect<AcpSchema.CloseSessionResponse, AcpError.AcpError>;
      readonly deleteSession: (
        payload: AcpSchema.DeleteSessionRequest,
      ) => Effect.Effect<AcpSchema.DeleteSessionResponse, AcpError.AcpError>;
      readonly listProviders: (
        payload: AcpSchema.ListProvidersRequest,
      ) => Effect.Effect<AcpSchema.ListProvidersResponse, AcpError.AcpError>;
      readonly setProvider: (
        payload: AcpSchema.SetProviderRequest,
      ) => Effect.Effect<AcpSchema.SetProviderResponse, AcpError.AcpError>;
      readonly disableProvider: (
        payload: AcpSchema.DisableProviderRequest,
      ) => Effect.Effect<AcpSchema.DisableProviderResponse, AcpError.AcpError>;
      readonly setSessionConfigOption: (
        payload: AcpSchema.SetSessionConfigOptionRequest,
      ) => Effect.Effect<
        AcpSchema.SetSessionConfigOptionResponse,
        AcpError.AcpError
      >;
      readonly prompt: (
        payload: AcpSchema.PromptRequest,
        options?: AcpPromptOptions,
      ) => Effect.Effect<AcpSchema.PromptResponse, AcpError.AcpError>;
      readonly cancel: (
        payload: AcpSchema.CancelNotification,
      ) => Effect.Effect<void, AcpError.AcpError>;
    };
    readonly handleRequestPermission: (
      handler: AcpRequestHandler<
        AcpSchema.RequestPermissionRequest,
        AcpSchema.RequestPermissionResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleElicitation: (
      handler: AcpRequestHandler<
        AcpSchema.CreateElicitationRequest,
        AcpSchema.CreateElicitationResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleMcpConnect: (
      handler: AcpRequestHandler<
        AcpSchema.ConnectMcpRequest,
        AcpSchema.ConnectMcpResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleMcpMessage: (
      handler: AcpRequestHandler<
        AcpSchema.MessageMcpRequest,
        AcpSchema.MessageMcpResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleMcpDisconnect: (
      handler: AcpRequestHandler<
        AcpSchema.DisconnectMcpRequest,
        AcpSchema.DisconnectMcpResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleMcpNotification: (
      handler: (
        notification: AcpSchema.MessageMcpNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleReadTextFile: (
      handler: AcpRequestHandler<
        AcpSchema.ReadTextFileRequest,
        AcpSchema.ReadTextFileResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleWriteTextFile: (
      handler: AcpRequestHandler<
        AcpSchema.WriteTextFileRequest,
        AcpSchema.WriteTextFileResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleCreateTerminal: (
      handler: AcpRequestHandler<
        AcpSchema.CreateTerminalRequest,
        AcpSchema.CreateTerminalResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalOutput: (
      handler: AcpRequestHandler<
        AcpSchema.TerminalOutputRequest,
        AcpSchema.TerminalOutputResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalWaitForExit: (
      handler: AcpRequestHandler<
        AcpSchema.WaitForTerminalExitRequest,
        AcpSchema.WaitForTerminalExitResponse
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalKill: (
      handler: AcpRequestHandler<
        AcpSchema.KillTerminalRequest,
        AcpSchema.KillTerminalResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleTerminalRelease: (
      handler: AcpRequestHandler<
        AcpSchema.ReleaseTerminalRequest,
        AcpSchema.ReleaseTerminalResponse | void
      >,
    ) => Effect.Effect<void>;
    readonly handleSessionUpdate: (
      handler: (
        notification: AcpSchema.SessionNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleElicitationComplete: (
      handler: (
        notification: AcpSchema.CompleteElicitationNotification,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownExtRequest: (
      handler: (
        method: string,
        params: unknown,
        context: AcpProtocol.AcpRequestContext,
      ) => Effect.Effect<unknown, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleUnknownExtNotification: (
      handler: (
        method: string,
        params: unknown,
      ) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
    readonly handleExtRequest: <A, I>(
      method: string,
      payload: Schema.Codec<A, I>,
      handler: AcpRequestHandler<A, unknown>,
    ) => Effect.Effect<void>;
    readonly handleExtNotification: <A, I>(
      method: string,
      payload: Schema.Codec<A, I>,
      handler: (payload: A) => Effect.Effect<void, AcpError.AcpError>,
    ) => Effect.Effect<void>;
  }
>()("effect-acp/client/AcpClient") {}

interface AcpCoreRequestHandlers {
  requestPermission?: AcpRequestHandler<
    AcpSchema.RequestPermissionRequest,
    AcpSchema.RequestPermissionResponse
  >;
  elicitation?: AcpRequestHandler<
    AcpSchema.CreateElicitationRequest,
    AcpSchema.CreateElicitationResponse
  >;
  mcpConnect?: AcpRequestHandler<
    AcpSchema.ConnectMcpRequest,
    AcpSchema.ConnectMcpResponse
  >;
  mcpMessage?: AcpRequestHandler<
    AcpSchema.MessageMcpRequest,
    AcpSchema.MessageMcpResponse
  >;
  mcpDisconnect?: AcpRequestHandler<
    AcpSchema.DisconnectMcpRequest,
    AcpSchema.DisconnectMcpResponse
  >;
  readTextFile?: AcpRequestHandler<
    AcpSchema.ReadTextFileRequest,
    AcpSchema.ReadTextFileResponse
  >;
  writeTextFile?: AcpRequestHandler<
    AcpSchema.WriteTextFileRequest,
    AcpSchema.WriteTextFileResponse | void
  >;
  createTerminal?: AcpRequestHandler<
    AcpSchema.CreateTerminalRequest,
    AcpSchema.CreateTerminalResponse
  >;
  terminalOutput?: AcpRequestHandler<
    AcpSchema.TerminalOutputRequest,
    AcpSchema.TerminalOutputResponse
  >;
  terminalWaitForExit?: AcpRequestHandler<
    AcpSchema.WaitForTerminalExitRequest,
    AcpSchema.WaitForTerminalExitResponse
  >;
  terminalKill?: AcpRequestHandler<
    AcpSchema.KillTerminalRequest,
    AcpSchema.KillTerminalResponse | void
  >;
  terminalRelease?: AcpRequestHandler<
    AcpSchema.ReleaseTerminalRequest,
    AcpSchema.ReleaseTerminalResponse | void
  >;
}

interface AcpNotificationHandlers {
  readonly sessionUpdate: BufferedNotificationHandler<AcpSchema.SessionNotification>;
  readonly elicitationComplete: BufferedNotificationHandler<AcpSchema.CompleteElicitationNotification>;
}

interface BufferedNotificationHandler<A> {
  readonly handlers: Array<
    (notification: A) => Effect.Effect<void, AcpError.AcpError>
  >;
  readonly pending: Array<A>;
}

function normalizeContentBlock(
  content: AcpSchemaV2.ContentBlock,
): AcpSchema.ContentBlock {
  switch (content.type) {
    case "text":
    case "image":
    case "audio":
    case "resource_link":
    case "resource":
      return content as AcpSchema.ContentBlock;
    default:
      return { type: "_crux_unknown", originalType: content.type, raw: content };
  }
}

function normalizeToolCallContent(
  content: AcpSchemaV2.ToolCallContent,
): AcpSchema.ToolCallContent {
  if (content.type === "content") {
    const known = content as Extract<
      AcpSchemaV2.ToolCallContent,
      { readonly type: "content" }
    >;
    return { ...known, content: normalizeContentBlock(known.content) };
  }
  if (content.type === "terminal") {
    return content as Extract<
      AcpSchemaV2.ToolCallContent,
      { readonly type: "terminal" }
    >;
  }
  if (content.type !== "diff") {
    return { type: "_crux_unknown", originalType: content.type, raw: content };
  }

  return content as Extract<
    AcpSchemaV2.ToolCallContent,
    { readonly type: "diff" }
  >;
}

function normalizeToolCallUpdate(
  update: AcpSchemaV2.ToolCallUpdate,
): AcpSchema.ToolCallUpdate {
  return {
    toolCallId: update.toolCallId,
    ...(update.name === undefined ? {} : { name: update.name }),
    ...(update.title === undefined ? {} : { title: update.title }),
    ...(update.kind === undefined ? {} : { kind: update.kind }),
    ...(update.status === undefined ? {} : { status: update.status }),
    ...(update.content === undefined
      ? {}
      : {
          content:
            update.content === null
              ? null
              : update.content.map(normalizeToolCallContent),
        }),
    ...(update.locations === undefined ? {} : { locations: update.locations }),
    ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
    ...(update.rawOutput === undefined ? {} : { rawOutput: update.rawOutput }),
    ...(update._meta === undefined ? {} : { _meta: update._meta }),
  };
}

function normalizeConfigOption(
  option: AcpSchemaV2.SessionConfigOption,
): AcpSchema.SessionConfigOption | undefined {
  if (option.type === "boolean") {
    const known = option as Extract<
      AcpSchemaV2.SessionConfigOption,
      { readonly type: "boolean" }
    >;
    return {
      type: "boolean",
      id: known.configId,
      name: known.name,
      currentValue: known.currentValue,
      ...(known.description === undefined
        ? {}
        : { description: known.description }),
      ...(known.category === undefined ? {} : { category: known.category }),
      ...(known._meta === undefined ? {} : { _meta: known._meta }),
    };
  }
  if (option.type === "select") {
    const known = option as Extract<
      AcpSchemaV2.SessionConfigOption,
      { readonly type: "select" }
    >;
    return {
      type: "select",
      id: known.configId,
      name: known.name,
      currentValue: known.currentValue,
      options: known.options,
      ...(known.description === undefined
        ? {}
        : { description: known.description }),
      ...(known.category === undefined ? {} : { category: known.category }),
      ...(known._meta === undefined ? {} : { _meta: known._meta }),
    };
  }
  return undefined;
}

function normalizeConfigOptions(
  options: ReadonlyArray<AcpSchemaV2.SessionConfigOption> | undefined,
): ReadonlyArray<AcpSchema.SessionConfigOption> | undefined {
  return options?.flatMap((option) => {
    const normalized = normalizeConfigOption(option);
    return normalized === undefined ? [] : [normalized];
  });
}

const isV2InitializeResponse = Schema.is(Schema.Struct({
  ...AcpSchemaV2.InitializeResponse.fields,
  protocolVersion: Schema.Literal(2),
  capabilities: AcpSchemaV2.AgentCapabilities,
  agentInfo: Schema.optionalKey(Schema.Never),
  agentCapabilities: Schema.optionalKey(Schema.Never),
}));
const isV1InitializeResponse = Schema.is(V1.InitializeResponse);
const isV1Prompt = Schema.is(V1.PromptRequest);
const isV2Prompt = Schema.is(AcpSchemaV2.PromptRequest);

function normalizeSessionUpdate(
  notification: AcpSchemaV2.UpdateSessionNotification,
): AcpSchema.SessionNotification {
  const update = notification.update;
  const base = {
    sessionId: notification.sessionId,
    ...(notification._meta === undefined ? {} : { _meta: notification._meta }),
  };

  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        {
          readonly sessionUpdate:
            | "user_message_chunk"
            | "agent_message_chunk"
            | "agent_thought_chunk";
        }
      >;
      const content = normalizeContentBlock(known.content);
      return { ...base, update: { ...known, content } };
    }
    case "user_message":
    case "agent_message":
    case "agent_thought": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        {
          readonly sessionUpdate:
            "user_message" | "agent_message" | "agent_thought";
        }
      >;
      const content = known.content;
      return {
        ...base,
        update: {
          ...known,
          ...(content === undefined
            ? {}
            : {
                content:
                  content === null
                    ? null
                    : (content as ReadonlyArray<AcpSchemaV2.ContentBlock>).map(
                        normalizeContentBlock,
                      ),
              }),
        },
      } as AcpSchema.SessionNotification;
    }
    case "tool_call_update": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        { readonly sessionUpdate: "tool_call_update" }
      >;
      return {
        ...base,
        update: {
          sessionUpdate: "tool_call_update",
          ...normalizeToolCallUpdate(known),
        },
      };
    }
    case "tool_call_content_chunk": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        { readonly sessionUpdate: "tool_call_content_chunk" }
      >;
      return {
        ...base,
        update: {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: known.toolCallId,
          content: normalizeToolCallContent(known.content),
          ...(known._meta === undefined ? {} : { _meta: known._meta }),
        },
      };
    }
    case "config_option_update": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        { readonly sessionUpdate: "config_option_update" }
      >;
      return {
        ...base,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: known.configOptions.flatMap((option) => {
            const normalized = normalizeConfigOption(option);
            return normalized === undefined ? [] : [normalized];
          }),
          ...(known._meta === undefined ? {} : { _meta: known._meta }),
        },
      };
    }
    case "state_update":
    case "terminal_update":
    case "terminal_output_chunk":
    case "plan_update":
    case "plan_removed":
    case "session_info_update":
    case "usage_update":
    case "compaction_update":
    case "compaction_summary_chunk":
      return { ...base, update } as AcpSchema.SessionNotification;
    case "available_commands_update": {
      const known = update as Extract<
        AcpSchemaV2.SessionUpdate,
        { readonly sessionUpdate: "available_commands_update" }
      >;
      return {
        ...base,
        update: {
          ...known,
          availableCommands: known.availableCommands.map((command) => ({
            ...command,
            ...(command.input?.type === "text"
              ? {
                  input: command.input as Extract<
                    AcpSchemaV2.AvailableCommandInput,
                    { readonly type: "text" }
                  >,
                }
              : { input: null }),
          })),
        },
      };
    }
    default: {
      const notice = decodeNoticeUpdate(update);
      if (Option.isSome(notice)) return { ...base, update: notice.value };
      return {
        ...base,
        update: {
          sessionUpdate: "_crux_unknown",
          originalSessionUpdate: update.sessionUpdate,
          raw: update,
        },
      };
    }
  }
}

function toV2McpServer(server: AcpSchema.McpServer): AcpSchemaV2.McpServer {
  if ("type" in server) return server;
  return {
    type: "stdio",
    name: server.name,
    command: server.command,
    ...(server.args === undefined ? {} : { args: server.args }),
    ...(server.env === undefined ? {} : { env: server.env }),
    ...(server._meta === undefined ? {} : { _meta: server._meta }),
  };
}

function toV1McpServer(server: AcpSchema.McpServer) {
  if (!("type" in server) || server.type === "stdio") {
    return {
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      env: server.env ?? [],
      _meta: server._meta,
    };
  }
  if (server.type === "http" || server.type === "sse") return { ...server, headers: server.headers ?? [] };
  return server;
}

function toV2ResumeRequest(
  request: AcpSchema.ResumeSessionRequest,
  replayFrom?: AcpSchemaV2.ReplayFrom,
): AcpSchemaV2.ResumeSessionRequest {
  const { mcpServers, ...rest } = request;
  return {
    ...rest,
    ...(mcpServers === undefined
      ? {}
      : { mcpServers: mcpServers.map(toV2McpServer) }),
    ...(replayFrom === undefined ? {} : { replayFrom }),
  };
}

function toV2ForkRequest(
  request: AcpSchema.ForkSessionRequest,
): AcpSchemaV2.ForkSessionRequest {
  const { mcpServers, ...rest } = request;
  return {
    ...rest,
    ...(mcpServers === undefined
      ? {}
      : { mcpServers: mcpServers.map(toV2McpServer) }),
  };
}

function normalizeV1InitializeResponse(response: V1.InitializeResponse): AcpSchema.InitializeResponse {
  const capabilities = response.agentCapabilities;
  const session = capabilities?.sessionCapabilities;
  const prompt = capabilities?.promptCapabilities;
  const mcp = capabilities?.mcpCapabilities;
  return {
    protocolVersion: 1,
    info: response.agentInfo ?? { name: "", version: "" },
    v1Capabilities: capabilities,
    capabilities: {
      session: {
        ...(session?.delete == null ? {} : { delete: session.delete }),
        ...(session?.fork == null ? {} : { fork: session.fork }),
        ...(session?.additionalDirectories == null ? {} : { additionalDirectories: session.additionalDirectories }),
        ...(prompt === undefined ? {} : { prompt: {
          ...(prompt.image ? { image: {} } : {}),
          ...(prompt.audio ? { audio: {} } : {}),
          ...(prompt.embeddedContext ? { embeddedContext: {} } : {}),
        } }),
        ...(mcp === undefined ? {} : { mcp: {
          ...(mcp.http ? { http: {} } : {}),
          ...(mcp.acp ? { acp: {} } : {}),
        } }),
      },
      ...(capabilities?.providers == null ? {} : { providers: capabilities.providers }),
    },
    authMethods: response.authMethods?.map(({ id, ...method }) => method.type === "terminal"
      ? { ...method, methodId: id, env: Object.entries(method.env ?? {}).map(([name, value]) => ({ name, value })) }
      : { ...method, type: "agent" as const, methodId: id }),
    ...(response._meta === undefined ? {} : { _meta: response._meta }),
  };
}

function toInitializeRequest(
  request: AcpSchema.InitializeRequest,
  versions: readonly AcpSchema.ProtocolVersion[],
) {
  const info = request.clientInfo ?? { name: "crux", version: "unknown" };
  const capabilities = request.clientCapabilities ?? {};
  return {
    protocolVersion: request.protocolVersion,
    ...(versions.includes(2) ? { info, capabilities } : {}),
    ...(versions.includes(1) ? {
      clientInfo: info,
      clientCapabilities: {
        ...(capabilities.auth?.terminal == null ? {} : { auth: { terminal: true } }),
        ...(capabilities.elicitation == null ? {} : { elicitation: capabilities.elicitation }),
        ...(capabilities._meta === undefined ? {} : { _meta: capabilities._meta }),
      },
    } : {}),
    ...(request._meta === undefined ? {} : { _meta: request._meta }),
  };
}

function negotiate(
  response: unknown,
  requestedVersion: AcpSchema.ProtocolVersion,
  allowed: readonly AcpSchema.ProtocolVersion[],
): Effect.Effect<AcpSchema.InitializeResponse, AcpError.AcpInitializeError> {
  const version = typeof response === "object" && response !== null && "protocolVersion" in response
    ? response.protocolVersion : undefined;
  const returnedVersion = typeof version === "number" && Number.isInteger(version) ? version : null;
  const incompatible = returnedVersion !== null && !allowed.some((item) => item === returnedVersion);
  if (!incompatible && returnedVersion === 1 && isV1InitializeResponse(response)) {
    return Effect.succeed(normalizeV1InitializeResponse(response));
  }
  if (!incompatible && returnedVersion === 2 && isV2InitializeResponse(response)) {
    return Effect.succeed({ ...response, v1Capabilities: undefined });
  }
  return Effect.fail(new AcpError.AcpInitializeError({ requestedVersion, returnedVersion, incompatible }));
}

function normalizeV1SessionSetupResponse(response: typeof V1.LoadSessionResponse.Type): AcpSchema.LoadSessionResponse {
  return {
    ...(response.sessionId === undefined ? {} : { sessionId: response.sessionId }),
    ...(response.models == null ? {} : { models: response.models }),
    ...(response.modes == null ? {} : { modes: response.modes }),
    ...(response.configOptions == null ? {} : { configOptions: V1.normalizeConfigOptions(response.configOptions) }),
    ...(response._meta === undefined ? {} : { _meta: response._meta }),
  };
}

function checkResponseIdentity(method: string, sessionId: string, configId?: string) {
  return <Result extends { readonly sessionId?: string; readonly configId?: string }>(
    effect: Effect.Effect<Result, AcpError.AcpError>,
  ): Effect.Effect<Result, AcpError.AcpError> => effect.pipe(Effect.filterOrFail(
    (result) => (result.sessionId === undefined || result.sessionId === sessionId)
      && (result.configId === undefined || result.configId === configId),
    () => new AcpError.AcpProtocolParseError({ method, operation: "decode-wire-message", cause: "Response identity mismatch" }),
  ));
}

function normalizeV2SessionSetupResponse(
  response:
    | AcpSchemaV2.NewSessionResponse
    | AcpSchemaV2.ResumeSessionResponse
    | AcpSchemaV2.ForkSessionResponse,
) {
  const configOptions = normalizeConfigOptions(response.configOptions);
  return {
    ...("sessionId" in response ? { sessionId: response.sessionId } : {}),
    ...(configOptions === undefined ? {} : { configOptions }),
    ...(response._meta === undefined ? {} : { _meta: response._meta }),
  };
}

function normalizePermissionRequest(
  request: typeof AcpRpcs.V2PermissionRequest.Type | typeof V1.RequestPermissionRequest.Type,
  context: AcpProtocol.AcpRequestContext,
): AcpSchema.RequestPermissionRequest {
  if (request.toolCall !== undefined) {
    const toolCall = request.toolCall as AcpSchema.ToolCallUpdate;
    return {
      ...request,
      title: toolCall.title || toolCall.name || "工具调用需要权限",
      subject: { type: "tool_call", toolCall: request.toolCall as AcpSchemaV2.ToolCallUpdate },
      toolCall,
    };
  }
  const subject = request.subject;
  const toolCall =
    subject?.type === "tool_call" && "toolCall" in subject
      ? normalizeToolCallUpdate(subject.toolCall as AcpSchemaV2.ToolCallUpdate)
      : {
          toolCallId:
            subject?.type === "command" &&
            "toolCallId" in subject &&
            typeof subject.toolCallId === "string"
              ? subject.toolCallId
              : context.requestId,
          title: request.title,
          kind:
            subject?.type === "command"
              ? ("execute" as const)
              : ("other" as const),
        };
  return {
    sessionId: request.sessionId,
    title: request.title,
    ...(request.description === undefined
      ? {}
      : { description: request.description }),
    ...(subject === undefined ? {} : { subject }),
    toolCall,
    options: request.options,
    ...(request._meta === undefined ? {} : { _meta: request._meta }),
  };
}
const decodeMessageMcpNotification = Schema.decodeUnknownEffect(
  AcpSchemaV2.MessageMcpNotification,
);

export const make = Effect.fn("effect-acp/AcpClient.make")(function* (
  stdio: AcpProtocol.AcpStdio,
  options: AcpClientOptions = {},
  terminationError?: Effect.Effect<AcpError.AcpError>,
): Effect.fn.Return<AcpClient["Service"], never, Scope.Scope> {
  const coreHandlers: AcpCoreRequestHandlers = {};
  const notificationHandlers: AcpNotificationHandlers = {
    sessionUpdate: { handlers: [], pending: [] },
    elicitationComplete: { handlers: [], pending: [] },
  };
  const promptCompletions = new Map<
    string,
    {
      readonly deferred: Deferred.Deferred<AcpSchema.PromptResponse, AcpError.AcpError>;
      readonly permissionEnd: Deferred.Deferred<void>;
      readonly acceptIdle?: AcpPromptOptions["acceptIdle"];
    }
  >();
  const extRequestHandlers = new Map<
    string,
    AcpRequestHandler<unknown, unknown>
  >();
  const extNotificationHandlers = new Map<
    string,
    (params: unknown) => Effect.Effect<void, AcpError.AcpError>
  >();
  let unknownExtRequestHandler:
    | ((
        method: string,
        params: unknown,
        context: AcpProtocol.AcpRequestContext,
      ) => Effect.Effect<unknown, AcpError.AcpError>)
    | undefined;
  let unknownExtNotificationHandler:
    | ((
        method: string,
        params: unknown,
      ) => Effect.Effect<void, AcpError.AcpError>)
    | undefined;
  let negotiated: AcpSchema.InitializeResponse | undefined;
  let initializeStarted = false;
  const restoring = new Set<string>();
  let advertisedClientCapabilities:
    AcpSchema.InitializeRequest["clientCapabilities"] | undefined;

  const runNotificationHandlers = <A>(
    registration: BufferedNotificationHandler<A>,
    notification: A,
  ) =>
    Effect.forEach(
      registration.handlers,
      (handler) => isolateNotificationHandler(handler(notification)),
      { discard: true },
    );

  const flushBufferedNotifications = <A>(
    registration: BufferedNotificationHandler<A>,
  ) =>
    Effect.suspend(() => {
      if (
        registration.handlers.length === 0 ||
        registration.pending.length === 0
      ) {
        return Effect.void;
      }
      const pending = registration.pending.splice(
        0,
        registration.pending.length,
      );
      return Effect.forEach(
        pending,
        (notification) => runNotificationHandlers(registration, notification),
        {
          discard: true,
        },
      );
    });

  const dispatchNotification = (
    notification: AcpProtocol.AcpIncomingNotification,
  ) => {
    switch (notification._tag) {
      case "SessionUpdate": {
        const normalized = notification.params as AcpSchema.SessionNotification;
        const state = normalized.update;
        return Effect.suspend(() => {
          const completion = promptCompletions.get(normalized.sessionId);
          const completes = negotiated?.protocolVersion === 2 && !sessionUpdateIsReplay(normalized) &&
            state.sessionUpdate === "state_update" && state.state === "idle" &&
            completion !== undefined && !Deferred.isDoneUnsafe(completion.deferred) &&
            completion.acceptIdle?.(normalized) !== false;
          const registration = notificationHandlers.sessionUpdate;
          const deliver = registration.handlers.length === 0
            ? Effect.sync(() => { registration.pending.push(normalized); })
            : runNotificationHandlers(registration, normalized);
          if (!completes) return deliver;
          return deliver.pipe(
            Effect.andThen(Deferred.succeed(completion.permissionEnd, undefined)),
            Effect.andThen(Deferred.succeed(completion.deferred, {
              stopReason: state.stopReason ?? "end_turn",
              ...(state.usage === undefined ? {} : { usage: state.usage }),
              ...(state.error === undefined ? {} : { error: state.error }),
              ...(state._meta === undefined ? {} : { _meta: state._meta }),
            })),
            Effect.asVoid,
          );
        });
      }
      case "ElicitationComplete": {
        if (notificationHandlers.elicitationComplete.handlers.length === 0) {
          notificationHandlers.elicitationComplete.pending.push(
            notification.params,
          );
          return Effect.void;
        }
        return runNotificationHandlers(
          notificationHandlers.elicitationComplete,
          notification.params,
        );
      }
      case "ExtNotification": {
        const handler = extNotificationHandlers.get(notification.method);
        if (handler) {
          return handler(notification.params);
        }
        return unknownExtNotificationHandler
          ? unknownExtNotificationHandler(
              notification.method,
              notification.params,
            )
          : Effect.void;
      }
    }
  };

  const dispatchExtRequest = (
    method: string,
    params: unknown,
    context: AcpProtocol.AcpRequestContext,
  ) => {
    const handler = extRequestHandlers.get(method);
    if (handler) {
      return handler(params, context);
    }
    return unknownExtRequestHandler
      ? unknownExtRequestHandler(method, params, context)
      : Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
  };

  const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
    stdio: stdio,
    ...(terminationError ? { terminationError } : {}),
    serverRequestMethods: new Set(AcpRpcs.ClientRpcs.requests.keys()),
    protocolVersion: () => negotiated?.protocolVersion,
    ...(options.onIncomingRequest
      ? { onIncomingRequest: options.onIncomingRequest }
      : {}),
    onTermination: (error) =>
      Effect.all(
        [
          ...Array.from(promptCompletions.values(), ({ deferred }) =>
            Deferred.fail(deferred, error).pipe(Effect.asVoid),
          ),
          options.onTermination?.(error) ?? Effect.void,
        ],
        { discard: true },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            promptCompletions.clear();
          }),
        ),
      ),
    ...(options.onOutgoingResponseFailure
      ? { onOutgoingResponseFailure: options.onOutgoingResponseFailure }
      : {}),
    ...(options.onOutgoingResponse
      ? { onOutgoingResponse: options.onOutgoingResponse }
      : {}),
    normalizeV2SessionUpdate: normalizeSessionUpdate,
    transformSessionUpdate: (notification) => {
      const normalized = restoring.has(notification.sessionId)
        ? { ...notification, _meta: { ...notification._meta, isReplay: true } }
        : notification;
      return options.transformSessionUpdate?.(normalized) ?? normalized;
    },
    onNotification: dispatchNotification,
    onExtRequest: dispatchExtRequest,
  });

  yield* Effect.addFinalizer(() => Effect.forEach(
    promptCompletions.values(),
    ({ deferred }) => Deferred.fail(deferred, new AcpError.AcpInputStreamEndedError({})),
    { discard: true },
  ));

  const ordered = <Value>(run: (applied: Deferred.Deferred<void>) => Effect.Effect<Value, AcpError.AcpError>) =>
    Effect.gen(function* () {
      const applied = yield* Deferred.make<void>();
      return yield* run(applied).pipe(Effect.ensuring(Deferred.succeed(applied, undefined)));
    });

  const request = <Value, Encoded>(
    method: string,
    params: unknown,
    schema: Schema.Codec<Value, Encoded>,
    applied?: Deferred.Deferred<void>,
  ): Effect.Effect<Value, AcpError.AcpError> => transport.request(method, params, applied).pipe(
    Effect.flatMap((response) => Schema.decodeUnknownEffect(schema)(response).pipe(
      Effect.mapError((error) => AcpError.AcpProtocolParseError.fromSchemaError("decode-wire-message", method, error)),
    )),
  );

  const createV1Session = (method: string, params: AcpSchema.NewSessionRequest | AcpSchema.ForkSessionRequest) =>
    ordered((applied) => request(method, {
      ...params, mcpServers: (params.mcpServers ?? []).map(toV1McpServer),
    }, V1.NewSessionResponse, applied).pipe(
      Effect.map((response) => ({ ...normalizeV1SessionSetupResponse(response), sessionId: response.sessionId })),
    ));

  const restoreSession = (method: string, params: AcpSchema.ResumeSessionRequest) =>
    ordered((applied) => Effect.gen(function* () {
      const { sessionId } = params;
      if (restoring.has(sessionId) || promptCompletions.has(sessionId)) {
        return yield* AcpError.AcpRequestError.invalidRequest("ACP session is already active");
      }
      const load = method === AcpRpcs.V1_AGENT_METHODS.session_load;
      const legacy = negotiated?.protocolVersion === 1;
      const v1Supported = load
        ? negotiated?.v1Capabilities?.loadSession === true
        : negotiated?.v1Capabilities?.sessionCapabilities?.resume != null;
      if (legacy ? !v1Supported || params.replayFrom != null : load || negotiated?.capabilities?.session == null) {
        return yield* AcpError.AcpRequestError.methodNotFound(method);
      }
      restoring.add(sessionId);
      const response: Effect.Effect<AcpSchema.LoadSessionResponse, AcpError.AcpError> = legacy
        ? request(method, {
            ...params, replayFrom: undefined, mcpServers: (params.mcpServers ?? []).map(toV1McpServer),
          }, V1.LoadSessionResponse, applied).pipe(Effect.map(normalizeV1SessionSetupResponse))
        : request(method, toV2ResumeRequest(params, params.replayFrom ?? undefined), AcpRpcs.ResumeSessionResponse, applied).pipe(
            Effect.map(normalizeV2SessionSetupResponse),
          );
      return yield* response.pipe(
        checkResponseIdentity(method, sessionId),
        Effect.tap(() => Effect.sync(() => { restoring.delete(sessionId); })),
      );
    }));

  const requestContext = (
    requestId: RpcMessage.RequestId,
    method: string,
  ): AcpProtocol.AcpRequestContext => ({
    requestId: AcpProtocol.acpRequestIdentity(requestId),
    method,
  });

  const layerClientHandler = AcpRpcs.ClientRpcs.toLayer(
    AcpRpcs.ClientRpcs.of({
      [CLIENT_METHODS.session_request_permission]: (payload, { requestId }) => {
        const prompt = promptCompletions.get(payload.sessionId);
        const cancelled = { outcome: { outcome: "cancelled" as const } };
        if (!prompt || Deferred.isDoneUnsafe(prompt.permissionEnd) || payload._meta?.isReplay === true) {
          return Effect.succeed(cancelled);
        }
        const context = requestContext(requestId, CLIENT_METHODS.session_request_permission);
        return runHandler(
          coreHandlers.requestPermission, normalizePermissionRequest(payload, context), context.method, context,
        ).pipe(
          Effect.raceFirst(Deferred.await(prompt.permissionEnd).pipe(Effect.as(cancelled))),
          Effect.map((response) => Deferred.isDoneUnsafe(prompt.permissionEnd) ? cancelled : response),
        );
      },
      [CLIENT_METHODS.elicitation_create]: (payload, { requestId }) =>
        Effect.succeed(payload).pipe(
          Effect.filterOrFail(
            (request) =>
              (request.mode === "form" || request.mode === "url") &&
              advertisedClientCapabilities !== undefined &&
              advertisedClientCapabilities.elicitation?.[request.mode] != null,
            (request) =>
              AcpError.AcpRequestError.invalidParams(
                `Elicitation mode '${request.mode}' was not advertised by the client.`,
              ).toProtocolError(),
          ),
          Effect.flatMap((request) =>
            runHandler(
              coreHandlers.elicitation,
              request,
              CLIENT_METHODS.elicitation_create,
              requestContext(requestId, CLIENT_METHODS.elicitation_create),
            ),
          ),
        ),
      [CLIENT_METHODS.mcp_connect]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpConnect,
          payload,
          CLIENT_METHODS.mcp_connect,
          requestContext(requestId, CLIENT_METHODS.mcp_connect),
        ),
      [CLIENT_METHODS.mcp_message]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpMessage,
          payload,
          CLIENT_METHODS.mcp_message,
          requestContext(requestId, CLIENT_METHODS.mcp_message),
        ),
      [CLIENT_METHODS.mcp_disconnect]: (payload, { requestId }) =>
        runHandler(
          coreHandlers.mcpDisconnect,
          payload,
          CLIENT_METHODS.mcp_disconnect,
          requestContext(requestId, CLIENT_METHODS.mcp_disconnect),
        ),
    }),
  );

  yield* RpcServer.make(AcpRpcs.ClientRpcs, {
    disableFatalDefects: true,
  }).pipe(
    // runHandler logs handler defects with their method. A reporter inherited
    // from the caller (a WebSocket request, say) would log them again.
    Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set()),
    Effect.provideService(RpcServer.Protocol, transport.serverProtocol),
    Effect.provide(layerClientHandler),
    Effect.forkScoped,
  );

  let nextRpcRequestId = AcpProtocol.RPC_REQUEST_ID_START;
  const rpc = yield* RpcClient.make(AcpRpcs.AgentRpcs, {
    generateRequestId: () => RpcMessage.RequestId(nextRpcRequestId++),
  }).pipe(Effect.provideService(RpcClient.Protocol, transport.clientProtocol));

  return AcpClient.of({
    raw: {
      notifications: transport.incoming,
      request: transport.request,
      notify: transport.notify,
    },
    agent: {
      initialize: (payload, allowedVersions = [2]) =>
        ordered((applied) => Effect.gen(function* () {
          const allowed = [...allowedVersions];
          if (initializeStarted || allowed.some((version) => version !== 1 && version !== 2) ||
            payload.protocolVersion !== Math.max(...allowed)) {
            return yield* AcpError.AcpRequestError.invalidRequest("Invalid ACP initialization or protocol policy");
          }
          initializeStarted = true;
          const wire = toInitializeRequest(payload, allowed);
          const response = yield* transport.request(AGENT_METHODS.initialize, wire, applied);
          negotiated = yield* negotiate(response, payload.protocolVersion, allowed);
          advertisedClientCapabilities = payload.clientCapabilities ?? {};
          return negotiated;
        })),
      authenticate: (payload) =>
        negotiated?.protocolVersion === 1
          ? request(AcpRpcs.V1_AGENT_METHODS.authenticate, payload, AcpSchemaV2.LoginAuthResponse)
          : callRpc(AGENT_METHODS.auth_login, rpc[AGENT_METHODS.auth_login](payload)),
      logout: (payload) =>
        negotiated?.protocolVersion === 1
          ? request(AcpRpcs.V1_AGENT_METHODS.logout, payload, AcpSchemaV2.LogoutAuthResponse)
          : callRpc(AGENT_METHODS.auth_logout, rpc[AGENT_METHODS.auth_logout](payload)),
      createSession: (payload) =>
        negotiated?.protocolVersion === 1
          ? createV1Session(AGENT_METHODS.session_new, payload)
          : callRpc(AGENT_METHODS.session_new, rpc[AGENT_METHODS.session_new]({
              ...payload, mcpServers: payload.mcpServers.map(toV2McpServer),
            })).pipe(Effect.map((response) => ({
              ...normalizeV2SessionSetupResponse(response), sessionId: response.sessionId,
            }))),
      listSessions: (payload) =>
        callRpc(
          AGENT_METHODS.session_list,
          rpc[AGENT_METHODS.session_list](payload),
        ).pipe(
          Effect.map((response) => response as AcpSchema.ListSessionsResponse),
        ),
      forkSession: (payload) =>
        negotiated?.protocolVersion === 1
          ? createV1Session(AGENT_METHODS.session_fork, payload)
          : callRpc(AGENT_METHODS.session_fork, rpc[AGENT_METHODS.session_fork](toV2ForkRequest(payload))).pipe(
              Effect.map((response) => ({ ...normalizeV2SessionSetupResponse(response), sessionId: response.sessionId })),
            ),
      resumeSession: (payload) => restoreSession(AGENT_METHODS.session_resume, payload),
      loadSession: (payload) => restoreSession(AcpRpcs.V1_AGENT_METHODS.session_load, payload),
      closeSession: (payload) =>
        callRpc(
          AGENT_METHODS.session_close,
          rpc[AGENT_METHODS.session_close](payload),
        ).pipe(
          Effect.map((response) => response as AcpSchema.CloseSessionResponse),
        ),
      deleteSession: (payload) =>
        Effect.suspend(() =>
          negotiated?.capabilities?.session?.delete != null
            ? callRpc(
                AGENT_METHODS.session_delete,
                rpc[AGENT_METHODS.session_delete](payload),
              )
            : Effect.fail(
                AcpError.AcpRequestError.methodNotFound(
                  AGENT_METHODS.session_delete,
                ),
              ),
        ),
      listProviders: (payload) =>
        callRpc(
          AGENT_METHODS.providers_list,
          rpc[AGENT_METHODS.providers_list](payload),
        ),
      setProvider: (payload) =>
        callRpc(
          AGENT_METHODS.providers_set,
          rpc[AGENT_METHODS.providers_set](payload),
        ),
      disableProvider: (payload) =>
        callRpc(
          AGENT_METHODS.providers_disable,
          rpc[AGENT_METHODS.providers_disable](payload),
        ),
      setSessionConfigOption: (payload) => {
        const method = AGENT_METHODS.session_set_config_option;
        const check = checkResponseIdentity(method, payload.sessionId, payload.configId);
        if (negotiated?.protocolVersion === 1) {
          return request(method, payload, V1.SetSessionConfigOptionResponse).pipe(
            check,
            Effect.map((response) => ({ ...response, configOptions: V1.normalizeConfigOptions(response.configOptions) })),
          );
        }
        return callRpc(method, rpc[method]({
          ...payload, type: "type" in payload && payload.type === "boolean" ? "boolean" : "id",
        })).pipe(
          check,
          Effect.map((response) => ({ ...response, configOptions: normalizeConfigOptions(response.configOptions) ?? [] })),
        );
      },
      prompt: (payload, options) =>
        Effect.gen(function* () {
          const method = AGENT_METHODS.session_prompt;
          const legacy = negotiated?.protocolVersion === 1;
          if (!negotiated || !(legacy ? isV1Prompt(payload) : isV2Prompt(payload))) {
            return yield* new AcpError.AcpProtocolParseError({ method, operation: "encode-message", cause: "Invalid prompt" });
          }
          const existing = promptCompletions.get(payload.sessionId);
          if (existing !== undefined || restoring.has(payload.sessionId)) {
            return yield* AcpError.AcpRequestError.internalError(
              `ACP session '${payload.sessionId}' already has an active prompt.`,
            );
          }
          const completion = yield* Deferred.make<
            AcpSchema.PromptResponse,
            AcpError.AcpError
          >();
          const permissionEnd = yield* Deferred.make<void>();
          const pending = { deferred: completion, permissionEnd, acceptIdle: options?.acceptIdle };
          promptCompletions.set(payload.sessionId, pending);
          const check = checkResponseIdentity(method, payload.sessionId);
          const result = legacy
            ? ordered((applied) => request(method, payload, V1.PromptResponse, applied).pipe(check))
            : callRpc(method, rpc[method](payload as AcpSchemaV2.PromptRequest)).pipe(
                check,
                Effect.flatMap((insertion) => {
                  options?.onInsertion?.(insertion as unknown as AcpSchema.PromptResponse);
                  return Deferred.await(completion).pipe(
                    Effect.map((finished) => ({ ...insertion, ...finished })),
                  );
                }),
              );
          return yield* Effect.sync(() => options?.onDispatch?.()).pipe(
            Effect.andThen(result),
            Effect.ensuring(Deferred.succeed(permissionEnd, undefined)),
            Effect.ensuring(
              Effect.sync(() => {
                if (promptCompletions.get(payload.sessionId) === pending) {
                  promptCompletions.delete(payload.sessionId);
                }
              }),
            ),
          );
        }),
      cancel: (payload) => Effect.gen(function* () {
        const prompt = promptCompletions.get(payload.sessionId);
        if (prompt) yield* Deferred.succeed(prompt.permissionEnd, undefined);
        yield* transport.notify(AGENT_METHODS.session_cancel, payload);
      }),
    },
    handleRequestPermission: Effect.fn("AcpClient.handleRequestPermission")(
      function (handler) {
        return Effect.suspend(() => {
          coreHandlers.requestPermission = handler;
          return Effect.void;
        });
      },
    ),
    handleElicitation: Effect.fn("AcpClient.handleElicitation")(
      function (handler) {
        return Effect.suspend(() => {
          coreHandlers.elicitation = handler;
          return Effect.void;
        });
      },
    ),
    handleMcpConnect: Effect.fn("AcpClient.handleMcpConnect")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.mcpConnect = handler;
        });
      },
    ),
    handleMcpMessage: Effect.fn("AcpClient.handleMcpMessage")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.mcpMessage = handler;
        });
      },
    ),
    handleMcpDisconnect: Effect.fn("AcpClient.handleMcpDisconnect")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.mcpDisconnect = handler;
        });
      },
    ),
    handleMcpNotification: Effect.fn("AcpClient.handleMcpNotification")(
      function (handler) {
        return Effect.sync(() => {
          extNotificationHandlers.set(CLIENT_METHODS.mcp_message, (params) =>
            decodeMessageMcpNotification(params).pipe(
              Effect.mapError(() => AcpError.AcpRequestError.invalidParams()),
              Effect.flatMap(handler),
            ),
          );
        });
      },
    ),
    handleReadTextFile: Effect.fn("AcpClient.handleReadTextFile")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.readTextFile = handler;
        });
      },
    ),
    handleWriteTextFile: Effect.fn("AcpClient.handleWriteTextFile")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.writeTextFile = handler;
        });
      },
    ),
    handleCreateTerminal: Effect.fn("AcpClient.handleCreateTerminal")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.createTerminal = handler;
        });
      },
    ),
    handleTerminalOutput: Effect.fn("AcpClient.handleTerminalOutput")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.terminalOutput = handler;
        });
      },
    ),
    handleTerminalWaitForExit: Effect.fn("AcpClient.handleTerminalWaitForExit")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.terminalWaitForExit = handler;
        });
      },
    ),
    handleTerminalKill: Effect.fn("AcpClient.handleTerminalKill")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.terminalKill = handler;
        });
      },
    ),
    handleTerminalRelease: Effect.fn("AcpClient.handleTerminalRelease")(
      function (handler) {
        return Effect.sync(() => {
          coreHandlers.terminalRelease = handler;
        });
      },
    ),
    handleSessionUpdate: Effect.fn("AcpClient.handleSessionUpdate")(
      function (handler) {
        return Effect.suspend(() => {
          notificationHandlers.sessionUpdate.handlers.push(handler);
          return flushBufferedNotifications(notificationHandlers.sessionUpdate);
        });
      },
    ),
    handleElicitationComplete: Effect.fn("AcpClient.handleElicitationComplete")(
      function (handler) {
        return Effect.suspend(() => {
          notificationHandlers.elicitationComplete.handlers.push(handler);
          return flushBufferedNotifications(
            notificationHandlers.elicitationComplete,
          );
        });
      },
    ),
    handleUnknownExtRequest: Effect.fn("AcpClient.handleUnknownExtRequest")(
      function (handler) {
        return Effect.suspend(() => {
          unknownExtRequestHandler = handler;
          return Effect.void;
        });
      },
    ),
    handleUnknownExtNotification: Effect.fn(
      "AcpClient.handleUnknownExtNotification",
    )(function (handler) {
      return Effect.suspend(() => {
        unknownExtNotificationHandler = handler;
        return Effect.void;
      });
    }),
    handleExtRequest: Effect.fn("AcpClient.handleExtRequest")(
      function (method, payload, handler) {
        return Effect.suspend(() => {
          extRequestHandlers.set(
            method,
            decodeExtRequestRegistration(method, payload, handler),
          );
          return Effect.void;
        });
      },
    ),
    handleExtNotification: Effect.fn("AcpClient.handleExtNotification")(
      function (method, payload, handler) {
        return Effect.suspend(() => {
          extNotificationHandlers.set(
            method,
            decodeExtNotificationRegistration(method, payload, handler),
          );
          return Effect.void;
        });
      },
    ),
  });
});

export const layerChildProcess = (
  handle: ChildProcessSpawner.ChildProcessHandle,
  options: AcpClientOptions = {},
): Layer.Layer<AcpClient> => {
  const stdio = {
    ...makeChildStdio(handle),
    stdin: options.transformStdout?.(handle.stdout) ?? handle.stdout,
  };
  const terminationError = makeTerminationError(handle);
  return Layer.effect(AcpClient, make(stdio, options, terminationError));
};
