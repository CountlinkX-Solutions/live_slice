# Contributing

Bug reports, questions and pull requests are welcome. live_slice is a prototype (see the status in the
[README](README.md)), so the API may still change; for anything larger than a fix, open an issue first to
agree on the change before writing it.

By taking part you agree to follow the [code of conduct](CODE_OF_CONDUCT.md). Report security issues
privately, as [SECURITY.md](SECURITY.md) describes, not in a public issue.

## Setup

You need Elixir 1.16 or later, and Node.js with npm. CI runs Erlang/OTP 26.2.3, Elixir 1.16.2 and
Node.js 24.19.0 (see `.github/workflows/ci.yml`).

```sh
git clone https://github.com/CountlinkX-Solutions/live_slice.git
cd live_slice
mix deps.get
npm install
```

The JavaScript under `assets/js/live_slice` is plain ES modules with no build step and no runtime
dependencies; `npm install` only brings the test dependencies (jsdom and Yjs).

The demo in `demo/` is a Phoenix application that uses the library from this checkout, by path for Elixir
and through an npm `file:` link for JavaScript:

```sh
cd demo
mix setup        # deps, esbuild and tailwind, npm install in assets/, asset build
mix phx.server   # http://localhost:4000, or set PORT
```

## Checks

Run these before opening a pull request; CI runs the same commands.

```sh
# Library, from the repository root
mix compile --warnings-as-errors
mix format --check-formatted
mix test
npm test

# Demo
(cd demo && mix test)
(cd demo/assets && npm test)
```

`assets/test/fixtures/columns.bin` and `columns.json` are written by the Elixir tests of `LiveSlice.Columns`
and read by the JavaScript tests. After an intended change of the binary column format, rewrite them with
`LIVE_SLICE_UPDATE_FIXTURES=1 mix test test/live_slice/columns_test.exs` and commit them with the change.

## Changes

- Add or change tests together with the behaviour they cover: Elixir tests under `test/`, JavaScript tests
  under `assets/test/` (Node's built-in test runner).
- Keep the Elixir and JavaScript sides in step: a change to what the server sends or the client stores
  usually needs both, and its changelog entry says what happens to a page still running the previous
  bundle.
- Update the documentation that describes the behaviour: the README, the guides under `guides/`, and the
  module docs. `mix docs` builds them as they appear on HexDocs.
- Add a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md), and mark breaking changes there.

## Commit messages

The history follows [Conventional Commits](https://www.conventionalcommits.org/):
`type(scope): summary`, with a short summary and no final period.

- Types: `feat`, `fix`, `docs`, `test`, `refactor`, `style`, `ci`, `build`, `chore`.
- Scopes name the part of the library: `store`, `bridge`, `crdt`, `data`, `maplibre`, `offline`, `sw`,
  `coalesce`, `actions`, `testing`, `demo`, and so on. Leave the scope out when a change spans several.
- A `!` after the scope marks a breaking change, for example `feat(crdt)!: CRDT.delete/2 returns
  {:ok, generation}`; the body then says what breaks and how to migrate.
- The body explains why the change is needed and what it changes for users, wrapped at about 72 columns.

One commit per coherent change, with its tests and documentation, is easier to review than a series of
fix-ups.

## Issues

A good bug report contains:

- the live_slice version (release tag or commit), and the Elixir, Erlang/OTP, Phoenix LiveView and browser
  versions;
- what you did, what you expected and what happened, with the console errors and server logs;
- a minimal reproduction: the store definition, the hook and the LiveView, or a failing test. A small
  repository or a test that uses `live_slice/testing` (see the
  [Testing an application](guides/testing.md) guide) is the quickest to act on;
- whether it depends on the network or tabs: offline, reconnecting, several tabs, a service worker.

For a feature request, describe the problem you want to solve and the page where it comes up before the
API you have in mind, and check the [Known limits](guides/known-limits.md) guide first.
