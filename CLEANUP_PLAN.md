# Aegis-JARVIS Cleanup & Restructure Plan (Phase 0 Audit)

**Branch:** `chore/cleanup-restructure` (branched from `phase45-brain-mode` @ `24914e8`)
**Scope:** Phases 0–3 (tooling/junk cleanup, `server/` restructure, `tests/` hygiene). Phase 4 (docs rewrite) is deferred per user direction.
**Current Repo Footprint:** `584` git-tracked files, `1.7G` total working directory size (including `node_modules/`, `server/data/` browser profiles, `public/vendor/`).

---

## Baseline Test Snapshot (`/tmp/baseline.txt`)

- **Command:** `JARVIS_TEST=1 JARVIS_DATA_DIR=/tmp/jd node --test --test-reporter=tap tests/*.test.mjs`
- **Summary:** `437` tests · `433` passed · `4` failed TAP entries (`0` skipped, `18,537ms`)
- **Full `npm test` (`tests server src`):** identical (`437` tests · `433` passed · `4` failed; no `.test.*` files exist under `server/` or `src/`).
- **Python HUD suite (`python3 tests/test_jarvis_hud.py`):** `9` tests · `9` passed (`OK`).
- **Failing baseline tests:**
  1. `tests/store-migration.test.mjs:10,13` — `Store Migration` / `migrates old model aliases and creates a backup` (`TypeError: Cannot read properties of undefined (reading 'logicalModel')`).
  2. `tests/toggle-jarvis.test.mjs:33` — `hyprland.conf: contains SUPER, J binding to toggle-jarvis.sh without conflicts` (`~/.config/hypr/hyprland.conf` does not exist on this host; `~/.config/hypr/hyprland.lua` exists and its test passes).
  3. `tests/toggle-jarvis.test.mjs:53` — `hyprland.conf: defines layerrule for jarvis-island` (same missing `~/.config/hypr/hyprland.conf`).

> **Note:** Running the baseline revealed that `tests/store-migration.test.mjs:8` hardcodes `../server/data` instead of reading `JARVIS_DATA_DIR`, so it wrote test fixture data into `server/data/state.json` during the baseline run while `server/store.js` read `/tmp/jd/state.json`. We will fix this in Phase 3.

---

## (a) Deletion, Untrack, Archive & Dependency Candidates (Phase 1)

*(Items already untracked/stripped in commit `24914e8` — `.claude-flow/`, `.claude/helpers/`, `.swarm/`, `.mcp.json`, and `claude-flow` hooks/blocks in `.claude/settings.json` — are omitted.)*

### 1. Dev-tool State & Repo Root Junk

