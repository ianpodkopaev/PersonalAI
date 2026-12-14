# PersonalAI (Hermes Desktop) — установка на Mac, сборка и полный план тестирования

Шаги пронумерованы, выполняются по порядку; при первой неудаче — стоп, дальше не переходить.
Репозиторий копируется с USB-накопителя на Mac, собирается локально, после чего
проходит полный конвейер тестирования (юнит-тесты → lint/проверка типов → упаковка → живой UI).

Проверено по репозиторию: скрипты в `package.json`, `electron-builder.yml`,
порядок задач в `.github/workflows/ci.yml`, `scripts/drive-live-regression-suite.js`.

## Дедлайны основных вех

Старт 01.12.2026, финиш 04.12.2026 (D1–D4 = 01.12–04.12). При сдвиге — сдвигать все дедлайны целиком, порядок не менять.

| Веха | Дедлайн |
|------|---------|
| Разделы 1–2: настройка накопителя + предварительные требования | 01.12, утро |
| Раздел 3: установка + статические проверки зелёные | 01.12, конец дня |
| 4.1–4.4: рабочий билд (dev-smoke + build:unpack) | 02.12, до обеда |
| 4.5–4.7: приёмка, чат round-trip, визуальная регрессия | 02.12, конец дня |
| 4.8: пайплайн офисных документов | 03.12, конец дня |
| 4.9–4.10: матрица интеграций + идентичность | 03.12, конец дня |
| 4.11: полный конвейер и подпись | 04.12, конец дня |

---

## 1. Аппаратная часть и репозиторий на диске

### 1.1 Адаптер и носитель
- [ ] Адаптер USB Type-C → Type-A (порт на стороне Mac — Type-C).
- [ ] USB-накопитель с репозиторием `hermes-desktop`.

### 1.2 Перенос репозитория
- [ ] Подключить накопитель, проверить монтирование: `ls /Volumes/`
- [ ] Скопировать (пропустить `node_modules/`, он привязан к конкретному компьютеру):
  ```bash
  /bin/mkdir -p ~/git
  cp -R "/Volumes/<DRIVE>/hermes-desktop" ~/git/
  ```
  Если что-то пошло не так (сломанные символьные ссылки, потерянные права доступа): `rsync -av --exclude node_modules "/Volumes/<DRIVE>/hermes-desktop/" ~/git/hermes-desktop/`
- [ ] Проверка: `ls ~/git/hermes-desktop` показывает `package.json`, `electron-builder.yml`, `src/`, `tests/`.

## 2. Предварительные требования

### 2.1 Инструменты сборки
- [ ] Node ≥ 20 (рекомендуется 22 LTS): `node -v`. Если Node нет: установить Homebrew, затем `brew install node`.
- [ ] `xcode-select --install` (clang для нативных сборок, например better-sqlite3).
- [ ] `uv` (для MCP-серверов Word/Excel/PowerPoint, раздел 4.9): `curl -LsSf https://astral.sh/uv/install.sh | sh`.

### 2.2 Окружение
- [ ] Определить HERMES_HOME. Для тестов — свежий изолированный домашний каталог: `export HERMES_HOME=$(mktemp -d -t hermes-test)`.
- [ ] Доступ в сеть — при первом запуске скачивается и устанавливается агент Hermes.

## 3. Установка и статические проверки (в порядке, как в CI)

CI (`.github/workflows/ci.yml`) выполняет шаги в этом порядке — повторяем его локально,
чтобы сбой на каком-либо шаге не удивил на этапе сборки:

### 3.1 Установка
```bash
cd ~/git/hermes-desktop
npm install    # postinstall: electron-builder install-app-deps (пересобирает нативные модули)
```
- [ ] Завершается с кодом 0; better-sqlite3 сообщает о рабочем предрасстроенном бинарнике или компилируется.

### 3.2 Аудит производственных зависимостей
```bash
npm run audit:prod
```

### 3.3 Проверка типов
```bash
npm run typecheck        # проект node + web
```

### 3.4 Юнит-тесты (Vitest, ~200 Suites)
```bash
npm test                 # vitest run --maxWorkers=4
```
- [ ] Все зелёные до какого-либо шага сборки.

