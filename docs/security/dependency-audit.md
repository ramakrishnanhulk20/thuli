# Dependency audit

Last checked on 9 Dec 2026, with `npm audit --omit=dev` and `npm audit` on the committed lockfile. Both report
`7 vulnerabilities (4 moderate, 3 high)`: the same seven lines as on 11 Nov, from the two advisories in sections 1 and 2.
Two advisories that appeared in between, on `dompurify` and on `ws`, are fixed (section 3). One fact behind section 2
has changed since 11 Nov (section 4). Re-check at any time with `npm audit`.

First checked on 11 Nov 2026, on a fresh `npm ci` of the repository followed by `npm audit`. The result was
`7 vulnerabilities (4 moderate, 3 high)`. Those seven lines come from two advisories. On that date neither could be
fixed without forcing a package across a major version its parent was not written for, so both were left as they are.
Sections 1 and 2 record why neither can reach a code path that runs in Thuli.

The rule we follow: take a newer release of the package we declare when it brings a fixed copy; otherwise move only
the nested package, inside the major version its parent accepts; otherwise leave it and show, by tracing the calls,
whether our code can reach the vulnerable function at all.

## 1. uuid: missing buffer bounds check in v3, v5 and v6

| | |
| --- | --- |
| Advisory | GHSA-w5hq-g745-h8pq (npm 1119441), moderate |
| Affected | `uuid` below 11.1.1. We have `uuid` 9.0.1 |
| Audit lines it causes | `uuid`, `@metamask/utils`, `@metamask/abi-utils`, `@openzeppelin/merkle-tree` (all moderate) |
| How it enters | `@openzeppelin/merkle-tree` 1.0.8, which we declare in `packages/core`, needs `@metamask/abi-utils` ^2.0.4, which needs `@metamask/utils` ^9.0.0, which needs `uuid` ^9.0.1 |
| What we did | Left as is |

Why no upgrade: 1.0.8 is the newest `@openzeppelin/merkle-tree`. The fix is `uuid` 11.1.1, and no 9.x release fixes it.
Forcing `uuid` 11 under `@metamask/utils` 9, which asks for ^9, would cross a major version its parent does not accept.
A newer `@metamask/utils` (12) no longer uses `uuid` at all, but `@metamask/abi-utils` 2 accepts only ^9, so reaching it
crosses a major version too. npm's own suggestion, `@openzeppelin/merkle-tree` 1.0.7, is a downgrade; we keep the
version our vault proofs were built and checked with (threat model C28).

Why it cannot hurt Thuli:
- The advisory concerns `v3`, `v5` and `v6` called with a caller's own output buffer. Nothing in `@openzeppelin/merkle-tree`,
  `@metamask/abi-utils` or `@metamask/utils` calls `v3`, `v5` or `v6` (searched every installed file).
- `uuid` is loaded in only one module, `@metamask/utils/dist/fs` and its `.mjs` twin, which call `uuid.v4()` with no buffer
  inside `createSandbox`, a helper that makes a temporary test folder.
- That module is reachable only through the package's separate `@metamask/utils/node` entry. The main entry,
  `@metamask/utils`, does not load it, and `@metamask/abi-utils` imports only the main entry. Nothing in the installed
  tree loads `@metamask/utils/node`.
- Our only runtime import of the tree library is `StandardMerkleTree` in `packages/core/src/leaf.ts`.

Conclusion: the vulnerable functions are never called, and the module that loads `uuid` is never loaded, so no input of
ours, or anyone's, can reach this bug.

## 2. zod: memory exhaustion while validating oversized constrained collections

| | |
| --- | --- |
| Advisory | GHSA-mrhx-c7xc-m3w5 (npm 1243066), high |
| Affected | `zod` below 4.6.6. The copy nested inside `@coinbase/cdp-sdk` is 3.25.76; our own `zod` is 4.6.7, which is fixed |
| Audit lines it causes | `zod` (the nested copy), `abitype` (the copy nested inside the SDK, which uses that `zod`), `@coinbase/cdp-sdk` (all high) |
| How it enters | `@coinbase/cdp-sdk` 1.61.0, which we declare in `packages/api`, needs `zod` ^3.25.76 and `abitype` 1.0.6 |
| What we did | Left as is |

Why no upgrade, as it stood on 11 Nov (section 4 has what changed): the newest `@coinbase/cdp-sdk`, 1.62.0, still asks
for `zod` ^3.25.76. The fix is `zod` 4.6.6, so forcing it under the SDK would move a package written for `zod` 3 onto
`zod` 4, a real break in the code that signs and settles payments, traded for a finding that does not reach us. npm's
own suggestion, `@coinbase/cdp-sdk` 1.7.0, is a downgrade of more than fifty releases.

Why it cannot hurt Thuli:
- Our code imports the SDK in one place: `createCdpFacilitatorClient` from `@coinbase/cdp-sdk/x402`, in
  `packages/api/src/config.ts`. It is created only when the paid route runs on Base mainnet.
- That function returns x402's own `HTTPFacilitatorClient` with signed CDP authorization headers. Every payment, request
  and reply on that path is parsed by x402, which uses our top-level `zod` 4.6.7, not the SDK's nested copy.
