# Consumption Guide

This document is the canonical entrypoint for downstream developers integrating `@evergraytech/ai-gateway`.

## Purpose

`@evergraytech/ai-gateway` is the hosted execution layer for EverGray Tech AI-enabled applications. It authorizes requests, enforces gateway policy, forwards approved work to model providers, and returns standard or streaming responses through a single backend interface.

## Integration model

Client applications interact with the gateway in two steps:

1. Call `/auth` with:
   - `appId`
   - `clientId`
2. Receive a signed token and send it with `/ai` requests

All hosted requests must include application context and client identity context.

### Hosted request sequence

#### `POST /auth`

Request body:

```json
{
  "appId": "my-app",
  "clientId": "stable-anonymous-client-id"
}
```

Response body:

```json
{
  "token": "<signed-token>",
  "issuedAt": "2026-03-25T00:00:00.000Z",
  "expiresAt": "2026-03-25T00:15:00.000Z"
}
```

#### `POST /ai`

Headers:

- `Authorization: Bearer <signed-token>`

Request body:

```json
{
  "provider": "openai",
  "model": "gpt-4o-mini",
  "input": "hello world",
  "stream": false
}
```

`provider` may be omitted when client code already assumes the hosted default path. In that hosted-default case, `model` must also be omitted so callers cannot select a more expensive hosted model at gateway expense.

The hosted gateway currently supports approved models under these provider identifiers:

- `anthropic`
- `gemini`
- `openai`
- `openrouter`

The repository default remains `openrouter` with model `openai/gpt-4o-mini`. Other providers must be explicitly configured by the operator and remain subject to gateway allowlisting.

Non-streaming success response:

```json
{
  "provider": "openai",
  "model": "gpt-4o-mini",
  "output": "...",
  "usage": {
    "inputTokens": 3,
    "outputTokens": 12,
    "totalTokens": 15
  }
}
```

Streaming success responses are returned as `text/event-stream` and should be consumed incrementally.

## Required client responsibilities

### `appId`

- Every hosted request must include an `appId`
- `appId` identifies the consuming application for gateway enforcement and observability
- `appId` is not a standalone secret or user-authentication mechanism

### `clientId`

- Each client should generate and persist a stable `clientId`
- `clientId` improves abuse prevention and rate-limiting granularity
- `clientId` should be sent consistently across `/auth` and `/ai` interactions

## Auth flow

`/auth` issues a short-lived signed token used for hosted execution.

Clients should:

- request a token shortly before use
- treat the token as opaque authorization data
- refresh the token when it expires
- avoid logging or exposing tokens unnecessarily

Hosted bearer tokens are required for `/ai`. Missing, malformed, invalid, or expired tokens are rejected before provider execution begins.

## AI execution flow

`/ai` accepts a normalized request payload and supports two request shapes.

The gateway:

- validates request shape
- enforces request constraints
- the gateway validates provider/model selection against hosted gateway policy or explicit-BYOK provider/format rules as applicable
- executes the approved request against an upstream provider
- returns a standard or streaming response

The repository hosted default provider is `openrouter` and the default model is `openai/gpt-4o-mini`.

### Valid `/ai` request shapes

#### Hosted/default request
Headers:

- `Authorization: Bearer <signed-token>`

Request body:

```json
{
  "input": "hello world",
  "stream": false
}
```

Requirements:

- `provider` must be omitted
- `model` must be omitted
- `X-EG-AI-Provider-Credential` must be omitted
- the gateway applies the configured hosted default provider/model and hosted policy constraints

#### Explicit BYOK request
Headers:

- `X-EG-AI-Provider-Credential: <raw-provider-credential>`

Request body:

```json
{
  "provider": "openai",
  "model": "gpt-4o-mini",
  "input": "hello world",
  "stream": false
}
```

Requirements:

- `provider` must be present
- `model` must be present
- `X-EG-AI-Provider-Credential` must be present
- the gateway invokes the exact provider/model using the raw request-scoped credential, does not persist that credential server-side, and for explicit BYOK generally forwards format-valid model identifiers through to the upstream provider

All mixed or partial combinations are rejected as structured validation errors.

## Default hosted behavior

The default hosted path is designed to work with zero provider-key setup from the end user:

- client integrations may omit `provider` and `model` and rely on the hosted gateway defaults only when the BYOK credential header is also absent
- client integrations must not send partial hosted/BYOK combinations; mixed-shape requests are rejected
- the gateway applies its configured default provider/model plus its configured request-size and output-token bounds
- hosted execution remains constrained by the same signed-token, policy, identifier-normalization, and rate-limiting behavior used by all hosted requests

This is not a separate hosted-mode policy system. It is the bounded default use of the existing hosted gateway path.