| Candidate | Tracked? | Disk Size | Evidence of Non-Use / Origin | Proposed Action |
|---|---|---|---|---|
| `ruvector.db` | Yes (`1`) | `388K` | 0 matches in `src/`, `server/`, `scripts/`, `tests/`, `package.json`, `vite.config.js`, `.github/`. Legacy claude-flow/ruvector DB. | `git rm --cached` (keep on disk) + add `*.db` to `.gitignore` |
| `.old_diff` | Yes (`1`) | `0B` | Empty file; 0 matches across repo. | `git rm` |
| `scratch/final_report.md`, `scratch/reviewer_a2_a5_a6_a7.md` | Yes (`2`) | `64K` total (`scratch/`) | 0 matches across repo. `scratch/` is already in `.gitignore:48`, but these 2 files were committed earlier. | `git rm --cached` (keep on disk; already gitignored) |
| `.agyignore`, `.geminiignore` | Yes (`2`) | `4.0K` each | 0 matches in `src/`, `server/`, `scripts/`, `tests/`. Both are identical CLI ignore files referencing `.claude/`, `.claude-flow/`, `.swarm/`. | `git rm --cached` (keep on disk) + add to `.gitignore` *(or delete — see Needs My Decision)* |
| `skills-lock.json` | Yes (`1`) | `4.0K` | Locks only `ruvnet/ruflo` (`SKILL.md`); 0 matches in repo. | `git rm` |
| `.claude/` generic packs (`200` tracked files excluding `.claude/settings.json`):<br>• `.claude/agents/` (`18` files: `consensus/*`, `sparc/*`, `swarm/*`, `testing/*`, `core/planner.md`, `browser/browser-agent.yaml`)<br>• `.claude/commands/` (`146` files across `agents/`, `analysis/`, `automation/`, `claude-flow-*.md`, `coordination/`, `github/`, `hive-mind/`, `hooks/`, `memory/`, `monitoring/`, `optimization/`, `sparc/`, `swarm/`, `workflows/`)<br>• `.claude/skills/` (`33` entries: `agentdb-*`, `github-*`, `hooks-automation`, `pair-programming`, `reasoningbank-*`, `skill-builder`, `sparc-methodology`, `stream-chain`, `swarm-*`, `v3-*`, `verification-quality`, `browser/SKILL.md` ("for claude-flow agents"), and symlink `ruflo -> ../../.agents/skills/ruflo`)<br>• `.claude/proven-config.json`, `.claude/.proven-config-version`, `.claude/settings.json.bak-ruflo-mods-1791297586008` (`3` files) | Yes (`200`) | `~1.5M` | `grep -rni jarvis .claude/` (outside `settings.json`) returned **0 hits**; 0 references from `src/`, `server/`, `scripts/`, `tests/`. All are generic claude-flow/ruflo/SPARC packs. | `git rm -r --cached` (keep on disk, or remove backup/proven files) + add `.claude/agents/`, `.claude/commands/`, `.claude/skills/`, `.claude/proven-config*`, `.claude/*.bak-*` to `.gitignore`. Keep `.claude/settings.json` tracked. *(Note: untracked `.claude/settings.local.json` still has `"enabledMcpjsonServers": ["claude-flow"]`.)* |
| `opencode.json`, `.opencode.json` | Yes (`2`) | `4.0K` each | Identical generated JSONs pointing to `/home/pradhuman/projects/aegis-jarvis/scripts/jarvis-mcp-stdio.mjs`. `server/mcpBridge.js:51-54` (`ensureMcpConfig`) programmatically creates/updates **both** files at runtime; `tests/cli-agent-bridge.test.mjs:47` verifies `opencode.json` generation. | `git rm --cached opencode.json .opencode.json` (keep on disk) + add both to `.gitignore` |
| Untracked local artifacts already on disk (`.agents/`, `agent/`, `.remember/`, `.gravitas/`, `bin/`, `brag-output/`, `repomix-output.md`, `baseline.log`, `smoke_out.log`, `test_run_1..10.log`, `aegis-jarvis-showcase.mp4`) | No (`0`) | `~13.5M` | `.gravitas/`, `bin/`, `brag-output/`, `repomix-output*`, `*.log`, `*.mp4` are already in `.gitignore`. `.agents/` (`128K`), `agent/` (`164K`), `.remember/` (`268K`) are tool state (`agent/` and `.agents/` are not yet in `.gitignore` except `/skills/ruflo`). | Add `.agents/`, `agent/`, `.remember/` to `.gitignore`; keep on disk. |

### 2. Duplicate / Superseded Files Evaluation

