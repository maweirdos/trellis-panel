import * as Schema from "effect/Schema";
import * as Shared from "./_generated/schema.gen.ts";
import * as Compat from "./compat.ts";

const meta = Shared.InitializeRequest.fields._meta;
const optionalString = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalBoolean = Schema.optionalKey(Schema.Boolean);
const marker = Schema.optionalKey(Schema.NullOr(Schema.Struct({ _meta: meta })));
const absent = Schema.optionalKey(Schema.Never);
const identifier = Schema.NonEmptyString.check(Schema.isPattern(/\S/));

const authMethod = {
  id: identifier,
  name: Schema.String,
  description: optionalString,
  methodId: absent,
  _meta: meta,
};

export const InitializeResponse = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  info: absent,
  capabilities: absent,
  agentInfo: Schema.optionalKey(Schema.NullOr(Shared.Implementation)),
  agentCapabilities: Schema.optionalKey(Schema.Struct({
    loadSession: optionalBoolean,
    promptCapabilities: Schema.optionalKey(Schema.Struct({
      image: optionalBoolean,
      audio: optionalBoolean,
      embeddedContext: optionalBoolean,
      _meta: meta,
    })),
    mcpCapabilities: Schema.optionalKey(Schema.Struct({
      http: optionalBoolean,
      sse: optionalBoolean,
      acp: optionalBoolean,
      _meta: meta,
    })),
    sessionCapabilities: Schema.optionalKey(Schema.Struct({
      list: marker,
      resume: marker,
      close: marker,
      delete: marker,
      fork: marker,
      additionalDirectories: marker,
      systemPrompt: Schema.optionalKey(Schema.NullOr(Schema.Struct({ mode: marker, _meta: meta }))),
      _meta: meta,
    })),
    auth: Schema.optionalKey(Schema.Struct({ logout: marker, _meta: meta })),
    providers: marker,
    _meta: meta,
  })),
  authMethods: Schema.optionalKey(Schema.Array(Schema.Union([
    Schema.Struct({ ...authMethod, type: Schema.optionalKey(Schema.Literal("agent")) }),
    Schema.Struct({
      ...authMethod,
      type: Schema.Literal("terminal"),
      args: Schema.optionalKey(Schema.Array(Schema.String)),
      env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ]))),
  _meta: meta,
});
export type InitializeResponse = typeof InitializeResponse.Type;

const selectGroup = Schema.Struct({
  group: identifier,
  groupId: absent,
  name: Schema.String,
  options: Schema.Array(Shared.SessionConfigSelectOption),
  _meta: meta,
});
const optionBase = {
  id: identifier,
  configId: absent,
  name: Schema.String,
  category: optionalString,
  description: optionalString,
  _meta: meta,
};
const configOptions = Schema.Array(Schema.Union([
  Schema.Struct({
    ...optionBase,
    type: Schema.Literal("select"),
    currentValue: Schema.String,
    options: Schema.Union([Schema.Array(Shared.SessionConfigSelectOption), Schema.Array(selectGroup)]),
  }),
  Schema.Struct({ ...optionBase, type: Schema.Literal("boolean"), currentValue: Schema.Boolean }),
]));

export function normalizeConfigOptions(options: typeof configOptions.Type): readonly Compat.SessionConfigOption[] {
  return options.map((option) => {
    if (option.type === "boolean") return option;
    const choices = option.options;
    return {
      ...option,
      options: choices.every((choice) => "group" in choice)
        ? choices.map(({ group, ...rest }) => ({ ...rest, groupId: group }))
        : choices.filter((choice) => "value" in choice),
    };
  });
}

export const SetSessionConfigOptionResponse = Schema.Struct({
  sessionId: Schema.optionalKey(identifier),
  configId: Schema.optionalKey(identifier),
  configOptions,
  _meta: meta,
});
export const LoadSessionResponse = Schema.Struct({
  sessionId: Schema.optionalKey(identifier),
  models: Schema.optionalKey(Schema.NullOr(Compat.SessionModelState)),
  modes: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    currentModeId: Schema.String,
    availableModes: Schema.Array(Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: optionalString,
      _meta: meta,
    })),
    _meta: meta,
  }))),
  configOptions: Schema.optionalKey(Schema.NullOr(configOptions)),
  _meta: meta,
});
export const NewSessionResponse = Schema.Struct({ ...LoadSessionResponse.fields, sessionId: identifier });

export const PromptResponse = Schema.Struct({
  sessionId: Schema.optionalKey(identifier),
  stopReason: Schema.Literals(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]),
  usage: Schema.optionalKey(Schema.NullOr(Shared.Usage)),
  error: absent,
  _meta: meta,
});