### 3.5 Lint
```bash
npm run lint             # eslint --max-warnings=0
```

## 4. Сборка и полный конвейер тестирования

### 4.1 Смоук-тест в dev-режиме (без упаковки)
```bash
npm run dev
```
- [ ] Открывается окно Electron, виден онбординг, нет цикла падения в консоли.
- [ ] Установка агента Hermes при первом запуске завершается (после этого проверить структуру `HERMES_HOME`).
- [ ] Чисто выйти (вариант `npm run dev:fresh` использует одноразовый HERMES_HOME).

### 4.2 Статическая сборка (`typecheck` + сборка electron-vite)
```bash
npm run build            # out/main, out/preload, out/renderer
```
- [ ] В `out/` есть скомпилированные main/preload/renderer. Именно это превьюзирует `npm run start` (`electron-vite preview`).

### 4.3 Сборка в неупакованный каталог (самый быстрый способ получить настоящий app)
```bash
npm run build:unpack     # electron-builder --dir → dist/mac-arm64/ или dist/mac-x64/
```
- [ ] Существует `dist/mac-arm64/PersonalAI.app` (Mac на arm64). Запустить:
  ```bash
  open "dist/mac-arm64/PersonalAI.app"
  ```
- [ ] При первом запуске: правый клик → **Открыть** (сборка без нотаризации; ожидание сообщения Gatekeeper «неизвестный разработчик» — нормальная ситуация).

### 4.4 Сборка DMG
```bash
npm run build:mac        # electron-vite build + electron-builder --mac
```
- [ ] ⚠️ В `electron-builder.yml` стоит `notarize: true`. Без учётных данных Apple-разработчика шаг DMG **упадёт**. Для локального тестирования либо:
  - принять артефакт `build:unpack` как результат (рекомендуется), либо
  - временно выполнить с `CSC_IDENTITY_AUTO_DISCOVERY=false`.
- [ ] При успехе: `dist/hermes-desktop-<ver>-arm64.dmg`. Монтировать, перетащить app в /Applications, запустить, выйти, запустить снова из /Applications.

### 4.5 Приёмка установки
- [ ] Приложение запускается из /Applications; имя иконки — «PersonalAI».
- [ ] Запросы разрешений на камеру/микрофон появляются **только** при использовании функции (строки entitlement находятся в `extendInfo`).
- [ ] Выход через меню; при повторном запуске нет повторной установки при первом запуске.

### 4.6 Чат round-trip (локальная модель или предоставленный ключ)
- [ ] В Settings → Providers добавить провайдера + модель.
- [ ] Отправить сообщение, убедиться: стриминг начался, получен полный ответ, сессия сохраняется после выхода/повторного запуска.
- [ ] Проверка битого маршрута: настроить модель с недействительным base URL (например, `http://127.0.0.1:9/v1`) и убедиться, что получено чистое сообщение об ошибке, а не crash.

### 4.7 Живая визуальная регрессия (CDP-управление, настоящий UI)
```bash
ENABLE_CDP=1 CDP_PORT=19333 npm run dev &
node scripts/drive-live-regression-suite.js \
  --modes=local \
  --report=.sandbox/live-visual-regression/latest.json
```
- [ ] Свит управляется реальным composer, экраном сессий, выбор модели, ввод файлов и делает скриншоты через Chrome DevTools Protocol (`scripts/e2e-attach.js`).
- [ ] В `--modes` можно добавить `remote,ssh`, если gateway доступен; `--paste-image=<путь>` проверяет ввод изображений.
- [ ] Перед подписью проверить `latest.json` + скриншоты на регрессии макета.

### 4.8 Пайплайн офисных документов (MCP-серверы: word/excel/powerpoint)
- [ ] В Capabilities → MCP добавить три stdio-сервера (режим JSON):
      powerpoint: `uvx --from office-powerpoint-mcp-server --with mcp<2 ppt_mcp_server`
      word:       `uvx --from office-word-mcp-server word_mcp_server`
      excel:      `uvx excel-mcp-server stdio --allow-dir <home>`