| Candidate Pair | Live / Current Copy | Evidence | Proposed Action |
|---|---|---|---|
| `jarvis_hud.py` (root, `1065` lines) vs `server/hud.py` (`85` lines) | **Root `jarvis_hud.py`** | Root `jarvis_hud.py` (updated in `16c8095`) is spawned by `scripts/dev.mjs:22` & `server/hudManager.js:12`, targeted by `scripts/toggle-jarvis.sh:8` (tested in `tests/toggle-jarvis.test.mjs:27`), and imported by `tests/test_jarvis_hud.py:21`. `server/hud.py` is an obsolete Tkinter prototype with **0 references** anywhere in `src/`, `server/`, `scripts/`, `tests/`, `package.json`, `vite.config.js`, `.github/`. | **Keep** `jarvis_hud.py` at root; **`git rm server/hud.py`** |
| `island.css` (root, `461` lines) vs `src/styles/island.css` (`747` lines) | **BOTH are live & distinct** | Root `island.css` is **GTK4 CSS** (`window`, `.island-root`) loaded by `jarvis_hud.py:182`. `src/styles/island.css` is **React/Web CSS** (`.jarvis-island-page`, `.jarvis-island-container`) imported by `src/components/DynamicIsland.jsx:3` and checked by `tests/voice-hud-island.test.mjs:143`. | **Keep BOTH** (not duplicates) |
| `engine_adapter.py` (root, 1 copy) | **Root `engine_adapter.py`** | Imported by `jarvis_hud.py:44,49` and `tests/test_jarvis_hud.py:20`. No duplicates exist. | **Keep** `engine_adapter.py` at root |

### 3. Stale Reports -> Move to `docs/archive/`

| File(s) | Refs in Code/Tests/Scripts | Proposed Action |
|---|---|---|
| Root reports (`7`): `FINAL_REPORT.md`, `IMPLEMENTATION_INVENTORY.md`, `REFERENCE_ANALYSIS.md`, `TEST_REPORT.md`, `TEST_PLAN.md`, `DEVELOPMENT_STATUS.md`, `WINDOWS_LINUX_COMPATIBILITY_AUDIT.md` | **0 refs** anywhere | `git mv` -> `docs/archive/` |
| Root `CURRENT_CAPABILITIES.md` (`1`) | **0 refs** anywhere | `git mv` -> `docs/archive/CURRENT_CAPABILITIES.md` *(confirm if you want it archived now or kept until Phase 4)* |
| `docs/` phase reports & audits (`7`): `docs/PHASE2_AUDIT.md`, `docs/PHASE2_REPORT.md`, `docs/PHASE3_AUDIT.md`, `docs/PHASE3_REPORT.md`, `docs/PHASE3_REVIEW_PART_B.md`, `docs/PHASE4_REPORT.md`, `docs/PHASE45_REPORT.md` | Cross-ref only each other (`PHASE3_*`) | `git mv` -> `docs/archive/` |
| `docs/CODEBASE_AUDIT_AND_PHASE_STATUS.md`, `docs/REAL_AUDIT_STATUS.md` (`2`) | Only `docs/` internal cross-refs | Keep in `docs/` until Phase 4 doc consolidation *(or move to `docs/archive/` if desired)* |

### 4. Possibly Unrelated Scripts & `public/` Assets

| Candidate | Evidence | Proposed Action |
|---|---|---|
| `public/jarvis_knowledge_graph.html` | **Used by JARVIS core:** loaded in `<iframe src="...jarvis_knowledge_graph.html">` by `src/components/BrainVisualization.jsx:5` and asserted by `tests/knowledge-graph-core.test.mjs:5`. | **Keep in place** |
| `scripts/generate-insta-video.mjs` | **0 refs** in `src/`, `server/`, `tests/`, `package.json`. Uses `brag-output/` BGM and outputs `dist/aegis-jarvis-showcase.mp4`. | `git mv` -> `scripts/extras/generate-insta-video.mjs` |
| `scripts/generate-insta-reel.mjs` | **0 refs** in `src/`, `server/`, `tests/`, `package.json`. **Only** consumer of `playwright` in the repo (`import { chromium } from 'playwright'`). | `git mv` -> `scripts/extras/generate-insta-reel.mjs` *(see `playwright` under Needs My Decision)* |

### 5. `package.json` Dependency Audit

