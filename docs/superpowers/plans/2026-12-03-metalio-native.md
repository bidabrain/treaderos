# Metalio Native Adaptation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement task-by-task. Track steps with checkboxes.

**Goal:** Complete native Metalio support including frontlight, RTC and pickup wake without changing Pico behavior.
**Architecture:** Keep pins and lifecycle in the board implementation. Add reusable IDF chip drivers and a main-loop callback for JS frontlight settings; retain the established EPDiy S31 backend.
**Tech Stack:** ESP-IDF 6.1, C, QuickJS, Python unittest/host C harnesses.
**Spec:** `docs/superpowers/specs/2026-12-03-metalio-e-ink4-plus-native-design.md` (approved 2026-12-03).

## Global Constraints

- Native ESP-IDF, no Arduino/FreeInk runtime; hardware access only through tos_board.h.
- Metalio: S31, flash 16 MB, PSRAM octal 200 MHz, CPU 320 MHz, SD 1 bit / 20 MHz.
- Frontlight: GPIO6/7, 20 kHz / 10 bit, physical total duty <= 10%, default off.
- RTC UTC only, 2000..2099; no alarm/timer changes or automatic initialization writes.
- GPIO2 shared active-low/open-drain IRQ; pickup only in light sleep and off by default.
- Do not flash devices; do not alter yios or its toolchain; keep artifacts untested.
- Dependency installation approved into repository-local ignored environment.

## Review Focus

- Partial I2C/LEDC failures must not expose successful output or advancing invalid RTC time (tasks 2/3).
- A wake-button release must not cause immediate re-lock or a page turn (task 4).
- A shared line held low must cause bounded recovery rather than a busy sleep loop (task 4).
- Missing/corrupt frontlight preferences must leave the light off (task 3).
- Panel power failure must not commit a new differential framebuffer baseline (task 1).

### Task 1: Baseline and panel/input reliability

**Files:** Modify Metalio `board.c`; `drivers/epdiy/src/render.c`, `epd_board.h` as needed; add `tools/board_tests/` harness.
**Interfaces:** Add optional `EpdBoardDefinition.power_ready` checked before drawing; missing callback means existing behavior. Metalio release-drive clears OE/MODE/VCOM and poweron restores them. Synchronize expander output updates and key events.

- [x] Create local Python environment and install IDF core requirements, reusing existing compilers/CMake/Ninja. Run baseline Metalio build and record pre-existing failures.
- [x] Add failing production-code harness cases for failed panel power and release/re-enable; run with `python3 tools/board_tests/run.py`.
- [x] Implement power-state checks and error propagation without changing Pico callback behavior; verify harness and firmware compilation.

### Task 2: RTC driver

**Files:** Create `drivers/pcf8563/{CMakeLists.txt,include/pcf8563.h,pcf8563.c}`; update Metalio board/CMake; add RTC host harness and SDK stubs under `tools/board_tests/`.
**Interfaces:** `pcf8563_init(bus, addr, hz, handle*)`, `pcf8563_get(handle, int64_t*)`, `pcf8563_set(handle, int64_t)`. Board get/set delegate, absent device remains optional.

- [x] Write failing tests compiling the production driver: valid leap date and UTC, invalid BCD/calendar/century/VL/STOP/TEST bits, out-of-range set performs no writes, TEST1 refuses, partial write retains STOP, trusted set clears TESTC and verifies readback.
- [x] Run `python3 tools/board_tests/run.py rtc` and observe missing-driver failure.
- [x] Implement driver and board integration; rerun all host tests, expect success.

### Task 3: Frontlight driver and system settings

**Files:** Create `drivers/frontlight_pwm/` driver; extend `tos_board.h`, both boards, `tos_js.h/.c`, `tos_net.h/.c`, launcher and main; adapt render net stub.
**Interfaces:** board `frontlight_get/set` using enabled/brightness/warmth state; JS `tos_js_set_frontlight(get,set)` callbacks; launcher-only `os.frontlight.get/set`. Preferences use existing `config.json` with presence fields encoded as existing settings do.

- [x] Write failing driver tests for 10% cap, cold/warm endpoints, low brightness split, invalid input, LEDC errors and off/restore; write launcher/render checks for unavailable capability and preference defaults.
- [x] Run host tests, observe expected failures; implement native LEDC driver and optional board API.
- [x] Add callbacks in JS (no board dependency), main registration and preference restore; launcher display settings entry and controls. Save SD config only, preserve preferences during sleep.
- [x] Run host tests plus existing application/render checks; expect all relevant checks pass.

### Task 4: Shared IRQ pickup wake and sleep lifecycle

**Files:** Extend `drivers/sc7a20h/{include/sc7a20h.h,sc7a20h.c}`; Metalio board; production-code host sleep harness.
**Interfaces:** generic SC7A20H IRQ electrical mode setter, motion-source read and disable; existing high-active defaults retained. Board controls the shared GPIO2 wake source and suspends key consumption with an acknowledged handshake.

- [x] Add failing tests for open-drain/active-low register values, latched-source read before acknowledgement, disarm; sleep cases cover stuck line, I2C errors, volume-only wake, pickup disabled/enabled and consumed power release.
- [x] Run harness; implement SC7A20H API and board lifecycle including frontlight off/restore and bounded failure recovery.
- [x] Verify all host cases; build both board targets.

### Task 5: Verification and delivery

**Files:** Board README, `docs/BUILD.md`, `docs/BOARDS.md`, `docs/APP_GUIDE.md`, approved spec status and verification notes.

- [x] Run focused host suite, app checks and existing render checks where supported; record all actual failures separately from hardware-pending checks.
- [x] Build Metalio and Read Pico, inspect S31 image and hash artifacts; package the existing 0x2000 full and 0x10000 upgrade test images.
- [x] Independently review the complete diff against spec, fix important findings with regression tests, then rerun affected checks.
- [x] Document exact build reproduction, artifacts and hardware acceptance steps; retain untested label and do not flash.

## Execution record

Native execution in this session. Work is isolated on `codex/metalio-native-adaptation` in the current checkout; the initially untracked approved design is preserved. No extra handoff approval is needed because the user explicitly confirmed implementation and dependency installation.
