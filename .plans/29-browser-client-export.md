# Plan 29: Browser Client Export

## Objective

Ship a small, browser-safe client for the gateway's `/auth` and `/ai` contract as a second entry point of this package, so every EverGray Tech app calls the gateway the same way instead of each one re-implementing token handling, request formats, and error mapping.

Plot Your Path is the first consumer. It pairs this client with `@evergraytech/ai-config`, which stays configuration-only as its spec says: it owns mode, provider, model, and stored credentials, and this client turns that state into gateway calls.

## Deployment and Hosting Constraint Check

- The gateway itself stays a stateless serverless HTTP service on Vercel. This plan doesn't change the server runtime or its routes.
- Consumers include static-export apps on GitHub Pages (Plot Your Path), so the client must run entirely in the browser: no Node built-ins, no server-only imports, and no dependency on the serverless adapter.
- The client is published from this repository as a separate entry point (for example `@evergraytech/ai-gateway/client`). The root entry point and its server-side exports must not be pulled into browser bundles that import the client.
- Browser calls depend on CORS. Each consuming app's origin has to be in `AI_GATEWAY_ALLOWED_ORIGINS`; the client can't work around that, so failures need clear diagnostics.
- BYOK credentials are passed in per call and sent only in the `X-EG-AI-Provider-Credential` header. The client must never persist, log, or expose them.

## Scope Decisions (Locked)

- The client lives in this repository so the contract and its client change together.
- The client depends on the gateway's own contract types, not on `@evergraytech/ai-config`. It takes the resolved execution intent (hosted, or BYOK with provider, model, and credential) as plain input; a thin adapter from ai-config state can live in the consuming app or as an optional helper.
- No request-contract changes in this plan. System prompts, message lists, temperature, and schema-based structured output are separate follow-up work.
- No retries for model-level failures (such as invalid JSON in the output). Parsing and validating model output belongs to the consuming app.

## Client Responsibilities

### 1. Identity and token lifecycle
- Generate and persist a stable anonymous `clientId` (browser storage by default, with an injectable storage adapter).
- Request hosted tokens from `/auth` with `appId` and `clientId`, cache them in memory, and refresh shortly before `expiresAt`.
- Make concurrent callers share one in-flight token request.
- Retry once on a `token-invalid` response after a forced refresh.

### 2. Request formation
- Build exactly one of the two valid `/ai` request formats from the given intent:
  - hosted: bearer token, no `provider`, `model`, or credential header
  - BYOK: `provider`, `model`, and credential header, with no bearer token
- Never send mixed or partial formats.
- Pass `maxOutputTokens` through when given.

### 3. Responses
- Non-streaming: return the typed success payload (`provider`, `model`, `output`, `usage`).
- Streaming: expose server-sent events as an async iterator of text deltas, with a final usage summary when available, and support cancellation through an abort signal.

### 4. Errors
- Map the gateway's structured error responses to a typed client error carrying the gateway code (`request-invalid`, `policy-rejected`, `token-invalid`, `rate-limited`, `upstream-provider-failed`, `internal-error`) plus HTTP status and a safe message.
- Distinguish network and CORS failures from gateway errors, since a misconfigured allowed-origin list shows up in the browser as an opaque network error.
- Surface rate-limit details (such as retry-after) when the gateway provides them.
- Keep credentials and tokens out of every error, message, and debug output.

### 5. Configuration
- Constructor options: gateway base URL, `appId`, optional storage adapter, optional `fetch` implementation (for tests and non-browser hosts), and optional token-refresh margin.

## Implementation Phases

### 1. Package entry point
- [x] Add a browser-safe `client` entry point to the package exports and build.
- [x] Ensure the client imports only shared contract types and browser-available APIs.
- [x] Verify that importing the client doesn't pull server modules into a bundle.

### 2. Identity and auth
- [x] Implement persistent `clientId` handling with an injectable storage adapter.
- [x] Implement token caching, early refresh, shared in-flight requests, and the single forced refresh on `token-invalid`.

### 3. Execution
- [x] Implement hosted and BYOK request formation from an explicit intent.
- [x] Implement non-streaming execution.
- [x] Implement streaming execution with cancellation.

### 4. Errors
- [x] Implement the typed client error and the mapping from gateway error responses.
- [x] Separate network/CORS failures from gateway errors.
- [x] Add redaction safeguards for credentials and tokens.

### 5. Tests
- [x] Unit tests with an injected `fetch` covering token lifecycle, both request formats, rejection of mixed intents, streaming parsing, cancellation, and error mapping.
- [x] Integration tests running the client against the in-process gateway runtime.
- [x] Tests confirming credentials never appear in errors or debug output.

### 6. Documentation and release
- [x] Add a client section to `docs/consumption-guide.md`, including how to pair it with ai-config mode state and the allowed-origins requirement.
- [x] Update `docs/system-spec.md` to describe the client entry point and its browser-only constraints.
- [x] Bump the minor version.
- [ ] Publish the package (left to the maintainer).

## Risks and Caveats

- **Bundle leakage:** if the client entry point accidentally imports server modules, browser builds will break or bloat. Package export boundaries need a test.
- **Contract drift:** the client and server share contract types in this repo; any contract change must update both in the same change.
- **Streaming support:** reading streams depends on the consuming browser and the gateway runtime delivering incremental responses, which earlier plans validated server-side only.

## Acceptance Criteria

- [x] A browser app can make hosted and BYOK calls through the client without handling tokens or request formats itself.
- [x] Importing the client pulls in no server-only code.
- [x] Gateway errors reach callers as typed errors with stable codes; network/CORS failures are distinguishable.
- [x] Credentials and tokens never appear in persisted state, logs, or errors.
- [ ] `pnpm lint`, `pnpm typecheck`, and `pnpm test` pass, and the docs describe the client. (`pnpm typecheck`, `pnpm test`, and `pnpm build` pass and the docs describe the client; `pnpm lint` still reports formatting and lint errors in files outside the client that predate this plan.)