| Package | Evidence in `src/`, `server/`, `scripts/`, `tests/`, `vite.config.js` | Proposed Action |
|---|---|---|
| `@ai-sdk/openai` (`^4.0.80`) | **0 refs** anywhere | **Remove** + regenerate `package-lock.json` |
| `ai` (`^7.0.122`) | **0 imports** anywhere | **Remove** + regenerate `package-lock.json` |
| `typescript` (`^7.0.2`) | **0 `.ts`/`.tsx` files, 0 `tsconfig*`, 0 imports** (only prose regex match in `server/modelRouting.js:16`) | **Remove** + regenerate `package-lock.json` |
| `tsx` (`^4.23.15`) | **0 refs** anywhere | **Remove** + regenerate `package-lock.json` |
| `playwright-core` (`^1.62.1`) | **0 direct imports** anywhere | **Remove** direct entry *(Note: `playwright` depends on it transitively if `playwright` stays)* |
| `camoufox`, `patchright`, `puppeteer-core`, `@lightpanda/browser` | Dynamically imported in `server/browser/engines.js:158,251,454,600` (`camoufox` also in `BrowserManager.js`) | **Keep** |
| `playwright` (`^1.62.1`) | Only imported by `scripts/generate-insta-reel.mjs:6` (0 core/test refs) | **Needs My Decision** (remove vs keep for `scripts/extras/generate-insta-reel.mjs`) |
| `dotenv` (`^18.0.4`) | **0 imports** anywhere (`server/config.js` parses `.env` manually) | **Needs My Decision** (remove vs keep) |

### 6. Dead Code Candidates (Static ESM Import Graph + String Scan)

| File | Evidence | Proposed Action |
|---|---|---|
| `server/modelContext.js` (`1` line) | Only `export * from './contextAssembler.js';` — **0 refs** in `server/`, `src/`, `scripts/`, `tests/`. | **`git rm server/modelContext.js`** |
| `src/hooks/useUptime.js` (`29` lines) | **0 refs** outside itself (`src/components/TopBar.jsx:2` uses `formatUptime` from `src/hooks/useTelemetry.js`). | **`git rm src/hooks/useUptime.js`** |
| `server/platform/linux/overlay_hud.py` (`41` lines) | Unused KDE `org.kde.kglobalaccel` D-Bus script — **0 refs** anywhere. | **Needs My Decision** (`git rm` vs keep; `capabilityStatus.js:41` confirms no KDE overlay) |
| `server/platform/linux/shortcut.py` (`33` lines) | Unused KDE `org.kde.kglobalaccel` listener — **0 file refs** anywhere. | **Needs My Decision** (`git rm` vs keep) |
| `server/mcp-stdio.js` (`18` lines) | **0 code/test imports** (`server/mcpBridge.js` & `tests/cli-agent-bridge.test.mjs` point to `scripts/jarvis-mcp-stdio.mjs`). Referenced only in `README.md:96`. | **Needs My Decision** (move to `server/integrations/mcp-stdio.js` as listed in Phase 2 vs remove in favor of `scripts/jarvis-mcp-stdio.mjs`) |
| *(Verified LIVE — keep)* | `server/start.js` (`package.json`), `src/main.jsx` (`index.html`), `server/platform/linux/kwin_window_action.js` (called by `kwin_window_bridge.py:55`), `server/cloudTTS.js` / `server/imageIngestion.js` / `server/modelRouterService.js` (tested by dedicated test files), `server/plugins/jarvis-telemetry/index.js` (plugin dir + tests). | **Keep** |

---

## (b) Proposed Folder Moves (Phases 2 & 3)

### Phase 2: `server/` Restructure (`75` surviving root files -> `7` responsibility folders)

*No large files (`routes/chat.js`, `browser/engines.js`, etc.) will be split; file moves via `git mv` only, one group per commit, with all imports and `import.meta.url` / `__dirname` paths updated.*

- **`server/core/` (`23` files):**
  `index.js`, `start.js`, `config.js`, `store.js`, `registry.js`, `router.js`, `runEngine.js`, `orchestrator.js`, `toolExecutor.js`, `toolRuntime.js`, `toolSchema.js`, `toolFilter.js`, `apiToolRun.js`, `workflowEngine.js`, `scheduler.js`, `reminders.js`, `systemMetrics.js`, `systemModules.js`, `capabilityStatus.js`, `agentManager.js`, `staticServer.js`, `streamUtils.js`, `hudManager.js`
