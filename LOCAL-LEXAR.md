# Local OpenPencil on Lexar

This local 0.18.0 build keeps the 0.17 editor at `8335abcc7` with the Lexar changes. It backports AI and MCP support from upstream `v0.18.0` and disables desktop software updates. The app and MCP helper report 0.18.0. The renderer, document model, and supported formats stay on the original branch.

The Lexar build flavor uses `desktop/tauri.lexar.conf.json` and keeps the same app ID, local Keychain service, and diagnostic log path as the previously installed OpenPencil. To build this flavor when dependencies are ready:

```sh
export PATH="$PWD/.local-build/bin:$HOME/.cargo/bin:$PATH"
bun install --frozen-lockfile
bun run build:packages
VITE_OPENPENCIL_NAV_DIAGNOSTICS=1 OPENPENCIL_NAV_DIAGNOSTICS=1 bun run tauri build --bundles app --config desktop/tauri.lexar.conf.json
```

The local flavor retains compact canvas labels, local stutter logs and the vector corner controls, and suppresses stylistic design lint while leaving separate missing-font/resource notices alone. Its diagnostics now describe the upstream tiled renderer. The older custom retained/wheel renderer, custom image and wheel scheduling experiments, and unrelated dirty AI attachment/motion changes were *not* forced into the rewritten upstream subsystems. The old source and build experiments are recoverable in full; the original Git history and exact tracked/untracked working changes were also copied into `.git/openpencil-recovery/original-v016/`.

The pre-port source snapshot is available on the local branch `codex/lexar-017-backup`. Recovery patches for both versions are in `.git/openpencil-recovery/lexar-018`. The original checkout remains on `local/master-glass`.
