# Security policy

## Supported versions

Security fixes are made on the latest 0.x release only. live_slice is a prototype and releases are git
tags; a fix ships as a new tag, and earlier tags are not patched.

| Version | Supported |
|---|---|
| Latest 0.x release (currently 0.2.x) | Yes |
| Older releases | No |

## Reporting a vulnerability

Do not open a public issue, pull request or discussion for a vulnerability.

Report it privately through GitHub's private vulnerability reporting: on the repository's **Security** tab,
choose **Report a vulnerability**, or open
<https://github.com/CountlinkX-Solutions/live_slice/security/advisories/new>.

Include what you can of:

- the affected version (release tag or commit) and the part involved (for example the bridge, server
  actions, collaborative keys, the service worker or `LiveSlice.CRDT`);
- the impact: what an attacker can read, change or cause, and under which conditions;
- steps or a proof of concept that reproduce it.

The answer comes in the advisory. Once a fix is released, the advisory is published; say so in the report
if you prefer not to be credited.

## Scope

live_slice runs in the browser and in your LiveView processes. Values that hooks mirror or send as server
action arguments come from the browser, so `handle_store/3` and `handle_action/4` must validate them like
any other client input; a missing check in an application is not a vulnerability of the library. Reports
about how the library itself handles that input (decoding, URL checks, the collaborative key protocol,
what the service worker caches and serves) are in scope.
