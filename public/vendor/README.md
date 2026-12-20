# public/vendor

Third-party libraries served by the bridge itself (no CDN). The server only serves the files in the fixed list in `src/core/server.ts` (`STATIC_FILES`); this README is not served.

| File | Package | Version | License | sha256 | Size |
|---|---|---|---|---|---|
| `mermaid.min.js` | [mermaid](https://www.npmjs.com/package/mermaid) | 13.0.0 (`latest` tag on npm) | MIT, Copyright (c) 2014 - 2026 Knut Sveidqvist | `bf855332d909c8a5ec994c173e012110dea009ff1fc5d562cd736a76d4971bc5` | 2661855 bytes |

Source: the npm registry tarball. In an empty temporary folder, outside the repository:

```sh
npm pack mermaid@13.0.0
tar -xzf mermaid-13.0.0.tgz
sha256sum package/dist/mermaid.min.js   # must match the table
cp package/dist/mermaid.min.js <repo>/public/vendor/mermaid.min.js
```

Only `dist/mermaid.min.js` was copied. The third-party notices that mermaid bundles are in the comment at the top of the file itself.

Usage (`public/render.js`): loaded only when a reply has a ```mermaid block, with `securityLevel: 'strict'`. The generated SVG never enters the page's DOM: it becomes an `<img>` with a `blob:` URL (SVG in an `<img>` cannot run scripts or load anything external). That is why the CSP still has no `'unsafe-inline'` and no `'unsafe-eval'`.

To update: repeat the steps with the new version, run the tests and the browser test, and update the version and sha256 here.