- [ ] **Тест** каждой строки → баннер `connected · <количество инструментов>`.
- [ ] Задача для агента: «создай report.docx с заголовком, списком и сноской; budget.xlsx с формулами =SUM и цветовой шкалой; slides.pptx на 2 слайда с буллетами и столбчатой диаграммой» — затем убедиться, что файлы открываются и содержимое цело.
- [ ] Известные особенности API: у `word.add_paragraph` сначала нужен `create_document`; индексы слайдов у `powerpoint` нумеруются с нуля; `presentation_id` — поле внутри каждого JSON-объекта; пути в excel относительны к `--allow-dir`.
- [ ] Открытие на стороне приложения: `src/main/office-start.ts` (покрыто `tests/office-start.test.ts`) запускает офисное приложение ОС для документа — убедиться, что на Mac оно корректно вызывает нужное приложение без падения процесса Electron.

### 4.9 Матрица интеграций провайдер/MCP/registry
- [ ] MCP: добавить → редактировать (Visual + JSON-режимы, смена имени, тумблер enabled) → тест → удалить, согласно `lat.md/mcp-servers.md`.
- [ ] Remote/SSH-режим (по желанию): указать профиль на gateway (`remoteUrl` + токен), убедиться, что добавление/удаление MCP проксируется на `/api/mcp/servers`, а чат идёт через gateway.
- [ ] OAuth-вход (Nous): `scripts/drive-nous-chat.js` через CDP ведёт настоящий round-trip в Nous Portal — бэкап конфигурации, смена модели, отправка, проверка ответа, восстановление.
- [ ] Выбор модели: рабочая модель, модель с битым маршрутом, отображение длины контекста, тумблер reasoning-effort.

### 4.10 Обновления и идентичность
- [ ] `tests/macos-signing.test.ts` / `packaging-identity.test.ts` проходят из раздела 3.4 (они защищают инварианты подписи/идентичности).
- [ ] UI прогресса обновления: при необходимости вручную проверить поведение `tests/updater-progress.test.ts`, симулировав проверку новой версии (или довериться CI; вручную — по желанию).
- [ ] Убедиться, что `dev-app-update.yml` + `appId com.nousresearch.hermes` согласуются с результатом сборки.

### 4.11 Полный отчёт по конвейеру и подпись
Выполнить всю цепочку за одну сессию, сохраняя вывод каждого гейта:
```bash
npm install && npm run audit:prod && npm run typecheck && npm test && npm run lint \
  && npm run build:unpack && open "dist/mac-arm64/PersonalAI.app" \
  && ENABLE_CDP=1 CDP_PORT=19333 npm run dev & \
     node scripts/drive-live-regression-suite.js --modes=local
```
- [ ] Все гейты зелёные; к отчёту прикреплён регрессионный отчёт `latest.json`.
- [ ] Записать: версию macOS, архитектуру, версию Node, собран ли DMG или использован `--dir`, и какой использован обход Gatekeeper.
- [ ] Артефакты на диске: `/Applications/PersonalAI.app`, артефакты в `dist/`, регрессионный отчёт и демо-файлы офисных документов (report.docx, budget.xlsx, slides.pptx).

