# Routes that are secure by default

**Status:** Approved by the owner on 24 December 2026. The access levels are built.
The security headers and the host check follow in the next pull request.

## What you get

- Every route says who may call it. Leave that out and the code doesn't compile.
- The server checks it before reading the request body, and again before a change.
- One test calls every route without a session. A new unprotected route can't
  slip through.
- The browser gets the security headers the
  [threat model](../../architecture/threat-model.md#the-portals-headers) asks
  for, and requests for another host name are refused.

Nothing changes for you when you're signed in.

## Why

- Each of the 137 routes has to remember to call its own check. They all do
  today, but nothing would catch the first one that doesn't.
- About 65 routes read and validate the whole body before they look at the session.
  In a test, one anonymous 34 MiB upload stalled the server for about 140 ms.
- The portal is sent without the headers the threat model specifies.
- Outside the desktop app, any `Host` header is accepted.

## Access levels

Eight styles of check are in use. They come down to three levels:

| Level | Who may call it | Used by |
|---|---|---|
| `public` | Anyone | Health, build details, telemetry settings, the CSRF token, first setup, sign-in options and the sign-in in progress |
| `session` | A browser that has opened the portal but isn't signed in yet | Starting, following and finishing a sign-in |
| `owner` | The signed-in owner | Everything else, about 120 routes |

A route that changes something at the `session` or `owner` level also needs the
right origin and CSRF token. That follows from its method, so nobody can forget
it.

```ts
registrar.route('GET', RUN_DETAIL_ROUTE_PATH, { access: 'owner', params: ByIdParams },
  async (request, reply, { requester }) => { … });
```

- 129 routes already go through one
  [route builder](../../../src/server/core/http/route-builder.ts), so the check
  goes there. The handler receives the owner, instead of asking for it.
- The other eight are the health check, the build details, four telemetry routes
  and two for screenshots. They get the same check.
- The server refuses to start if any route has no access level, however it was
  added. The portal's static files are marked public by name.
- Two public routes check the caller themselves, because their rules differ:
  pairing a browser, and receiving telemetry before the factory has an owner.
- Long-running streams keep checking the session while they're open.
- Eleven handlers also check that the session belongs to this factory's owner.
  They keep that check.

**One visible difference:** an anonymous caller now gets "sign in" (401) where it
sometimes got "invalid request" (400) first.

## The test for every route

The test starts the real app, lists its routes and calls each one:

- without a session: only the public ones may answer, and the rest say 401;
- with a session but without a CSRF token, for routes that change something: 403.

The public routes are listed by name in the test, so adding one shows up in the
review.

## Security headers

Every response gets three headers from one place: `X-Content-Type-Options`,
`Referrer-Policy` and `Cross-Origin-Opener-Policy`. Pages also get a content
security policy, which limits what a page may load and who may embed it.

**The policy in the threat model can't be used as written.** I applied it to the
built portal and opened 17 pages in Chromium:

| Policy | Result |
|---|---|
| Exactly as written | Every page is blank. SvelteKit starts the portal with an inline script |
| Plus that one script, allowed by its fingerprint | All pages work. One hidden style is blocked on each |
| Plus inline styles | All pages work and nothing is blocked |

The final policy is the threat model's, with four additions:

- the start script, by a fingerprint the server works out when it starts;
- inline styles, which the threat model already expected;
- `blob:` images, for previews of screenshots you attach;
- GitHub's picture host, or your profile picture would disappear.

With all four, nothing is blocked on those pages in Chromium or in WebKit, the
engine behind the macOS and Linux desktop apps.

Images from anywhere else stay blocked, so text from an issue can't load one to
see when you read it.

## Host names

The server only answers requests for the host in `FACTORY_PUBLIC_ORIGIN`. It
compares names, not ports, because only the name protects you. The health check is
exempt, because the container calls it as `localhost`. The desktop
app keeps its own, stricter check.

If you open a local factory as `localhost` instead of `127.0.0.1`, the server sends
you to the right address. Today the portal loads there, but signing in and saving
fail.

**This can affect a hosted factory** whose proxy changes the host name. The
[operations guide](../../operations.md) already says to preserve it. A refused
request gets an error that says so, and the log records it once.

## Approaches

- **A. A required access level in the route builder (chosen).** The compiler
  finds every route that lacks one, and the check runs before the body is read.
- **B. One global check with a list of public addresses.** Less to change, but a
  typing mistake in the list opens a route, and a route's own code no longer
  shows who may call it.
- **C. Keep the checks in the handlers and add only the test.** The smallest
  change, but the body is still read first.

## How it's delivered

Two pull requests:

1. **Access levels and the test for every route.**
2. **Headers and host names.** The E2E tests then run with the real policy, and
   fail if the browser blocks anything.

**Code scanning** is off. GitHub's standard setup is free for this repository and
covers TypeScript, Rust and the workflows. It's a repository setting, so I'd turn it on
only when you say so.

The threat model is updated to say what's built. Rule 17 of
[ADR 0023](../../adr/0023-agents-and-platform-text-are-untrusted-at-every-boundary.md)
forbids inline scripts and outside images, so it's updated to name the two
exceptions. That ADR is still proposed, and approving this design doesn't accept
it. The [container smoke script](../../../scripts/container-smoke.sh) calls the
portal by its local address, so it will send the right host name.

## How it's proven

- A route without an access level fails to compile, and one added directly stops
  the server from starting.
- An anonymous request with a large body is refused before the body is read.
- The test for every route passes. It fails when I make a protected route public.
- A page from another site can't embed the portal.
- The 17-page trial becomes an E2E test in Chromium. Before the merge I repeat it by
  hand in WebKit, and check that the desktop app shows the portal on Windows.
- Signing in is covered by the E2E tests, which stand in for GitHub.
- A request with a wrong host is refused, and the health check still works.

## Not included

- Rate limits.
- New rules about who may sign in. The factory already refuses everyone except
  its owner.

## Calls I made

Tell me if you'd decide differently:

- `owner` means "signed in", as today, because nobody else can sign in.
- A wrong host name is refused even if that breaks a proxy that rewrites it.
- Inline styles are allowed. Mermaid diagrams lose their colours without them.
