# App locale defaults

The app ships Russian as its default active language; English remains the fallback and source locale.

## Default active locale

[[src/shared/i18n/config.ts#DEFAULT_ACTIVE_LOCALE]] is `"ru"`: a fresh profile boots with the Russian shell, while English stays the source and fallback locale for missing keys.

The startup locale resolves as: persisted `hermes-locale` in localStorage → main-process locale → `DEFAULT_ACTIVE_LOCALE` ([[src/renderer/src/components/I18nProvider.tsx#I18nProvider]]). A saved user choice always wins, so existing installs keep their picked locale.

The default-locale flip changes rendered strings in tests that assert English copy. Test files that pin English UI text seed `hermes-locale` in localStorage via `vi.hoisted` before the [[src/renderer/src/components/I18nProvider.tsx#I18nProvider]] module captures its initial locale at import time — module-level `setLocale` calls alone are overwritten by the provider's mount effect.

## Test-environment storage shim

Node 26 exposes an experimental `localStorage` global that is `undefined` without `--localstorage-file`, and vitest only copies a window key when it is absent from the Node global — so jsdom's storage never reaches tests.

[[src/renderer/src/test/setup.ts]] re-exposes jsdom's `localStorage`/`sessionStorage` on `globalThis` when the Node one is undefined. This repaired the previously-failing localStorage-dependent tests (Persian persistence, chat layout totals, and others).