# web-streams-polyfill (vendored)

Exact upstream build used by `src/js/web_streams.js`.

- Package: `web-streams-polyfill`
- Version: `4.5.1`
- File: `dist/ponyfill.js` (UMD ponyfill, not the global polyfill build)
- License: MIT (see `LICENSE`)
- Upstream: https://github.com/MattiasBuelens/web-streams-polyfill
- Source archive: `https://registry.npmjs.org/web-streams-polyfill/-/web-streams-polyfill-4.5.1.tgz`
- Tarball SHA-256: `5d7862804fd5a3e018a84b78631159368ecdd683c71725a02758cfed3f827a03`
- `dist/ponyfill.js` SHA-256: `67e78881641f818767593f6e09085333a7006b61a7d5a5cb3af7c324822be1df`
- `LICENSE` SHA-256: `08da29e331bf06ef511aff652e22de39a72a7e1547864bbc53d2686b5e045ef3`

The bundle is embedded verbatim in `src/js/web_streams.js` inside local
CommonJS bindings, so evaluating the bootstrap does not install any Web
global by itself. `src/js/node/stream_web.js` registers the same classes as
`node:stream/web`; WinterTC global exposure is decided by the engine.

Update procedure: bump the version here, copy the new `dist/ponyfill.js` and
`LICENSE`, refresh all three SHA-256 values, and regenerate the embedded copy
in `src/js/web_streams.js`.