For integrations using `@evergraytech/ai-config`:

- hosted execution should be the automatic default when no user provider key is configured
- bring-your-own-key execution should be selected explicitly when the user supplies their own provider credentials
- hosted and BYOK flows use the same gateway-mediated `/ai` surface and are distinguished solely by request shape

## Hosted path and explicit BYOK path

When the hosted gateway path is used:

- clients do not send provider API keys to the browser
- clients do not call upstream providers directly for hosted execution
- gateway policy determines what hosted models and providers may be used
- aggregator-backed providers such as `openrouter` remain governed by the same explicit hosted allowlists rather than exposing arbitrary upstream routing

When an explicit bring-your-own-key request is used:

- clients send the raw provider credential to the gateway in `X-EG-AI-Provider-Credential`
- the gateway invokes the exact requested supported provider and forwards the supplied format-valid model identifier using that request-scoped credential
- the gateway does not persist the raw provider credential server-side

## Failure behavior

Clients should expect hard rejections when requests are invalid or disallowed. Typical rejection categories include:

- missing or invalid hosted token for hosted/default requests
- expired token
- malformed request payload
- invalid hosted/BYOK request shape
- unsupported provider or model selection
- exceeded request limits
- rate-limit rejection

Client integrations should handle these responses explicitly and avoid assuming all failures are retryable.

### Retry guidance

- retry only when the failure class is plausibly transient, such as a safe upstream failure or an interrupted stream
- do not blind-retry validation, authentication, policy, or unsupported-model errors
- when rate limited, respect the server response and back off before retrying
- when tokens expire, obtain a fresh token through `/auth` before retrying `/ai`

## Streaming behavior

The gateway can return streaming responses for supported hosted executions. Client integrations should:

- consume streamed output incrementally
- handle interrupted streams safely
- preserve the same auth and request-validation flow used for non-streaming requests

Some serverless platforms buffer or restrict streaming behavior. The gateway contract supports streaming, but operators should validate incremental delivery in the target runtime before treating it as production-ready behavior.

## Security expectations

- Never embed hosted provider credentials in client applications
- Treat `X-EG-AI-Provider-Credential` as sensitive request data and avoid logging or persisting it in client or server observability sinks
- Treat all gateway responses as network data subject to validation in the client integration layer
- Avoid storing sensitive request payloads or tokens in insecure logs or analytics sinks

## Hosted path versus BYOK

Hosted path responsibilities:

- gateway issues and validates signed execution tokens
- gateway enforces policy, rate limiting, and hosted provider/model restrictions
- gateway keeps provider credentials server-side

BYOK responsibilities:

- client applications supply `provider`, `model`, and `X-EG-AI-Provider-Credential` to the gateway
- the gateway forwards the raw provider credential per request only and does not persist it
- the gateway executes the request against the selected supported provider through the same `/ai` surface

## Browser client

The package ships a browser-safe client as a separate entry point, `@evergraytech/ai-gateway/client`. It wraps the `/auth` and `/ai` contract described above so applications do not handle tokens, request shapes, or error parsing themselves.

The client entry point imports only the shared API contract and browser APIs (`fetch`, `ReadableStream`, `TextDecoder`, `AbortSignal`, `crypto`, and optionally `localStorage`). It does not import the package root, so server modules never enter a browser bundle that uses it. It runs in static-export deployments such as GitHub Pages.

### Creating a client

```ts
import { createAiGatewayClient } from '@evergraytech/ai-gateway/client';

const gateway = createAiGatewayClient({
  baseUrl: 'https://ai-gateway.example.com',
  appId: 'my-app',
});
```

Options:

| Option | Default | Purpose |
| --- | --- | --- |
| `baseUrl` | required | Absolute gateway URL; `/auth` and `/ai` are appended |
| `appId` | required | Consuming application identifier sent to `/auth` |
| `storage` | `localStorage`, or memory when unavailable | Persists the anonymous `clientId` (`getItem`/`setItem`) |
| `storageKey` | `evergray:ai-gateway:client-id` | Storage key for the `clientId` |
| `fetch` | global `fetch` | Injectable transport for tests and non-browser hosts |
| `tokenRefreshMarginMs` | `30000` | Refresh hosted tokens this long before expiry, capped at half the token lifetime |
| `onDebug` | none | Receives redacted debug events |

### Execution intents

Every call takes an explicit intent, and the client builds exactly one of the two valid `/ai` request shapes from it:

- `{ mode: 'hosted' }` sends a bearer token and omits `provider`, `model`, and the credential header
- `{ mode: 'byok', provider, model, credential }` sends `provider` and `model` in the body and the credential only in `X-EG-AI-Provider-Credential`, with no bearer token

