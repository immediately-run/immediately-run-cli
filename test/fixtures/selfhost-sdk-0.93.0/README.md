# SDK 0.93.0 self-host fixture (R3-1439)

- `boot.js`, `version.js`, `RoutingSpec.js`: copied verbatim on 2026-12-05 from
  `https://immediately-run.github.io/immediately-run-sdk/v/0.93.0/` — the SDK release's
  own output, the producer the cache zip fetches from.
- `integrity.json`: those files' `sha384` values from the SDK repo's
  `integrity/v0.93.0/integrity.json` (the host trust root, SDK_PACKAGING_SPEC §5.2.1).
- `live-compile/`: what the production sandbox's Babel worker returned for
  `/node_modules/@immediately-run/sdk/boot.js` and `version.js` on a live
  peterneumark.com load, 2026-12-05 (transpiler 0.13.0). The zip's compile must equal it.

The real `manifest.json` lists 118 files; the tests serve a manifest naming only these
three, so the fetch path runs end to end without the network.