const content = Shared.ContentBlock.check(Schema.makeFilter((block) =>
  ["text", "image", "audio", "resource_link", "resource"].includes(block.type),
));
export const PromptRequest = Schema.Struct({
  sessionId: identifier,
  prompt: Schema.Array(content),
  _meta: meta,
});
const toolContent = Schema.Array(Schema.Union([
  Schema.Struct({ type: Schema.Literal("content"), content, _meta: meta }),
  Schema.Struct({
    type: Schema.Literal("diff"),
    path: Schema.String,
    oldText: optionalString,
    newText: Schema.String,
    _meta: meta,
  }),
  Schema.Struct({ type: Schema.Literal("terminal"), terminalId: identifier, _meta: meta }),
]));
const toolKind = Schema.Literals(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolStatus = Schema.Literals(["pending", "in_progress", "completed", "failed"]);
const locations = Schema.Array(Shared.ToolCallLocation);
const toolUpdate = Schema.Struct({
  ...Shared.ToolCallUpdate.fields,
  toolCallId: identifier,
  kind: Schema.optionalKey(Schema.NullOr(toolKind)),
  status: Schema.optionalKey(Schema.NullOr(toolStatus)),
  content: Schema.optionalKey(Schema.NullOr(toolContent)),
});

export const RequestPermissionRequest = Schema.Struct({
  sessionId: identifier,
  toolCall: toolUpdate,
  subject: absent,
  options: Schema.Array(Schema.Struct({
    ...Shared.PermissionOption.fields,
    optionId: identifier,
    kind: Schema.Literals(["allow_once", "allow_always", "reject_once", "reject_always"]),
  })).check(Schema.isMinLength(1)),
  _meta: meta,
});

const command = Schema.Struct({
  ...Shared.AvailableCommand.fields,
  input: Schema.optionalKey(Schema.NullOr(Schema.Struct({ hint: Schema.String, _meta: meta }))),
});
const update = Schema.Union([
  Schema.Struct({
    sessionUpdate: Schema.Literals(["agent_message_chunk", "agent_thought_chunk", "user_message_chunk"]),
    content,
    messageId: optionalString,
    _meta: meta,
  }),
  Schema.Struct({
    ...toolUpdate.fields,
    sessionUpdate: Schema.Literal("tool_call"),
    title: Schema.String,
    kind: Schema.optionalKey(toolKind),
    status: Schema.optionalKey(toolStatus),
    content: Schema.optionalKey(toolContent),
    locations: Schema.optionalKey(locations),
  }),
  Schema.Struct({ ...toolUpdate.fields, sessionUpdate: Schema.Literal("tool_call_update") }),
  Schema.Struct({ sessionUpdate: Schema.Literal("plan"), entries: Schema.Array(Shared.PlanEntry), _meta: meta }),
  Schema.Struct({ sessionUpdate: Schema.Literal("plan_update"), ...Shared.PlanUpdate.fields }),
  Schema.Struct({ sessionUpdate: Schema.Literal("plan_removed"), ...Shared.PlanRemoved.fields }),
  Schema.Struct({ sessionUpdate: Schema.Literal("current_mode_update"), currentModeId: Schema.String, _meta: meta }),
  Schema.Struct({ sessionUpdate: Schema.Literal("config_option_update"), configOptions, _meta: meta }),
  Schema.Struct({ sessionUpdate: Schema.Literal("available_commands_update"), availableCommands: Schema.Array(command), _meta: meta }),
  Schema.Struct({ sessionUpdate: Schema.Literal("session_info_update"), ...Shared.SessionInfoUpdate.fields }),
  Schema.Struct({ sessionUpdate: Schema.Literal("usage_update"), ...Shared.UsageUpdate.fields }),
  Schema.Struct({ sessionUpdate: Schema.Literal("compaction_update"), ...Shared.CompactionUpdate.fields }),
  Schema.Struct({ sessionUpdate: Schema.Literal("compaction_summary_chunk"), ...Shared.CompactionSummaryChunk.fields }),
  Schema.Struct({
    sessionUpdate: Schema.Literal("notice"),
    severity: Schema.String,
    title: Schema.NonEmptyString,
    description: optionalString,
    _meta: meta,
  }),
]);
export const SessionNotification = Schema.Struct({ sessionId: identifier, update, _meta: meta });

export function normalizeSessionUpdate(notification: typeof SessionNotification.Type): Compat.SessionNotification {
  const { update } = notification;
  switch (update.sessionUpdate) {
    case "config_option_update":
      return { ...notification, update: { ...update, configOptions: normalizeConfigOptions(update.configOptions) } };
    case "available_commands_update":
      return {
        ...notification,
        update: {
          ...update,
          availableCommands: update.availableCommands.map(({ input, ...rest }) => ({
            ...rest,
            ...(input == null ? {} : { input: { type: "text" as const, ...input } }),
          })),
        },
      };
    case "tool_call":
    case "tool_call_update":
      if (update.name === null) {
        const { name: _name, ...rest } = update;
        return { ...notification, update: rest } as Compat.SessionNotification;
      }
  }
  return notification as Compat.SessionNotification;
}