- **`server/brain/` (`16` files):**
  `modelRouting.js`, `modelRouterService.js`, `modelPool.js`, `modelDelegation.js`, `modelToolLoop.js`, `providerClient.js`, `providerPresets.js`, `brainService.js`, `brainSources.js`, `brainWorkflow.js`, `credentialPool.js`, `contextAssembler.js`, `skillsEngine.js`, `webAiProvider.js`, `browserProvidersConfig.js`, `cliAgentBridge.js`
- **`server/memory/` (new):**
  Move `embed` and `vectorSearch` out of `extendedAdapters.js` (28 lines) into `server/memory/vectorStore.js`, and `searchMemory` out of `systemModules.js` (51 lines) into `server/memory/memorySearch.js` (keeping remaining adapter/system exports in `integrations/extendedAdapters.js` and `core/systemModules.js`, and updating callers directly — no barrel files). *(Confirm in Needs My Decision if you prefer keeping those functions in place instead of extracting now.)*
- **`server/safety/` (`8` files):**
  `approvalPolicy.js`, `approvalExpiry.js`, `approvalContinuation.js`, `toolPolicy.js`, `requestSecurity.js`, `idempotency.js`, `spendPolicy.js`, `executionTier.js`
- **`server/voice/` (`9` files):**
  `voicePipeline.js`, `sttProvider.js`, `cloudSTT.js`, `cloudTTS.js`, `tts.js`, `ttsProvider.js`, `vadProvider.js`, `wakeWordProvider.js`, `audioIo.js`
- **`server/perception/` (`5` files):**
  `screenUnderstanding.js`, `cameraUnderstanding.js`, `perceptionProvider.js`, `imageIngestion.js`, `visionState.js`
- **`server/integrations/` (`14` files):**
  `mcpBridge.js`, `mcpDiscovery.js`, `mcp-stdio.js` *(if kept)*, `composioAdapter.js`, `spotify.js`, `liveAdapters.js`, `extendedAdapters.js`, `pluginManager.js`, `mediaGeneration.js`, `researchWorkflow.js`, `morningBriefing.js`, `projectIntelligence.js`, `deviceBridge.js`, `themeBridge.js`
- **Existing folders kept in place:** `server/platform/`, `server/browser/`, `server/routes/`, `server/plugins/`, `server/data/`

#### External Entrypoints & Path-Depth Updates Required in Phase 2
1. **External paths:** `package.json` (`start`, `dev:server` -> `server/core/start.js`), `scripts/dev.mjs:70` & `scripts/smoke.mjs:12` (`server/core/index.js`), `scripts/aegis-jarvis.service:14` (`ExecStart=.../server/core/index.js`), `scripts/bench-brain.mjs`, `scripts/verify-live.mjs`, `scripts/verify-vision.mjs`, `scripts/verify-voice.mjs`, `scripts/verify-voice-components.mjs`, `scripts/jarvis-mcp-stdio.mjs`, and `tests/*.test.mjs`.
2. **`import.meta.url` / `__dirname` depth fixes (`12` files moving 1 level deeper):**
   - Pointing to `server/data/` or `server/plugins/`: `store.js`, `brainSources.js`, `mediaGeneration.js`, `pluginManager.js` (adjust `./data` -> `../data`, `./plugins` -> `../plugins`)
   - Pointing to repo root / `dist/` / `public/` / `jarvis_hud.py`: `config.js`, `projectIntelligence.js`, `staticServer.js`, `toolExecutor.js`, `hudManager.js`, `mcpBridge.js`, `cliAgentBridge.js`, `systemModules.js` (adjust `..` -> `../..`).

### Phase 3: `tests/` Restructure & Hygiene

