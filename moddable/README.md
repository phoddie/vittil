# Vittil for Moddable

Crash reports from ESP32 devices running Moddable (XS JavaScript).

## Use

Clone this repository:

    git clone https://github.com/vittil-io/vittil

Include the module's manifest in the app's manifest. The `send` below uses
Moddable's fetch, so include that too:

    "include": [
        "<where you cloned it>/vittil/moddable/manifest.json",
        "$(MODDABLE)/modules/web/fetch"
    ]

Then start it once the network is up, with your project key from
[app.vittil.io](https://app.vittil.io):

    import Vittil from "vittil";
    import { fetch, Headers } from "fetch";

    async function send(url, headers, body) {
        const response = await fetch(url, { method: "POST", headers: new Headers(Object.entries(headers)), body });
        return response.status;
    }

    Vittil.start({ key: "ecr_your_project_key", version: "1.2.0", send });

From start on, every line the app prints with trace() still prints and is
also kept as the report's log tail (the last 1 KB). Nothing else changes in
the app.

`send(url, headers, body)` is the app's own HTTP POST, sync or async. It
returns the HTTP status or the response. The module links no HTTP or TLS of
its own.

    start({ key, version, send, build?, server? })
      sends whatever the last boot left, returns a Promise of the last status
    flush()
      sends again, for when the network was not up at start

## What it catches

    JavaScript failure:
      an unhandled exception, an unhandled rejection, or memory full.
      Caught by the XS abort hook (the manifest sets defines.xs.abortHook),
      saved to the "vittil" key-value domain before the restart. With it, the
      failing frames' arguments and locals, read from the XS stack while the
      hook runs (before the unwind): a short value each, a plain object's
      first fields. Not on a rejection, whose frames are gone by then.
    native crash:
      a panic in C. Caught by the Vittil ESP-IDF component (pulled in by the
      manifest from the ESP Registry), kept in RTC memory, no core dump
      partition needed. The server decodes it against the build's ELF.

Both are sent on the next start as a POST to /api/crashes. A 2xx, or any
4xx but 429, clears the report; anything else keeps it for the next try.

## Files

    vittil.js       the module
    modVittil.c     three calls into the ESP-IDF component, and frames(),
                    the frame walk (uses XS's internal xsAll.h)
    manifest.json   storage, net, the abort hook, the component, and the
                    root certificates app.vittil.io chains to (ca22, ca233,
                    ca236) so the app's fetch can reach it
    tests/js        an exception, a rejection and memory full from a small
                    sensor loop, sent over fetch and TLS; vittilServer= and
                    vittilKey= on the mcconfig line send them elsewhere
    tests/native    a C crash, sent the same way

## Limits

- Release builds carry function names in the stack but no file and line.
- A JavaScript stack overflow skips the abort hook and is not reported.
- Variable values: none on a rejection; function-valued variables left out;
  an array or object to its first 8 items or fields, two levels down, the
  rest counted; strings cut at 32 characters; a buffer or typed array as its
  size and first 8 bytes in hex; an array of same-sized buffers as one line,
  "140 x ArrayBuffer 512 bytes = 71,680 bytes"; an instance as its class, a
  native handle with none as HostObject; at most 3,968 characters in all.
- A function that ends in a tail call (return f(...)) is not in the stack
  or the variables: XS drops its frame.
- An async function is listed twice in a stack, as XS lists it.
- A rejection is seen only after a garbage collection.
- Size: about 11 KB of the module's own in a release build.