- In the whole SDK, the nested `zod` validates input in only one place: the bodies of `createPolicy`, `updatePolicy` and
  `pausePolicy` in its policies client. Thuli never calls any of them (searched every package). Its x402 guardrails
  validate with schemas from `@x402/core`, again on our `zod` 4.6.7, and they belong to the SDK's paying client, which
  Thuli does not use.
- The SDK does load its policy schemas when its x402 entry is imported. Building a schema is not the vulnerable step;
  validating an oversized collection with it is, and that never happens on our path.

Conclusion: the vulnerable `zod` copy is loaded but never asked to validate anything Thuli handles, so an attacker has
no way to hand it input.

## 3. dompurify and ws: new after 11 Nov, fixed on 7 Dec

Both advisories reached `npm audit` after 11 Nov, against versions we already had, so its result grew to
`10 vulnerabilities (4 moderate, 6 high)` with no change of ours. Each is fixed by a newer release inside the range its
parent accepts, so neither needed an `overrides` entry or a forced install.

### dompurify: SAFE_FOR_TEMPLATES bypass

| | |
| --- | --- |
| Advisories | GHSA-qm7q-q8h9-jg8q (npm 1251466) and GHSA-hrxw-jjj6-2g2j (npm 1251537), both high |
| Affected | `dompurify` below 3.5.0. We had 3.4.17 |
| What it is | With the `SAFE_FOR_TEMPLATES` option on, a nested `<form>` (or, in the first advisory, orphaned end tags) lets a template expression come back together when the cleaned output is parsed again |
| How it enters | `mermaid` 12.3.0, which we declare in `packages/web` to draw the docs diagrams, asks for `dompurify` ^3.4.17 |
| What we did | Moved `dompurify` to 3.5.1, its latest release, inside `mermaid`'s range. A lockfile change only |

Why it could not reach Thuli even before the fix:
- The site loads `mermaid` through its `mermaid.core.mjs` entry, which uses the shared `dompurify` package. The built
  browser bundle holds one DOMPurify, version 3.5.1 (checked in a fresh `next build` on 9 Dec).
- The only text `mermaid` draws is the diagrams written in our own docs pages (`packages/web/content/docs`), turned into
  components at build time. No visitor input, API reply or chain value reaches it.
- Both advisories need `SAFE_FOR_TEMPLATES`, and `mermaid`'s code never sets that option.

### ws: memory exhaustion through automatic pong replies

| | |
| --- | --- |
| Advisory | GHSA-37g9-w4hg-h9qr (npm 1251030), high |
| Affected | `ws` 8.0.0 up to, not including, 8.23.0. We had 8.21.0 under `viem` and 8.22.2 under a Solana package |
| How it enters | `viem`, which we declare in `packages/api`, `core`, `web` and `worker`, pins `ws` and also reaches it through `isows`. `@coinbase/cdp-sdk` 1.61.0 brings it too, through `@solana/kit` 8.6.0 and `@solana/rpc-subscriptions-channel-websocket` 8.6.0 |
| What we did | Moved `viem` from 2.57.11 to 2.58.10, exact, in all four `package.json` files. That release pins `ws` 8.23.1, and the Solana package accepts `ws` ^8.21.3, so both now share one `ws` 8.23.1 |

Why it could not reach Thuli even before the fix: no code of ours opens a WebSocket. Every `viem` client we build uses
the `http` transport, and `packages/` holds no `webSocket(`, `ws://` or `wss://`.

What the `viem` move changed: the releases from 2.57.12 to 2.58.10 are patch releases plus one minor release (2.58.0,
speed work), and none is marked breaking. The ones that touch functions we call: `verifyMessage` now returns false when
a signature recovers to no address, and odd-length raw hex messages are hashed correctly (the messages we check are
plain text); `signTransaction` now uses the chain's own serializer for a local account; Base's block time is now 200 ms,
so `waitForTransactionReceipt` polls every 500 ms by default. On 2.58.10 the typecheck, 2,270 TypeScript tests and the
web build pass (108 more tests skip because they need a Postgres database).

## 4. What changed for section 2 since 11 Nov

`@coinbase/cdp-sdk` 1.64.0, released on 2 Dec 2026, asks for `zod` ^4.6.7, and `npm audit` now offers it as the fix
for the three `zod` lines. That meets the first condition under "When to look again". It is not taken yet: it moves the
package that signs and settles payments from 1.61.0 to 1.64.0 and across a `zod` major version inside it, so it goes in
as its own change, with the live paid proof run after it. Until then the trace in section 2 holds: the nested `zod` 3
copy is never asked to validate anything Thuli handles.

## When to look again

- Take `@coinbase/cdp-sdk` 1.64.0 or later, which is built on `zod` 4 (section 4), as its own change, and run the live
  paid proof.
- When `@openzeppelin/merkle-tree` releases a version on `@metamask/abi-utils` 3 or later, upgrade to it and check that
  the vault proof's roots still rebuild byte for byte.
- When `npm audit` shows any line that is not on this page.