1. **Mirror `server/` layout in `tests/` via `git mv`** (updating imports + `testHelper.mjs` / `plugin-manager.test.mjs` paths):
   - `tests/core/` (`api-tool-run`, `capability-status`, `capabilityStatus`, `config`, `reminders`, `router-performance`, `run-engine`, `run-recovery`, `scheduler`, `static-server`, `store-migration`, `store-pruning`, `store-security`, `system-modules`, `tool-contract`, `tool-executor`, `toolFilter`, `tool-runtime`, `untestedModules`, `workflow-engine`)
   - `tests/brain/` (`brain-sources`, `brain-workflow`, `cli-agent-bridge`, `contextAssembler`, `credential-pool`, `model-delegation`, `model-router-service`, `model-routing`, `model-tool-loop`, `neural-brain-bridge`, `ollama-dual-models`, `providerClient`, `skills-engine`, `warmup-guard`)
   - `tests/memory/` (`extended-adapters`, or split/keep alongside `tests/integrations/` depending on `memory/` decision)
   - `tests/safety/` (`approval-continuation`, `approval-expiry`, `approval-policy`, `chat-approval-action`, `idempotency`)
   - `tests/voice/` (`audio-io`, `audio-routing`, `cloud-tts`, `stt-provider`, `tts-provider`, `vad-provider`, `voice-ack`, `voice-engine`, `voice-hud-island`, `voice-pipeline`, `voice-routes`, `voice-safety`, `wake-word`)
   - `tests/perception/` (`camera-understanding`, `cloud-perception`, `image-ingestion`, `perception-provider`, `resource-budget`, `screen-understanding`, `screen-vision-write-tools`, `test-env`, `timeout-nan`, `untrusted-content`, `vision-timeout`, `vision-ui-voice`)
   - `tests/integrations/` (`caelestia-theme`, `composio-adapter`, `integration-events`, `media-generation`, `music-streaming`, `plugin-manager`, `spotify-playback`)
   - `tests/browser/` (`autonomous-browser-dm`, `browser-manager`, `browser-patchright-handoff`, `browser-resume-action`, `website-browser-routing`, `whatsapp-messaging`, `youtube-play`)
   - `tests/platform/` (`linux-audio`, `linux-clipboard`, `linux-input`, `linux-media`, `linux-screen`, `platform-apps`, `window-targeting`)
   - `tests/routes/` (`routes`, `sse-streaming`)
   - `tests/` root (cross-cutting / HUD / frontend): `testHelper.mjs`, `test_jarvis_hud.py`, `toggle-jarvis.test.mjs`, `knowledge-graph-core.test.mjs`, `phase1-phase2-fixes.test.mjs`, `phase2-phase3-foundations.test.mjs`, `runtime-bugs-fixes.test.mjs`.
   - Verify `npm test` (`JARVIS_TEST=1 node --test tests server src`) recursively discovers every `.test.mjs` file across nested `tests/*/` folders (all `437` tests).
2. **Phase 3 Test Hygiene & Root Causes:**
   - **Fix `tests/store-migration.test.mjs`**: honor `process.env.JARVIS_DATA_DIR` (or use a temp dir with `JARVIS_DATA_DIR` / backup restore) instead of overwriting real `server/data/state.json`.
   - **Fix `tests/toggle-jarvis.test.mjs`**: call `t.skip('~/.config/hypr/hyprland.conf not present in this environment')` when `hyprland.conf` does not exist (and similarly guard `hyprland.lua` if absent).
   - **Guard `tests/static-server.test.mjs`**: skip SPA/dist-dependent assertions when `dist/index.html` is absent (so `npm test` passes cleanly on fresh checkouts before `npm run build`, as in `.github/workflows/ci.yml`).
   - **Fix `tests/cli-agent-bridge.test.mjs:40`**: use `os.tmpdir()` instead of `PROJECT_ROOT` for `.test-mcp-env-*` so interrupted runs never leave dirty dirs in the repo.
   - **Verified already passing in current baseline:** `model-tool-loop.test.mjs` (`windows__focus in toolSpecs`), `tool-contract.test.mjs` (`local API accepts local frontend origins...`, though lines 34–48 have nested `test()` inside `test()` which we can inspect/clean), and `resource-budget.test.mjs` (`WP6: Resource budget...`).
