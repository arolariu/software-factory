# Review: `tauri-shell`, round 1

The piece stays within the shell boundary: it adds an exact-pinned Tauri 2 workspace, a Windows x64 binary, per-user NSIS metadata, an empty-permission capability, and testable loopback-origin validation without exposing a shell, filesystem, HTTP, or navigation plugin. The adapter and tests do not implement the later lifecycle piece.

One build-path problem remains. The Tauri build script is guarded by the build host's `cfg(windows)`, so a locked cross-build for the Windows target from another host skips `tauri_build::build()`. The target application still compiles because the configuration macro reads the config independently, but Tauri's build-time validation, resource generation, ACL processing, and change tracking are bypassed in the exact cross-target check requested by this piece.

```json
{
  "verdict": "changes_requested",
  "findings": [
    {
      "severity": "medium",
      "path": "src-tauri/app/build.rs",
      "line": 2,
      "summary": "The build script treats the build host as the target, so cross-compiling x86_64-pc-windows-msvc from non-Windows skips all Tauri build-time processing.",
      "suggestion": "Make tauri-build an unconditional build dependency and call tauri_build::build() unconditionally. Let Tauri inspect CARGO_CFG_TARGET_OS for platform-specific handling."
    }
  ]
}
```
