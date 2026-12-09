# Plan 30: ai-config hosted gateway connector

## Objective

Add a ready-made `@evergraytech/ai-config` connector to the browser client entry point (`@evergraytech/ai-gateway/client`), so EverGray apps that use ai-config stop hand-writing their own `/auth` and `/ai` connector.

ai-config's manager runs its own request flow. It asks the app for a hosted gateway object with a `clientId`, an `authenticate` call, an `invoke` call, and an optional token-refresh check. Today each app writes that object itself; Plot Your Path's copy is about 100 lines with improvised error handling. The connector builds the object from this package's existing request, error, and identity code.

## Deployment and Hosting Constraint Check

- The gateway server is unchanged: no route, contract, or policy changes.
- The connector is part of the browser-safe client entry point. It must import only the gateway contract types and client modules, so it stays usable in static-export apps on GitHub Pages and never pulls server code into a browser bundle.
- Browser calls still depend on each app's origin being in `AI_GATEWAY_ALLOWED_ORIGINS`. Network and CORS failures keep the existing diagnostic message.
- The package does not depend on `@evergraytech/ai-config`. The connector matches ai-config's hosted gateway shape structurally.

## Scope Decisions (Locked)

- ai-config keeps ownership of the hosted token lifecycle: when to call `/auth`, and when to refresh after `token-invalid`. The connector does not cache tokens, so there is only one token manager.
- The connector translates ai-config's invoke request into exactly one valid gateway request shape:
  - With a provider credential, it sends a BYOK request: provider, model, and the credential header, and no bearer token.
  - Without a credential, it sends a hosted request: a bearer token only.
  - A provider or model without a credential is rejected before any network call, with a message explaining that choosing a provider or model requires the user's own key. The gateway would reject that shape anyway, with a less helpful message.
- The connector always sends non-streaming requests and returns the complete output, because ai-config's hosted contract expects complete output. Streaming stays available through `createAiGatewayClient`.
- Errors are the existing `AiGatewayError` and `AiGatewayNetworkError`. Their `status`, `code`, `category`, `retryable`, and `details` fields are what ai-config reads when it normalizes hosted failures.
- The `clientId` uses the same persistent identity code and default storage key as `createAiGatewayClient`, so both share one identity in the same browser.

## Implementation Steps

### 1. Connector
- [x] Add a connector factory to the client entry point that takes the gateway base URL and optional storage, storage key, and fetch.
- [x] Implement `authenticate` against `/auth`, returning the token and its issue and expiry times.
- [x] Implement `invoke` with the request-shape translation above, response validation, and redaction of the token and credential from errors.
- [x] Provide a token-refresh check that returns true only for `token-invalid` gateway errors.
- [x] Expose the persistent `clientId`.

### 2. Tests
- [x] Test the hosted and BYOK request shapes, the provider-without-credential rejection, response parsing, gateway and network errors, the refresh check, and `clientId` persistence.
- [x] Keep the client entry-point boundary test passing.

### 3. Docs and release
- [ ] Document the connector in the README and in the consumption guide's ai-config section.
- [ ] Correct the consumption guide's provider-name note: current ai-config already names Gemini `gemini`.
- [ ] Bump the minor version.

## Success Criteria

- [ ] An app using ai-config can pass the connector as ai-config's hosted gateway option without writing any gateway request code.
- [ ] Hosted and BYOK requests from ai-config reach the gateway in valid shapes, and invalid combinations fail before any network call.
- [ ] Tokens and credentials never appear in errors.
- [ ] Lint, type check, the full test suite, and the build pass.
