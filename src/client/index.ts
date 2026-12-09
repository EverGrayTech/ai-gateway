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
