# Onboarding Chrome

The first-run screens (Welcome, Install) share one cinematic shell — a dark aurora backdrop, twinkling starfield, and the БелВЭБ wordmark ([[src/renderer/src/assets/belveb-wordmark-white.svg]]) — provided by [[src/renderer/src/components/common/OnboardHero.tsx#OnboardHero]]. Titles are upright sans; the design intentionally runs dark regardless of theme.

The `.onboard-screen` CSS scope owns `color-scheme: dark`, its dark surface and text tokens, and its background colour. It never inherits saved light-theme tokens, so the first frame and every onboarding child retain the designed contrast. [[tests/onboarding-theme.test.ts]] protects that scope.

## OnboardHero

[[src/renderer/src/components/common/OnboardHero.tsx#OnboardHero]] renders the shared `onboard-*` chrome: aurora + vignette + starfield backdrop, a glowing wordmark (74:48, wider than the old emblem), an uppercase `eyebrow` label, an upright `title`, and page-specific `children` inside a reveal-on-settle body.

Props: `eyebrow`, `title`, `children`, `intro` (play the full intro), `wide` (widen the column for the installing terminal). All visual tokens live under the `ONBOARDING HERO (shared)` block in `main.css`.

The screens are `user-select: none` chrome; only `input`, `textarea`, `code`, and `[data-selectable]` stay selectable (so the install path and log can still be copied).

### Intro choreography

When `intro` is set (the Welcome screen), the wordmark fades/scales in **big in the centre**, then flies up and shrinks into its settled slot before the content cascades in.

The component holds a `phase` of `draw → settle → done`. On mount a timer at `DRAW_MS` (the `onboardEntrance` fade/scale-in finishes) measures the settled emblem slot's `getBoundingClientRect`, sets the flying logo's transform to translate/scale into that slot (slot width ÷ the flying box's 277.5px width), and switches to `settle`; a second timer at `DRAW_MS + SETTLE_MS` switches to `done`, which removes the flying overlay and runs the reveal cascade via the `[data-phase="done"]` CSS rules. `prefers-reduced-motion` skips straight to `done` with no fly.

The entrance itself is pure CSS: the flying `<img>` runs `onboardEntrance` (opacity 0 → 1, scale 0.86 → 1). The wordmark is an `<img>` of [[src/renderer/src/assets/belveb-wordmark-white.svg]] (bank asset: keep its 74:48 ratio and white fill), so it cannot be stroke-drawn like the previous inline SVG emblem.

## Welcome

[[src/renderer/src/screens/Welcome/Welcome.tsx#Welcome]] is the default first-run view. Its no-error state renders through `OnboardHero intro`.

The hero carries a localized eyebrow (`welcome.eyebrow` — "HERMES ONE" in English, "Персональный ИИ Ассистент" in Russian), subtitle, a size hint, and a single gradient start pill (`welcome.getStarted` — "Get Started" in English, "Приступить" in Russian). The SSH / remote connect pills and the Graphnosis card are gone from the hero: the only path forward is the local install. The install-error state and the SSH / remote connect panels keep the legacy `.welcome-screen` layout.

## Install progress

[[src/renderer/src/screens/Install/Install.tsx#Install]] renders the running installation through `OnboardHero` (no intro — the emblem fades in place). The old pre-install confirmation is gone: the install starts on mount; failure shows a support message and only the copy-logs action.

The progress view (`wide`) shows phase labels and an indeterminate bar while work is running; successful completion reaches 100 percent (see [[desktop-updates#Agent phases]]). It then shows then a **fixed-size** terminal log window (`.onboard-terminal`): its body has a constant height and scrolls internally, so streaming log lines never reflow the surrounding layout. The log auto-scrolls to the newest line.

Unix execution follows the [[desktop-security#Runtime security#Verified Unix bootstrap|verified bootstrap boundary]] before running downloaded code.

### Existing-install environment handoff

An adopted install wins over the exact inherited `HERMES_HOME` active during selection, preventing restart loops while preserving a different later environment override.

[[src/main/installer.ts#setHermesHomeOverride]] records a one-way fingerprint of that shadowed environment value beside the selected home. On restart, a matching fingerprint activates the saved selection only while it remains a desktop-compatible install; absent, legacy, incomplete, and later-different values keep the existing precedence.

[[tests/installer-home-override.test.ts]] covers the same-environment handoff, launch-time capture, cleartext-path minimization, legacy precedence, absent environments, later-different environments, deleted selections, and incomplete installs.

### Single-run installation

One mounted install screen starts exactly one installer run even if the active locale changes while that run is pending.

The running effect fires once on mount. A current translation reference supplies localized fallback errors without making translation identity an effect dependency, which prevents language changes from restarting installation. [[src/renderer/src/screens/Install/Install.test.tsx]] covers the invariant.

### Failure state offers only copy logs

A failed installation shows the localized support message as its title and offers only the copy-logs action — no retry or other manual fixes.

## Startup splash

The very first frame on launch is still [[src/renderer/src/screens/SplashScreen/SplashScreen.tsx]], shown by [[src/renderer/src/App.tsx#App]] while `runInstallCheck` runs. It is separate from the onboarding chrome above — see [[main-process]] for its "Switch to local mode" escape hatch.
