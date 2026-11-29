# Native builds

The Git checkout and npm archive both contain the prebuilt files under `prebuilds/`. The POSIX locking binding uses whole-file `flock`. The Windows binding uses the byte range of the earlier `fs-ext` implementation and provides Pi-owned Job handles. The Windows executable uses the Go standard library. See [the Go license](windows-owner/GO-LICENSE.txt).

To rebuild on macOS, use Xcode Command Line Tools, Zig 0.15.2, Go 1.27.4 and the [Node 22.19.0 SDK](https://nodejs.org/dist/v22.19.0/). Verify the headers and `win-x64/node.lib` against the release checksums. Extract the headers into an SDK directory and put the import library at `win-x64/node.lib` within that directory. Set `ZIG` and `GO` to select executables outside `PATH`.

```sh
node scripts/build-native.mjs /path/to/node-sdk
npm run build
npm run check
npm run test:packed
```

The builder targets macOS 12+ ARM64/x64, glibc 2.28+ Linux ARM64/x64 and Windows x64. Cross-compilation provides build evidence. Run the installed-package journey on each release platform. On native Windows x64 also run `node --test test/windows-bundled-owner.test.mjs` to exercise scratch creation and helper/parent termination with real descendants.
