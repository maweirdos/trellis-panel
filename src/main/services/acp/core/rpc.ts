import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import * as AcpSchema from "./_generated/schema.gen.ts";
import * as V1 from "./schema-v1.ts";
import { AGENT_METHODS, CLIENT_METHODS } from "./_generated/meta.gen.ts";

export const V1_AGENT_METHODS = {
  authenticate: "authenticate",
  logout: "logout",
  session_load: "session/load",
} as const;

const LoginRpc = Rpc.make(AGENT_METHODS.auth_login, {
  payload: AcpSchema.LoginAuthRequest,
  success: AcpSchema.LoginAuthResponse,
  error: AcpSchema.Error,
});

const LogoutRpc = Rpc.make(AGENT_METHODS.auth_logout, {
  payload: AcpSchema.LogoutAuthRequest,
  success: AcpSchema.LogoutAuthResponse,
  error: AcpSchema.Error,
});

const NewSessionRpc = Rpc.make(AGENT_METHODS.session_new, {
  payload: AcpSchema.NewSessionRequest,
  success: Schema.Struct({ ...AcpSchema.NewSessionResponse.fields, sessionId: Schema.NonEmptyString }),
  error: AcpSchema.Error,
});

const ListSessionsRpc = Rpc.make(AGENT_METHODS.session_list, {
  payload: AcpSchema.ListSessionsRequest,
  success: AcpSchema.ListSessionsResponse,
  error: AcpSchema.Error,
});

const ForkSessionRpc = Rpc.make(AGENT_METHODS.session_fork, {
  payload: AcpSchema.ForkSessionRequest,
  success: AcpSchema.ForkSessionResponse,
  error: AcpSchema.Error,
});

export const ResumeSessionResponse = Schema.Struct({
  ...AcpSchema.ResumeSessionResponse.fields,
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
});

const CloseSessionRpc = Rpc.make(AGENT_METHODS.session_close, {
  payload: AcpSchema.CloseSessionRequest,
  success: AcpSchema.CloseSessionResponse,
  error: AcpSchema.Error,
});

const DeleteSessionRpc = Rpc.make(AGENT_METHODS.session_delete, {
  payload: AcpSchema.DeleteSessionRequest,
  success: AcpSchema.DeleteSessionResponse,
  error: AcpSchema.Error,
});

const ListProvidersRpc = Rpc.make(AGENT_METHODS.providers_list, {
  payload: AcpSchema.ListProvidersRequest,
  success: AcpSchema.ListProvidersResponse,
  error: AcpSchema.Error,
});

const SetProviderRpc = Rpc.make(AGENT_METHODS.providers_set, {
  payload: AcpSchema.SetProviderRequest,
  success: AcpSchema.SetProviderResponse,
  error: AcpSchema.Error,
});

const DisableProviderRpc = Rpc.make(AGENT_METHODS.providers_disable, {
  payload: AcpSchema.DisableProviderRequest,
  success: AcpSchema.DisableProviderResponse,
  error: AcpSchema.Error,
});

const PromptRpc = Rpc.make(AGENT_METHODS.session_prompt, {
  payload: AcpSchema.PromptRequest,
  success: Schema.Struct({
    ...AcpSchema.PromptResponse.fields,
    sessionId: Schema.optionalKey(Schema.NonEmptyString),
    stopReason: Schema.optionalKey(Schema.Never),
    error: Schema.optionalKey(Schema.Never),
    usage: Schema.optionalKey(Schema.Never),
  }),
  error: AcpSchema.Error,
});

const SetSessionConfigOptionRpc = Rpc.make(AGENT_METHODS.session_set_config_option, {
  payload: AcpSchema.SetSessionConfigOptionRequest,
  success: Schema.Struct({
    ...AcpSchema.SetSessionConfigOptionResponse.fields,
    sessionId: Schema.optionalKey(Schema.NonEmptyString),
    configId: Schema.optionalKey(Schema.NonEmptyString),
  }),
  error: AcpSchema.Error,
});

export const V2PermissionRequest = Schema.Struct({
  ...AcpSchema.RequestPermissionRequest.fields,
  toolCall: Schema.optionalKey(Schema.Never),
});

const RequestPermissionRpc = Rpc.make(CLIENT_METHODS.session_request_permission, {
  payload: Schema.Union([V2PermissionRequest, V1.RequestPermissionRequest]),
  success: AcpSchema.RequestPermissionResponse,
  error: AcpSchema.Error,
});

const ElicitationRpc = Rpc.make(CLIENT_METHODS.elicitation_create, {
  payload: AcpSchema.CreateElicitationRequest,
  success: AcpSchema.CreateElicitationResponse,
  error: AcpSchema.Error,
});

export const AgentRpcs = RpcGroup.make(
  LoginRpc,
  LogoutRpc,
  NewSessionRpc,
  ListSessionsRpc,
  ForkSessionRpc,
  CloseSessionRpc,
  DeleteSessionRpc,
  ListProvidersRpc,
  SetProviderRpc,
  DisableProviderRpc,
  PromptRpc,
  SetSessionConfigOptionRpc,
);

const ConnectMcpRpc = Rpc.make(CLIENT_METHODS.mcp_connect, {
  payload: AcpSchema.ConnectMcpRequest,
  success: AcpSchema.ConnectMcpResponse,
  error: AcpSchema.Error,
});

const MessageMcpRpc = Rpc.make(CLIENT_METHODS.mcp_message, {
  payload: AcpSchema.MessageMcpRequest,
  success: AcpSchema.MessageMcpResponse,
  error: AcpSchema.Error,
});

const DisconnectMcpRpc = Rpc.make(CLIENT_METHODS.mcp_disconnect, {
  payload: AcpSchema.DisconnectMcpRequest,
  success: AcpSchema.DisconnectMcpResponse,
  error: AcpSchema.Error,
});

export const ClientRpcs = RpcGroup.make(
  RequestPermissionRpc,
  ElicitationRpc,
  ConnectMcpRpc,
  MessageMcpRpc,
  DisconnectMcpRpc,
);
