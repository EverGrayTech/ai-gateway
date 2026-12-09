/**
 * Browser-safe client for the gateway's `/auth` and `/ai` contract.
 *
 * Import it as `@evergraytech/ai-gateway/client`. It is independent of the package root entry
 * point, so importing it never pulls server modules into a browser bundle.
 */
export type {
  AiExecutionIntent,
  AiGatewayClientOptions,
  AiGatewayDebugEvent,
  AiGenerateRequest,
  AiGenerateResult,
  AiUsage,
  ByokExecutionIntent,
  ClientIdStorage,
  HostedExecutionIntent,
} from './types.js';
export {
  AiGatewayError,
  type AiGatewayErrorCategory,
  type AiGatewayErrorCode,
  AiGatewayNetworkError,
  type AiGatewayNetworkErrorReason,
} from './errors.js';
export { createMemoryStorage, DEFAULT_CLIENT_ID_STORAGE_KEY } from './identity.js';
export { type AiGatewayClient, type AiGatewayStream, createAiGatewayClient } from './client.js';
export {
  type AiConfigAuthRequest,
  type AiConfigAuthResult,
  type AiConfigHostedGateway,
  type AiConfigHostedGatewayOptions,
  type AiConfigInvokeRequest,
  type AiConfigInvokeResult,
  createAiConfigHostedGateway,
} from './ai-config.js';