Mixed or partial intents throw a `TypeError` before any network request.

```ts
const result = await gateway.generate({ intent: { mode: 'hosted' }, input: 'Summarize this.' });
result.output; // plus provider, model, and usage when reported

const controller = new AbortController();
const stream = await gateway.stream({
  intent: { mode: 'byok', provider: 'openai', model: 'gpt-4o-mini', credential: userKey },
  input: 'Write a haiku.',
  maxOutputTokens: 200,
  signal: controller.signal,
});
for await (const delta of stream) {
  render(delta);
}
stream.usage; // set after iteration when the gateway reports usage
```

`stream()` resolves once the gateway accepts the request, so gateway rejections reject the `stream()` call itself. Aborting the signal, or leaving the `for await` loop early, cancels the underlying response. An aborted call rejects with the signal's reason (an `AbortError` by default).

### Identity and tokens

- the client generates a random `clientId` on first use and persists it through `storage`; `getClientId()` returns it
- hosted tokens are cached in memory only, refreshed shortly before expiry, and requested once for concurrent callers
- a hosted call rejected with `token-invalid` is retried once after a forced refresh; `invalidateToken()` drops the cached token manually
- BYOK calls never call `/auth`

### Errors

Gateway rejections reject with `AiGatewayError`:

- `code`: one of `request-invalid`, `policy-rejected`, `token-invalid`, `rate-limited`, `upstream-provider-failed`, `internal-error`
- `gatewayCode`: the exact gateway code, which may be more specific (for example `request-invalid-shape`)
- `category`, `status`, `retryable`, `requestId`, `details`
- `retryAfterSeconds`: present for rate limits when the gateway reports it

Failures without a gateway response reject with `AiGatewayNetworkError` and a `reason`:

- `network`: no readable response; in browsers this includes CORS rejections, which look the same as offline or DNS failures
- `unexpected-response`: a response that is not a gateway response, such as a platform error page or malformed body
- `stream-interrupted`: a stream that broke off before completing

### Allowed origins

Browsers only let the client read gateway responses when the page origin is listed in the gateway's `AI_GATEWAY_ALLOWED_ORIGINS`. An unlisted origin surfaces as `AiGatewayNetworkError` with reason `network`, and its message names the allowed-origins setting. Every deployed and local development origin of a consuming application must be listed, for example `https://app.example.com,http://localhost:3000`.

### Pairing with `@evergraytech/ai-config`

`@evergraytech/ai-config` owns mode, provider, model, and stored credentials, and its manager runs the request flow itself: it authenticates, invokes, and re-authenticates when a token is rejected. It needs a `hostedGateway` option that supplies those calls. `createAiConfigHostedGateway` builds that option from this client's request, error, and identity code:

```ts
import { createAIConfigManager } from '@evergraytech/ai-config';
import { createAiConfigHostedGateway } from '@evergraytech/ai-gateway/client';

// Create it in the browser: the clientId is read from (or written to) localStorage.
const manager = createAIConfigManager({
  appDefinition,
  hostedGateway: createAiConfigHostedGateway({ baseUrl: 'https://ai-gateway.example.com' }),
});
```

How the connector behaves:

- **Request shapes.** A request with a provider credential becomes a BYOK request (provider, model, and the credential header, with no bearer token). A request without one becomes a hosted request (bearer token only, so the gateway picks the model). A provider or model without a credential is rejected before any network call, because only BYOK requests may choose them.
- **Tokens.** The connector does not cache tokens; ai-config decides when to call `/auth`. `shouldRefreshToken` returns true only for `token-invalid` gateway errors, so ai-config re-authenticates exactly when the gateway rejected the token.
- **Output.** Requests are never streamed, because ai-config's hosted contract expects complete output. Use `createAiGatewayClient` when you need streaming.
- **Errors.** Failures reject with `AiGatewayError` or `AiGatewayNetworkError`. Their `status`, `code`, `category`, `retryable`, and `details` fields are what ai-config reads to classify a failure, and the request's token and credential are scrubbed from them.
- **Identity.** The `clientId` uses the same storage key as `createAiGatewayClient`, so both share one identity in the same browser.

Provider names match: current ai-config names Gemini `gemini`, as the gateway does. ai-config's `custom` provider has no gateway BYOK equivalent.

To call the gateway without ai-config, build an execution intent yourself and use `createAiGatewayClient`.

### Credential handling

- BYOK credentials are taken per call, sent only in `X-EG-AI-Provider-Credential`, and never stored by the client
- tokens live only in a private in-memory field
- error messages and details are scrubbed of the request's token and credential, and debug events never contain tokens, credentials, or input
- `JSON.stringify` of a client or error exposes no secrets
