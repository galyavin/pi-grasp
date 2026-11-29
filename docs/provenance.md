# Source provenance

pi-grasp began as the research tools of a private agent host and was extracted into this standalone package. Versions before `0.2.0` were private.

The build regenerates the JavaScript, declarations and core provenance manifest (`dist/core/provenance.json`) from TypeScript; `npm run check` verifies that `dist/core/` matches the source. The package keeps its explicit host API, optional Chromium and Python setup, and upstream license notices in [NOTICE](../NOTICE). See [provider rotation](setup.md#provider-rotation) for the routing policy.

The Windows owner in `native/windows-owner/` provides finite launch, settlement and private scratch creation. Pi retains the Job handles; the package supplies its own helper binary.
