# Desktop shared settings write conflict implementation plan

Status: Completed

## Goal and evidence

Prevent a delayed desktop appearance save from silently replacing a canvas save
to the same field before the desktop receives its broadcast. Evidence belongs in
`tmp/canvas-recheck-desktop-write/`.

## Current behavior and ownership

`shared-scene-settings-controller.js` and the song board in `display.js` use
`component-settings-save.js` to post a flat settings patch. Their controller
detects conflicts only after receiving a broadcast. `settings-service.js` writes
the normalized patch without comparing the desktop's previously read values.
The existing save/discard controls already implement explicit conflict choices.

## Constraints and non-goals

- Keep flat legacy requests, settings.defaults filtering, normalization and authorization.
- Compare immediately before the existing synchronous settings transaction, after any async preparation.
- Keep the whole patch pending on a conflict; unrelated changes can merge when edited alone.
- Preserve raw settings baselines, including the `null` string for unset gift appearance.
- Do not change canvas appearance routes, canvas-shared-appearance, clocks, independent sources/reconnect or interaction retries.
- Preserve the dirty workspace and do not commit, branch or publish.

## Implementation and verification

1. Reproduce the missing desktop condition in the existing settings route and
   frontend adapter tests. Verify: the original code fails to reject the stale write.
2. Add optional flat-request `base` metadata in the settings route/service, with
   HTTP 409 `SETTINGS_CONFLICT` and the normal authorized state snapshot. Opt in
   the mapped desktop controller and song board through the save adapter. Verify:
   same-field rejection, unrelated-field merge, explicit keep/discard, initial
   unset values, legacy compatibility, whitelist/validation and authorization.
3. Use the existing isolated Electron canvas fixture for the gift ribbon UI:
   hold a desktop POST, save the same field from canvas, withhold its desktop
   broadcast, then release the POST. Inspect the retained draft and use both
   conflict actions; confirm a different field merges. No real account data.
4. Synchronize the settings API reference and relevant user guidance. Run
   `node --experimental-vm-modules --test` on the affected settings/controller
   suites, `npm run verify:docs`, appropriate syntax checks and `git diff --check`.

## Failure handling and completion

On conflict no settings or runtime effects are committed; keep the draft and
require an explicit save/discard. Compare task-owned changes against the saved
baseline copies in tmp if repair is needed; never reset others' changes.
Complete after focused checks and UI evidence pass, documentation is consistent,
and touched diffs/status have been reviewed. No repository-wide suite is needed
for this optional path; existing settings/account tests cover its shared owner.

## Results (2026-12-03)

- Before the fix, both new regression reproductions returned 200 instead of 409.
- Seven focused suites passed: 107 tests, zero failures/skips/cancellations. These
  include settings contracts/service, shared save adapter, component controller,
  autosave, song board UI and HTTP account isolation.
- Isolated Electron 43: desktop POST held, canvas height committed first; desktop
  rejected with 409. With desktop settings broadcasts stopped, explicit keep
  retried with the returned base and saved 88; discard restored canvas height 86.
  A speed-only desktop patch merged with canvas height 82 and retained speed 0.
  The browser and Electron were closed; no real user store or app was used.
- Settings roots remain unchanged. One song board request expectation now
  includes optional base metadata and its fixture excludes metadata from storage.
- Updated the API/frontend references and shared component/in-app usage guidance.
  README and tour entry points are unaffected. JavaScript syntax checks passed.
- Evidence and exact commands: `tmp/canvas-recheck-desktop-write/README.md`.
  Initial Git HEAD: `eadb031bac0e761fb765c66e2ad159bedbf133ed`; the workspace
  contained pre-existing and concurrent changes, so tmp keeps task-local baselines.