### 4.12 Fat-бандл Mac App Store (embedded-runtime)
Собрать и проверить «один кнопкой»-бандл (hermes-runtime + qwen4 + belcal/belmail + VPN). Билдер рассчитан на **полностью офлайн-сборку**: всё, что раньше качалось из сети, прешивлено в `macbuild/` (inventарь — в `scripts/build-embedded-runtime.sh`, шапка `--help`):
```bash
npm run build:embedded-runtime -- --force   # требует только git+curl (для сетевых fallback-веток); uv уже в macbuild/bin
```
- [ ] `macbuild/` содержит полный офлайн-набор: `hermes-agent-main.zip` (исходники агента, синхронны с `PINNED_INSTALL_COMMIT`), `openconnect-master.zip`, `brew-bottles/<platform-key>/` (бутлы openconnect-депов + ripgrep/ffmpeg — ключ выбирается по `sw_vers`). **ВАЖНО:** Homebrew больше не публикует `arm64_sonoma`-бутлы для ряда формул (gnutls, automake, pkgconf, p11-kit, ffmpeg, lame, ripgrep) — на macOS 14 полный офлайн-набор собрать нельзя, билдер это детектит (bottle_closure_complete) и деградирует до `brew install` (нужна сеть один раз). На macOS 15/26/27+ все 4 ключа полные (34 бутла). Также: `vpnc-script` (sha256=пин), `ollama-darwin.tgz` (sha256=пин), `ollama-models/` (предзаполненный OLLAMA_MODELS-стор), `cpython-*.tar.gz`, `node-v26*-darwin-arm64.tar.gz`, `wheels/` (61 whl, mcp 2.3.0) + `wheels-belcal/` (45 whl, mcp 1.30.0 — раздельно, т.к. мажоры mcp конфликтуют), `npm/node-modules/` (js-yaml/semver/argparse), `belmcp/`, `chrome-mac-arm64.zip` (sha256=пин из `pm/lock.json` агента, CfT 158.0.8127.88), `playwright-browsers/` (chromium-1223 + headless shell + ffmpeg — для dev-playwright репозитория), `cua-driver-darwin-universal.tar.gz` (sha256=пин, стор-запись `tools/cua-driver-0.52.0-darwin-arm64/`), `bin/uv`+`uvx`. Билдер каждый шаг берёт из `macbuild/` первым приоритетом; сетевые ветки — только fallback.
- [ ] `npm run check:macbuild` — прелётный верификатор `macbuild/` (запускать везде: и на staging-машине, и на build-Mac): сверяет sha256-пины (ollama-тарбол и vpnc-script — из билдера; CfT chrome и cua-driver — из `pm/lock.json` внутри `hermes-agent-main.zip`), наличие всех тарбаллов/бутлов/колёс, целостность модели: все 2956 digest-менифестов резолвятся в блобы. Ожидание: `0 failed` (+1 известный warn про sonoma-бутлы).
- [ ] Транспортировка `macbuild/` на build-Mac — **не через git** (35 GB навсегда сели бы в историю): exFAT-флешка или rsync по LAN. exFAT не поддерживает symlink, поэтому копировать командой `rsync -rl --copy-links` (7 symlink-файлов macbuild станут обычными файлами — это безопасно: манифест модели это JSON, `.bin`-шимы npm не используются как CLI, Chrome-фреймворк грузится по пути). Флешка проверена верификатором: `28 checks passed, 0 failed`. Колёса: 64 в `wheels/` (61 резолвнутых + setuptools/wheel/**packaging** — колёса PEP 517-бэкенда обязательны, wheel 0.48 тянет packaging>=24.0) и 45 в `wheels-belcal/`.
- [ ] **Сборка с отключённой сетью** проходит без ошибок (проверить, отключив сеть на build-Mac): все шаги закрываются из `macbuild/`; в логе нет curl-ошибок, кроме ожидаемых warn-фолбэков. Офлайн-резолв Python-слоёв доказан на staging-машине: `uv pip install --no-index --find-links` ставит полный closure агента (editable, 125 пакетов) и belcal (94 пакета) для `aarch64-apple-darwin`/cp311 только из прешивных колёс.
- [ ] `resources/embedded-runtime/manifest.json` содержит agentCommit, `ollamaModel`, `hasBelcal`, `hasOpenconnect`; `du -sh resources/embedded-runtime` ≈ 35+ GB (с моделью; без неё — `EMBED_SKIP_MODEL=1`).
- [ ] `ollama-models/manifests` непустой; бинарник `ollama/ollama` запускается (`ollama/ollama --version`).
- [ ] `openconnect/bin/openconnect --version` работает (проверить dylib-замыкание; на «голой» Mac без Homebrew — тот же бинарник из .app). Рядом лежит `openconnect/vpnc-script` (executable; sha256 = пин из `scripts/build-embedded-runtime.sh`) — openconnect собираётся из исходников с `--with-vpnc-script`, а путь к скрипту запечён в бинарник только путь сборочной машины, поэтому приложение всегда передаёт `--script=<забандленный>`.
- [ ] `npm run build:mas` упаковывает бандл: внутри `.app` есть `Contents/Resources/embedded-runtime`. ⚠️ Если electron-builder отвергнет `extraResources` внутри блока `mas:` — перенести его на уровень `mac:` (не проверено на Linux).
- [ ] Первый запуск в песочнице: установка проходит 7 шагов **без сети**; в контейнере (`~/Library/Containers/com.sh9f8qsvaw.personalai/Data/.hermes/`) появились `hermes-agent/`, `ollama/`, `ollama-models/`, `openconnect/`, `tools/`, `belcal/`, `python/`, `node/`, `playwright-browsers/`. В `tools/` лежит и стор-запись агента `chromium-1254/` (CfT chrome из `macbuild/chrome-mac-arm64.zip` + маркер `INSTALLATION_COMPLETE`) — агентский browser-tools не должен ничего докачивать при первом запуске.
- [ ] Bundled Ollama поднят: `curl http://127.0.0.1:11434/api/version` отвечает, `ollama list` показывает модель; чат round-trip на локальной модели работает (4.6).
- [ ] В `config.yaml` контейнера есть `mcp_servers: belcal/belmail`; credentials (BELCAL_USER/BELCAL_PASSWORD/BELCAL_SERVER) вводятся через MCP UI — в бандл они не кладутся; календарь/почта отвечают.
- [ ] VPN подключается через забандленный openconnect (абсолютный путь в `ps`, не `/usr/bin`); в `ps` у openconnect виден `--script=…/openconnect/vpnc-script`, после подключения появляются маршруты туннеля (`netstat -rn | grep <vpn-подсеть>`) — это доказывает, что забандленный vpnc-script отработал (ему нужны `/sbin`, `/usr/sbin` в PATH — они там есть).
- [ ] При выходе из приложения bundled ollama останавливается (порт 11434 освобождается; свой системный Ollama не затрагивается).

## Известные риски
- **Нотаризация строго падает** без учётных данных Apple → по умолчанию использовать артефакты `build:unpack` для локального подписания (4.4).
- **CDP-свит имеет Windows-ориентированные значения по умолчанию** (в его doc-комментариях `$env:` и Windows-пути) — передавать `--modes=local` и явные пути `--report`/`--paste-image`; если в проверке захардкожен Windows-путь, откатиться на ручной чат round-trip из 4.6 и пометить это в отчёте.
- **Установка агента при первом запуске требует сети** — выполнить раздел 4.1 до какого-либо тестирования без сети.
- Сервер Excel видит только файлы под `--allow-dir`; убедиться, что этот каталог покрывает место, куда агент сохраняет.
- **Fat-бандл весит 35+ GB** (34 GB — модель qwen4): загрузка TestFlight тяжёлая; для быстрых итераций использовать `EMBED_SKIP_MODEL=1` (тонкий бандл), модель добавлять после проверки остального конвейера. Лимит приложения в Mac App Store — 200 GB, так что вариант с моделью допустим.
- **NVFP4-тег модели на arm64**: `macbuild/ollama-models/` — предзаполненный стор (тянулся на Linux, ollama 0.40.21); шаг 8 билдера проверяет его загрузку на build-Mac через serve+`ollama list`. Если Metal не примет NVFP4-веса — заменить контент стора на совместимый тег (`EMBED_OLLAMA_MODEL=qwen4:35b-a3b-q4_K_M` + предзаполнить стор на Mac) и держать его в `macbuild/`.
- **openconnect/hermes-agent/vpnc-script без GitHub/GitLab**: всё прешивлено в `macbuild/` — билдер использует их по умолчанию (приоритет: `EMBED_OPENCONNECT_BIN`/`EMBED_AGENT_SRC` → репозиторный `macbuild/` → `~/Documents/macbuild/` → сетевой clone тега/коммита). В GitHub-архивах нет `.git`: `hermes update` (git pull) внутри бандла работать не будет — обновления рантайма едут через обновления приложения; держите `macbuild/hermes-agent-main.zip` синхронным с `PINNED_INSTALL_COMMIT`. vpnc-script прешивлен (`macbuild/vpnc-script`, sha256=пин) — gitlab не нужен; бутлы openconnect-депов лежат в `macbuild/brew-bottles/<key>/` и разворачиваются в приватный префикс (install_name_tool+sed фикспас) без Homebrew и сети.