3. **`.gitignore` hardening:** ensure `dist/`, `server/data/*`, `*.db`, `*.log`, `.agents/`, `agent/`, `.remember/`, `opencode.json`, `.opencode.json`, and untracked `.claude/` packs are ignored.

---

## (c) Risks & "Needs My Decision"

### Risks
1. **Relative path depth regressions (`import.meta.url` / `__dirname`)**: Moving `config.js`, `store.js`, `staticServer.js`, `hudManager.js`, `toolExecutor.js`, `brainSources.js`, `mediaGeneration.js`, `pluginManager.js`, `projectIntelligence.js`, `mcpBridge.js`, `cliAgentBridge.js`, `systemModules.js` changes relative paths to `server/data/`, `server/plugins/`, `dist/`, `public/`, and `jarvis_hud.py`. Mitigation: explicit per-file updates + `npm run build` + `npm test` + smoke verification after each group commit.
2. **Route imports (`server/routes/*.js`)**: All 4 route modules (`brain.js`, `chat.js`, `device.js`, `system.js`) repeat ~47 imports from `../` — missing any single import will fail module load. Mitigation: script-verify all import targets resolve before each commit.
3. **Test directory recursion**: Confirm `JARVIS_TEST=1 node --test tests server src` discovers all nested `tests/**/*.test.mjs` files on Node v26 without changing total test count (`437`).
4. **Live `server/data/state.json` state**: `tests/store-migration.test.mjs` overwrote `server/data/state.json` with test data (`muse-spark-1.2`, `nemotron-3-nano-omni`) during the baseline run before we inspect/fix it in Phase 3.

### Needs My Decision
1. **`.claude/` (`200` tracked files)**: Confirm untracking (`git rm -r --cached` + `.gitignore`) of ALL `200` remaining files in `.claude/agents/`, `.claude/commands/`, `.claude/skills/`, `.claude/proven-config*`, and `.claude/settings.json.bak-*` (keeping `.claude/settings.json` tracked). Also confirm whether to clean `.claude/settings.local.json` (currently untracked/ignored, still lists `"claude-flow"`).
2. **`.agyignore` / `.geminiignore`**: Untrack (`git rm --cached` + `.gitignore`) vs delete (`git rm`)?
3. **`playwright` (`package.json`) & `scripts/generate-insta-reel.mjs`**: Move `generate-insta-reel.mjs` and `generate-insta-video.mjs` to `scripts/extras/`, and confirm whether to **keep** `playwright` for `scripts/extras/generate-insta-reel.mjs` or **remove** `playwright` from `package.json`.
4. **`dotenv` (`package.json`)**: Zero imports anywhere (`server/config.js` parses `.env` manually). Confirm removing `dotenv` from `package.json`.
5. **Dead/duplicate files needing sign-off**:
   - `server/platform/linux/overlay_hud.py` and `server/platform/linux/shortcut.py` (unused KDE `kglobalaccel` scripts): delete vs keep?
   - `server/mcp-stdio.js` (unimported; superseded by `scripts/jarvis-mcp-stdio.mjs`, though cited in `README.md:96`): delete vs move to `server/integrations/mcp-stdio.js`?
   - `CURRENT_CAPABILITIES.md`, `docs/CODEBASE_AUDIT_AND_PHASE_STATUS.md`, `docs/REAL_AUDIT_STATUS.md`: archive to `docs/archive/` now vs leave until Phase 4?
6. **`server/memory/` extraction**: Confirm extracting `embed`/`vectorSearch` from `server/extendedAdapters.js` and `searchMemory` from `server/systemModules.js` into `server/memory/` (vs moving whole files only and deferring `memory/` split).
