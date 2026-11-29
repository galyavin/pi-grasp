# Contributing

Thanks for helping with pi-grasp.

## Run the tests

```bash
npm ci
npm run install:chromium   # once: browser tests need it
npm run install:documents  # once: PDF tests need Python 3.12–3.14
npm run build      # regenerate dist/core/ after source, Python or setup-script changes
npm run check      # type-check and verify dist/core/ matches the source
npm test           # Vitest, then Node integration tests against dist/core/
npm run test:packed  # install the packed archive into a temporary Pi profile
```

Without those runtimes, about 36 browser and PDF tests fail rather than skip. Commit the regenerated `dist/core/`, because Pi loads it from Git installs. For C or Go changes, follow [native/README.md](native/README.md).

## Pull requests

- Keep a pull request to one change, with a test that covers it.
- Make sure `npm run check` and `npm test` pass.
- Describe what changes and how you tested it; the template asks for both.

## Reporting a bug

Open an issue with the bug report form. It asks for the Pi version, the pi-grasp version, your operating system, the tool call and the error. For a security problem, follow [SECURITY.md](SECURITY.md) instead.
