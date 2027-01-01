---
title: CLI для провайдеров, аккаунтов и моделей
description: Команды для конфигурации провайдеров, credential'ов, quota и каталога моделей.
---

Эти команды настраивают upstream-провайдеров, аутентифицируют аккаунты, управляют credential
pool'ами и контролируют каталог моделей, который видит Codex.

## Провайдеры

### `ocx provider <subcommand>`

Неинтерактивное управление провайдерами. Записи из registry задаются по имени; для custom-имени
нужно одновременно передать и `--adapter`, и `--base-url`.

| Подкоманда | Поддерживаемые флаги | Действие |
| --- | --- | --- |
| `list` | `--json`, `--jsonl` | Показать настроенных провайдеров и оставшиеся записи registry. `--jsonl` выводит по одному JSON-объекту настроенного провайдера на строку. |
| `add <name>` | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--default-model <model>`, `--set-default`, `--force`, `--json`, `--sync` | Сохраняет локально. `--force` разрешает перезапись; `--sync` пытается синхронизировать как при JSON, так и при текстовом выводе. |
| `edit <name>` | provider field flags, `--headers <json>`, `--json` | Изменить валидированные live-поля провайдера, не заменяя key-pool'ы. `--headers` объединяет пользовательские request-header'ы; передайте `{}` или `-`, чтобы очистить их. |
| `test <name>` | `--json` | Пробный запрос к реальному upstream model-endpoint'у. |
| `show <name>` | `--json` | Показать конфиг с замаскированными API-key'ами. |
| `remove <name>` | `--json` | Удалить не-default-провайдера; последний провайдер удалить нельзя. |
| `set-default <name>` | `--json` | Сделать существующего провайдера default. |
| `selected <name>` | `--set <ids>`, `--clear`, `--json` | Прочитать или обновить allowlist моделей провайдера. |
| `quota` | `--refresh`, `--json` | Прочитать отчёты по quota провайдеров. |
| `presets` | `--json` | Показать provider preset'ы дашборда. |
| `account-mode` | `pool`, `direct`, `--json` | Выбрать pooled или direct routing для аккаунтов Codex. |
| `import-cc-switch` | `--source <FILE>`, `--provider <id>`, `--apply`, `--restore`, `--allow-private-network`, `--json` | Предпросмотр, выборочное применение или откат провайдеров без ключей из базы SQLite (`cc-switch.db`) или JSON-файла CC-Switch. |

По умолчанию `add`, `remove` и `set-default` меняют локальную конфигурацию. Для работающего прокси добавьте `--live`, а для удаления — также `--yes`. `--sync --json` тоже пытается синхронизировать после сохранения; при сбое сохранение остаётся, код выхода ненулевой и `needsSync: true`. Флаги `--live` и `--sync` несовместимы. Pacing и snapshot/apply описаны в [английской инструкции](/reference/cli/providers-accounts/#snapshot-edit-and-apply-with-a-baseline).

```bash
ocx provider list --json
ocx provider list --jsonl
ocx provider test ark
ocx provider add anthropic --api-key sk-ant-... --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx models --provider anthropic --json
ocx models live --provider ark --json
```

`--jsonl` выводит только настроенных провайдеров: один JSON-объект на строку. Поля каждого объекта совпадают с полями элемента массива `configured` в `--json`; сводка `registryCount` не включается. Скрипты могут обрабатывать объекты построчно. Флаги `--json` и `--jsonl` нельзя использовать вместе.

:::caution[Пользовательские заголовки — не канал для учётных данных]
`--headers` предназначен для несекретных метаданных запроса — подсказок
маршрутизации, селекторов тенанта или проекта, идентификаторов трассировки. Это не
место для аутентификационных данных: валидатор отклоняет стандартные имена
заголовков с учётными данными (`Authorization`, `X-Api-Key`, `Cookie` и другие),
указывая на `apiKey` / `authMode`.

Произвольное имя вроде `X-My-Token` валидатор распознать не может, поэтому границу
соблюдает пользователь. Две причины, почему это важно:

- JSON передаётся как аргумент командной строки, поэтому секрет попадает в историю
  оболочки и в список процессов, где его прочитает любой другой процесс на машине —
  ещё до того, как CLI что-либо скроет.
- Значения заголовков сохраняются в `config.json` открытым текстом, в отличие от
  API-ключей с их собственным путём хранения и маскирования.

Для всего секретного используйте `--api-key` или вход через OAuth.
:::

### Импорт провайдеров CC-Switch без ключей

```bash
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db
ocx stop
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db --provider my-provider --apply
# Запустите прокси в другом терминале (или выполните ocx ensure), затем добавьте ключи:
ocx start
printf '%s\n' "$API_KEY" | ocx account add-key my-provider

# Отдельный сценарий отката (сначала остановите прокси; удаляет только неизменённые записи без ключей):
ocx stop
ocx provider import-cc-switch --restore
```

`ocx provider import-cc-switch` проецирует значения **только** из явного разрешённого списка несекретных полей метаданных (ID провайдеров, типы приложений, базовые URL, адаптеры и модели по умолчанию) из обычной базы SQLite или устаревшего JSON-файла CC-Switch. Байты источника и встроенной конфигурации временно считываются для сканирования входа, при этом секретные поля, произвольные отображаемые имена и комментарии TOML пропускаются на уровне байтов, никогда не декодируются в строки, не записываются и не логируются, а временные байтовые буферы обнуляются в `finally`. Узкие правила пути базового URL (`http(s)://host[:port]` с пустым путём или 1–4 сегментами API-пути в нижнем регистре `[a-z0-9._-]`, например `/v1`, `/api/v1` или `/compatible-mode/v1`) и проверки синтаксиса идентификаторов/моделей служат эшелонированной защитой и отклоняют неподходящие значения без их вывода. Исходные файлы открываются один раз с проверкой дескриптора `O_NOFOLLOW | O_NONBLOCK` и для SQLite десериализуются только для чтения в памяти без временных файлов; файлы SQLite с несколькими жёсткими ссылками (`nlink > 1`) отклоняются, чтобы проверки sidecar-файлов нельзя было обойти через альтернативный путь, а если соседний файл `-wal` или `-journal` не пуст, импорт завершается отказом и просит закрыть CC-Switch (или выполнить checkpoint базы) и повторить попытку. Импортируйте только из доверенного локального источника CC-Switch и проверяйте все выведенные ID, модели и `baseUrl` перед добавлением учётных данных:

- **Предпросмотр (по умолчанию):** требует `--source <FILE>`, ничего не записывает и сообщает число найденных, подходящих, конфликтующих и некорректных записей.
- **Применение (`--apply`):** требует `--source <FILE>` и остановленного прокси (`ocx stop`) и отклоняется на Remote Link Child. Повторите `--provider <id>` для выбора отдельных записей или укажите `--allow-private-network` для loopback и частных сетей. Даже без предварительного предпросмотра `--apply` выводит каждый импортируемый ID провайдера, модель по умолчанию и целевой URL до записи провайдеров без ключей и журнала отката `$OPENCODEX_HOME/cc-switch-provider-import-journal.json` (в `stdout` в текстовом режиме, в `stderr` при `--json`); повторный `--apply` отклоняется, пока существует активный журнал. Проверьте выведенные записи, запустите прокси (`ocx start` в другом терминале или `ocx ensure`) и добавьте ключи через `printf '%s\n' "$API_KEY" | ocx account add-key <provider>` (конвейерный stdin) или `ocx login <provider>`.
- **Откат (`--restore`):** отдельный сценарий отката (не продолжение добавления ключей), который требует остановленного прокси (`ocx stop`), отклоняется на Remote Link Child и не принимает `--source`, `--provider` или `--allow-private-network`. Команда проверяет `auth.json` только для чтения на уровне байтов (с безопасным отказом, если файл нечитаем или повреждён) и удаляет из активного журнала только те провайдеры, которые по-прежнему совпадают со своим импортированным состоянием без ключей, не выбраны как `defaultProvider` и не используются в маршрутизации, комбо (combos), политике резервирования (fallback policy), аккаунтах OAuth или API-ключах.

## Аутентификация

### `ocx login <provider>`

Запустить зарегистрированный login-flow провайдера. OAuth-провайдеры открывают браузер и
сохраняют auto-refreshed credential'ы в `~/.opencodex/`; API-key login-провайдеры открывают свою
key-dashboard, запрашивают ключ, по возможности валидируют его и сохраняют результат в конфиг
провайдера. Если имя отсутствует или неизвестно, команда печатает список принимаемых id OAuth- и
API-key-провайдеров.

Ту же команду используйте и для **reauthentication**, когда `ocx status` / `ocx doctor`
сообщают, что нужна переавторизация или refresh завершился терминальной ошибкой (либо используйте
Reauthenticate в дашборде). Аккаунты пула Codex не входят в список OAuth- и API-key-провайдеров выше,
но `ocx login codex` до них доходит: команда направляется во вход пула аккаунтов, поэтому
`ocx login codex --reauth` — это то же самое, что `ocx account reauth codex`. Пул аккаунтов Codex в
дашборде (Reauthenticate) делает то же. Этот маршрут работает внутри прокси, поэтому ему нужен
запущенный прокси.

```bash
ocx login xai
ocx login anthropic
```

### `ocx logout <provider>`

Удалить сохранённый OAuth credential провайдера.

## Аккаунты и key pool'ы

### `ocx account <subcommand>`

Показывать и переключать provider-account'ы и API-key pool'ы через работающий прокси.
Поставляемая help-surface выглядит так:

```text
Usage: ocx account <list|history|low-quota-events|quota|diagnostics|failover|current|use|clear|refresh|auto-switch|alias|preserve-signed-in|priority|pause|resume|pause-exhausted|reset-affinity|routes|pool|credits|use-remaining|quota-activation|login|reauth|code|cancel|remove|clear-cooldown|probe|add-key|import|import-orca|agy|reset-credits|grok-reset-coupons|anthropic-reset-grants|main> ...

list [provider]     Codex account pool, OAuth accounts and API keys (identifiers shown masked as the API returns them).
history openai <pool-account-id> [--limit <1-200>]  Recent routing decisions for one Codex pool account.
current <provider>  Show the active account or key.
use <provider> <id|alias|main|auto> Switch the active credential; 'main' selects the Codex App login, 'auto' clears the selection unless an account carries that id.
clear <provider>  Clear the manual Codex account selection unconditionally.
refresh <provider>  Force-refresh Codex or provider quota reports.
auto-switch <provider> <on|off|status|threshold N>  Control the Codex or generic OAuth pool threshold.
alias <provider> <id|alias> <display-name|->  Set or clear an account's display name; '-' clears it.
pause <provider> <id|alias|main>  Hold an account out of automatic selection.
resume <provider> <id|alias|main>  Return a paused account to automatic selection.
pause-exhausted <provider>  Pause every account whose quota is spent.
clear-cooldown <openai|anthropic> <id|alias|main>  Drop a cooldown the proxy set after an upstream failure.
reset-affinity <anthropic|anthropic2> [--json]  Confirm all session bindings are cleared, even with no accounts; selection and pause state stay unchanged. Run on the Home; a Remote Link Child names the Home and sends no request.
pool <provider> [--strategy NAME] [--sticky N] [--json]
quota [provider] [--refresh] [--json]
diagnostics <provider> [--json]
low-quota-events [--limit N] [--json]
failover openai [status|<0-20>] [--json]
priority <provider> <id|alias|main> [first|earlier|normal|later|last|-100..100|reset]  Selection order; omit the value to read it.
remove <provider> <id|alias|main> --yes  Remove a stored account or key after an existence check.
add-key <provider> [--label <label>]  Add a key read only from piped stdin.
login/reauth/code/cancel  Run browser or manual-code auth from a headless shell.
reset-credits <id|main> [--confirm-account] [--json]  Просмотр кредитов сброса Codex.
grok-reset-coupons [<id>] [--json]  Просмотр купонов сброса Grok.
import <provider> --format <format> (--file <path>|--stdin)  Import credentials from a named external format.
import-orca --source <dir> --registry <file> [--apply]  Preview or apply imports from Orca-managed Codex homes.
main <doctor|list|register|add|reauth|switch|recover>  Manage the Codex App login the pool calls 'main'.
Codex pool selection applies to the next request after clearing existing affinity; in-flight requests keep their captured account.
```

Подкоманды требуют запущенного прокси и сами определяют записанный runtime-port, кроме `import-orca`: предпросмотр работает только локально, а `import-orca --apply` требует остановленного прокси. Команды `agy` управляют локальными профилями и не требуют запущенного прокси, кроме `agy status`. Успешные
операции завершаются с кодом 0. Во всех подкомандах некорректное использование и неизвестный провайдер дают код 2;
с `--json` отказ — это один JSON-объект в stdout. Неизвестный account/key id даёт код 4, недостижимый прокси или ошибка API обычно приводят к коду 1. Для `reset-affinity` HTTP 404 означает код выхода 4, HTTP 409 — код 5; остальные ошибки API и неподтверждённые результаты дают код 1. Поля credential'ов выводятся ровно в том
виде, как их возвращает management API (включая его masking); сырые API-key'и и OAuth-token'ы
никогда не возвращаются. Display convenience синтезируется на стороне клиента, как и в дашборде:
`main` — это alias CLI для логина Codex App внутри пула `openai`, OAuth-аккаунты без email
показываются как `Account N`, а колонка plan/label делает fallback между plan, masked email,
label и masked key.

Строки аккаунтов в `--json` используют такую общую форму (необязательные поля опускаются, если их
нет):

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "priority": 0,
  "masked": "sk-ab****wxyz",
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

### `ocx account list [provider] [--json] [--all]`

Сохранённые аккаунты пула ChatGPT доступны для просмотра даже на хостах без нативного каталога
Codex, в том числе в dashboard и при обновлении аккаунтов. Просмотр списка не создаёт каталог
Codex и не выполняет выход из нативного основного аккаунта. Отключение интеграции клиента Codex
не отключает наблюдение за квотой существующего нативного входа. Некорректный явно заданный
путь `CODEX_HOME` по-прежнему вызывает ошибку конфигурации. Небезопасное хранилище
`OPENCODEX_HOME` вызывает ошибку даже при отсутствии нативного каталога Codex.
При разрешении пути к каталогу Codex по умолчанию также возвращается ошибка, если он является файлом, ссылкой на отсутствующий объект или его родительский каталог не позволяет пройти по пути.

Без провайдера команда показывает пул Codex, OAuth-аккаунты и настроенные API-key pool'ы.
Пустые провайдеры пропускаются, если не задан `--all`. С провайдером выводится только это
семейство credential'ов. Human-output использует формат
`PROVIDER TYPE ID PLAN/LABEL PRIORITY STATUS`; строка Codex, выбранная вручную, помечается `selected`.
Если в пуле Kiro хотя бы два аккаунта, после ошибки 429 возможна повторная попытка с другим подходящим аккаунтом. При предварительном выборе настройка провайдера имеет приоритет над глобальной `oauthAccountFailover.enabled`. Эта настройка не влияет на восстановление после ошибки 429. `ocx account login kiro` добавляет аккаунты в пул по одному. Пустой результат всё равно считается успехом.
`--json` возвращает:

```text
{ accounts: AccountRow[], notes: string[] }
```

### `ocx account current <provider> [--json]`

Показывает активный аккаунт или ключ. Если в пуле Codex нет ручного pin'а, команда сообщает об
автоматическом выборе с учётом порядка: выбирается самый высокий подходящий уровень, а внутри него при quota-маршрутизации аккаунт с наименьшим usage; если в другом семействе нет активного
credential'а, это состояние тоже печатается, но код выхода всё равно остаётся 0. `--json`
возвращает:

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

### `ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]`

`auto` снимает ручной выбор, и пул снова распределяет работу по своей стратегии — если только аккаунт Codex буквально не имеет id `auto`: точное совпадение id выигрывает, а `ocx account clear <provider>` всегда восстанавливает автоматический выбор. Аккаунт Codex можно указать по псевдониму, заданному через `ocx account alias`, вместо id; это относится и к `priority`, `pause`, `resume`, `clear-cooldown`, `remove` и `alias`. Для аккаунтов Codex значения `auto`, `main` и `__main__` зарезервированы независимо от регистра и не могут назначаться как псевдонимы. Для отображаемых имён аккаунтов OAuth и API-ключей действуют прежние правила.

Выбирает существующий аккаунт Codex, OAuth-аккаунт или API-ключ. Для `openai` значение `main`
выбирает вход Codex App. Выбор Codex Pool очищает affinity и применяется к следующему запросу, включая запрос существующей видимой задачи. Привязки запросов с идентификатором сессии (включая обычные ходы Codex CLI и App и субагентов) или запросов без сессии, опирающихся на непосредственного родителя, могут сохраниться после штатного перезапуска прокси при простое до 24 часов, если финальное сохранение affinity при завершении работы прошло успешно. Более глубокие цепочки без сессии и привязки к основному входу Codex App остаются только в памяти и назначаются заново после перезапуска; вытеснение, удаление аккаунта, повторный вход, сбой или сброс affinity могут оставить задачу без привязки, а выполняющиеся запросы сохраняют захваченный аккаунт. Это управляет только Pool routing; Direct mode продолжает использовать caller-owned/native main credential. Проактивное переключение по использованию, повторная аутентификация 401/403, cooldown 429/retry-after, исключение и восстановление после отказа 429/402 до вывода могут позже выбрать другой подходящий Pool-аккаунт. Эти пути восстановления остаются активными, когда переключение по использованию выключено. После смены аккаунта OpenCodex воспроизводит контекст разговора, но prompt cache провайдера может потребовать прогрева. Неизвестные провайдеры
дают код 2, неизвестный id — код 4. `--json` возвращает:
При **401/403** локальная для процесса привязка к аккаунту сбрасывается и требуется повторная аутентификация.
При **429** учитывается `Retry-After`, для аккаунта запускается cooldown, привязка сбрасывается,
после чего запрос может перейти на другой подходящий аккаунт Pool. Эти переходы восстановления
остаются активными при `autoSwitchThreshold: 0`; значение `0` отключает только проактивное переключение по использованию.

```text
{ ok: true, provider, type, activeId }
```

### `ocx account pause|resume anthropic <id|alias> [--json]`

Команда CLI приостанавливает или возобновляет аккаунт Anthropic OAuth по id или уникальному alias: сначала точное совпадение, затем без учёта регистра. CLI и дашборд используют `PUT /api/oauth/accounts/pause` с `{ provider: "anthropic", accountId, paused }`. Поле `paused` сохраняется в аккаунте и возвращается через `GET /api/oauth/accounts`. Пауза действует и при отключённом проактивном пуле: аккаунт исключается из выбора, привязок сессий и кандидатов после 429. Если приостановлены все аккаунты, запросы получают 403 до возобновления одного из них. Уже отправленные запросы продолжаются; учётные данные и состояние здоровья сохраняются. Пауза переживает перезапуск и повторный вход, но удаляется вместе с аккаунтом. Индивидуальные пороги в эту операцию не входят.

### `ocx account clear <provider> [--json]`

Снимает ручной выбор аккаунта Codex без разрешения id, поэтому работает, даже когда аккаунт буквально называется `auto`. Только для пулов Codex; у других типов провайдеров нет автоматического выбора для восстановления.

### `ocx account clear-cooldown <openai|anthropic> <id|alias|main> [--json]`

Снимает локальный для процесса cooldown после сбоя, не меняя сохранённые учётные данные. Используйте
`openai` для аккаунта пула Codex или `anthropic` для OAuth-аккаунта Anthropic; другие провайдеры
отклоняются. Обе формы принимают id аккаунта или уникальный псевдоним, а `main` относится только к
пулу Codex.

```bash
ocx account clear-cooldown anthropic <id-or-alias>
```

Команда завершается успешно и без активного cooldown, возвращая `cleared: false` в JSON. При снятии
cooldown Anthropic также увеличивается поколение аккаунта, поэтому старый quota probe не сможет
восстановить снятое состояние или опубликовать устаревшую доступность.

### `ocx account refresh <provider> [--json]`

Для пула Codex используйте `ocx account refresh openai [--json]`. Команда принудительно
обновляет account quota и печатает проценты недельной/месячной квоты и reset-time; отсутствующие
данные о quota сообщаются как unknown, а не как 0%. JSON-envelope имеет форму
`{ accounts: AccountRow[] }`, причём на каждой строке Codex присутствует `quota`.

Для OAuth- и API-key-провайдеров это принудительный refresh endpoint'а provider quota report; это
не token re-login и не простое перечитывание списка аккаунтов. `--json` возвращает
`{ provider, report: ProviderQuotaReport | null }`. Если провайдер не умеет отдавать quota-report,
печатается `no quota report available for <provider>`, а код выхода остаётся 0. Неизвестный
провайдер даёт код 2, сбои management API — код 1; если upstream-probe quota не удался или истёк по
таймауту, результат деградирует до `null` или stale report, но остаётся успехом (код 0), как и у
quota-bar'ов дашборда.

### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

Задаёт порог пула Codex `openai` или сохраняет порог общего пула OAuth. `on` сохраняет 80 %, `off` — 0 %, а `threshold <n>` принимает целые числа от 0 до 100. Провайдеры с ключом API и неверные значения отклоняются.

В общем пуле OAuth сохранение порога не меняет настройку предварительного выбора аккаунта и обработку ошибок 429. Порог использует только `fill-first`, если включены `pool.kernel` (по умолчанию) и предварительный выбор, а в пуле есть хотя бы два аккаунта, не приостановленных и не требующих повторного входа. Значение `oauthAccountFailover.enabled` у провайдера имеет приоритет над глобальным. Если оба отсутствуют, предварительный выбор выключен. По умолчанию порог равен 80 %. Явный `0` отключает переключение по расходу квоты. Неизвестный расход сам по себе не вызывает переключения.

`status` и команды изменения возвращают значения, подтверждённые сервером. В выводе `--json` поле `poolEnabled` хранит настройку провайдера (`null` означает наследование). `inert: false` означает, что ядро включено, `true` — выключено, `null` — состояние неизвестно. Поле `enabled` истинно только при положительном сохранённом `autoSwitchThreshold` и `inert: false`. Если порог не задан (`null`), даже при `enabled: false` стратегия `fill-first` может использовать стандартные 80 %. Эти поля не показывают, применялся ли порог к текущему запросу.

```text
openai: { provider, autoSwitchThreshold: number, enabled: boolean }
generic OAuth: { provider, autoSwitchThreshold: number | null, enabled: boolean, poolEnabled: boolean | null, inert: boolean | null }
```

### `ocx account auto-switch anthropic … --account <id>`

Для Anthropic OAuth команда `ocx account auto-switch anthropic threshold 90 --account <id>` сохраняет целое число 0–100. `off --account <id>` задаёт 0, `on --account <id>` — 80, `inherit --account <id>` восстанавливает наследование, а `status --account <id>` только читает; доступен `--json`. Карточка аккаунта предлагает тот же контроль. Отсутствующее/null значение наследует `anthropicAccountPool.autoSwitchThreshold` (по умолчанию 80); 0 отключает только переключение по использованию этого аккаунта. Настройка переживает перезапуск и повторный вход, удаляется вместе с аккаунтом. Ручной выбор, affinity, резервный выбор при неизвестных или исчерпанных квотах и ограничения маршрутов не меняются. При выключенном пуле пороги не действуют; пауза и восстановление после 429 сохраняются.

### `ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]`

Читает или задаёт порядок выбора одного аккаунта пула Codex: **больше — используется раньше**,
значение по умолчанию `0`, диапазон от `-100` до `100`. Порядок есть только у пула Codex `openai`,
поэтому другие провайдеры завершаются с кодом 2. `main` указывает на логин Codex Desktop, который
упорядочивается наравне с остальными: `ocx account priority openai main last` оставляет его резервным.

Слова-пресеты заменяют небольшие целые числа: `first` — это `+2`, `earlier` — `+1`, `normal` — `0`,
`later` — `-1`, `last` — `-2`. `reset` возвращает значение по умолчанию и удаляет сохранённую запись.
**Пропуск значения читает** текущий порядок, ничего не записывая.

Порядок определяет, какие аккаунты рассматриваются первыми, а не какие пригодны: выбор по-прежнему
идёт среди подходящих аккаунтов, берётся самый высокий уровень с оставшимся запасом квоты, а внутри
него аккаунт выбирает `accountPoolStrategy`. Пауза, cooldown и повторная аутентификация не
затрагиваются. Изменения действуют начиная со **следующего непривязанного запроса**, а не только для новых сессий:
как только у более высокого порядка снова появляется запас, preemption сразу поднимает непривязанный
запрос. Потоки, уже привязанные к аккаунту, обычно сохраняют его до исчерпания; ошибка повторной аутентификации или cooldown по квоте по-прежнему снимают привязку раньше. Серия временных сбоев (5xx и другие не-квотные ошибки, достигшие `upstreamFailoverThreshold`, по умолчанию 3) живую привязку не удаляет: запрос обслуживается на другом аккаунте, и поток возвращается, как только свой аккаунт снова может обслуживать; если аккаунт всё ещё сбоит через 10 минут, привязка снимается обычным образом.
Любая принятая запись также снимает ручное закрепление "использовать этот аккаунт сейчас" с того аккаунта, на котором оно стояло. Это касается и записи того же порядка, который уже был установлен. Такой способ — единственный, который снимает закрепление, сохранив выбранный аккаунт. Сброс активного аккаунта через management API тоже снимает закрепление, но вместе с самим выбором. Недоступный прокси даёт код 1, неизвестный id аккаунта — 4, значение вне допустимого
набора — 2. `--json` возвращает:

```text
{ ok: true, provider, id, priority: number, preset: string | null }
```


### `ocx account login|reauth|code|cancel ...`

Выполняет аутентификацию через браузер или ручной ввод кода из консоли без графического интерфейса. Синтаксис для конкретного провайдера указан в `ocx account --help`. Если вход Codex сохранён, но проверка или обновление каталога ещё не завершены, текстовый режим и `--json` возвращают код 1. Сохранённый вход остаётся видимым; не начинайте аутентификацию заново только из-за ожидающих операций. При ожидании каталога текстовый режим выводит рекомендацию `ocx sync` в stderr. Режим `--json` сохраняет машиночитаемый stdout и признаки ожидания без текстового предупреждения.

### `ocx account remove <provider> <id|alias|main> --yes [--json]`

Это защищённое неинтерактивное удаление требует `--yes`. Перед удалением оно проверяет, что id
существует; если id отсутствует, команда завершается кодом 4 и DELETE даже не отправляется.
Главный логин Codex App удалить нельзя, поэтому `remove openai main --yes` отклоняется. После
удаления семейство перечитывается заново: удаление pinned-аккаунта Codex очищает pin и возвращает
автоматический выбор; OAuth повышает в active первый оставшийся аккаунт либо сообщает, что их не
осталось; API-key pool продвигает первый оставшийся ключ либо сообщает об отсутствии ключей.
Формы успеха и неудачи в `--json`:

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null, catalogRefreshPending?: boolean }
{ error: string } // stderr, exit 1
{ ok: false, code: "invalid_arguments" | "account_not_found", error: string } // stdout, exit 2 / 4
```

`catalogRefreshPending` присутствует только при удалении аккаунтов Codex. Значение `true` означает,
что удаление уже сохранено; human-readable вывод печатает в stderr общую рекомендацию `ocx sync` и
по-прежнему завершается с кодом 0. Форматы удаления OAuth-аккаунтов и API-key не меняются.

### `ocx account add-key <provider> [--label <label>] [--json]`

Добавить и активировать ключ для API-key-провайдера. Ключ читается только из piped/redirected
stdin, который не является TTY; интерактивный TTY-ввод, пустой ввод и OAuth/Codex-провайдеры
завершаются кодом 2, сбои API — кодом 1. Ключ никогда не echo'ится, даже если вы случайно включили его в
label. Предпочитайте secret manager или here-string:

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json` возвращает `{ ok: true, id: string | null, label?: string }` и никогда не включает сам
ключ.

### `ocx account reset-credits <id|main> [--confirm-account] [--json]`

Просмотр кредитов сброса Codex. Для просмотра достаточно токена администратора.

```bash
ocx account reset-credits main --confirm-account --json
```

Чтобы использовать кредит, откройте **Reset Credits** для нужной учётной записи в панели OCX.

### `ocx account grok-reset-coupons [<account-id>] [--json]`

Просмотр купонов сброса Grok. Для просмотра достаточно токена администратора.

```bash
ocx account grok-reset-coupons
ocx account grok-reset-coupons acc_xai_01 --json
```

Чтобы использовать купон, в панели OCX откройте **Providers > xAI Grok > Accounts** и выберите значок билета нужной учётной записи.

### `ocx account main <subcommand>`

Управлять именованными профилями нативного основного логина Codex, не изменяя маршрутизацию пула аккаунтов OpenCodex.

```text
ocx account main doctor [--json]
ocx account main list [--json]
ocx account main register [label] [--json]
ocx account main add [label]
ocx account main reauth --device [--no-wait] [--json]
ocx account main reauth status --flow <id> [--json]
ocx account main reauth cancel --flow <id> [--json]
ocx account main switch <profile-id-or-label> --yes [--json]
ocx account main recover [--rollback --yes] [--json]
```

При успехе `ocx account main reauth --device --no-wait --json` выводит в stdout один объект JSON без строки `follow up:`, предназначенной для чтения человеком. Чтобы проверить ход процесса, передайте полученный `flowId` в `ocx account main reauth status --flow <id> --json`.

Каждая изменяющая команда показывает канонический эффективный `CODEX_HOME`, возвращенный
работающим прокси. Этот путь может отличаться от `CODEX_HOME` вызывающего процесса; команды с
поддержкой JSON возвращают то же значение в `effectiveCodexHome`.

Версия 1 поддерживает файловую аутентификацию Codex, шифрует сохранённые профили с помощью AES-256-GCM и хранит ключ шифрования в хранилище учётных данных операционной системы. `add` запускает официальный вход Codex в промежуточной среде перед импортом полученных учётных данных. Перед переключением профиля закройте Codex. Успешное переключение сохраняет локальные задачи и историю, после чего Codex необходимо перезапустить. Используйте `doctor` для проверки состояния профилей, а `recover` для завершения или отката прерванного перехода. `switch` принимает ID профиля или его label.

Матрица восстановления v1 охватывает завершение процесса OpenCodex после публикации файла транзакции переименованием. Она не заявляет устойчивость при сбое ОС или ядра либо внезапном отключении питания: `atomicWriteFileAsync()` не вызывает `fsync` ни для файла, ни для родительского каталога.

Зашифрованное хранилище (vault), журнал переключения, маркер восстановления и файл карантина журнала находятся в каноническом каталоге `<real CODEX_HOME>/.opencodex-native-main-profiles`. Поэтому все экземпляры OpenCodex, использующие один и тот же Codex home, видят одного владельца и одно состояние восстановления. Промежуточные данные входа в незашифрованном виде остаются изолированными в каталоге `<OPENCODEX_HOME>/native-main-profile-staging` каждого экземпляра.

До допуска трафика native-main или восстановления по журналу владелец на весь срок жизни получает исключительное право на учётные данные и удаляет только остаточные после сбоя файлы, имена которых точно соответствуют `auth.json.ocx.<pid>.<sequence>.tmp`. Каждый файл-кандидат должен оставаться обычным файлом ровно с одной жёсткой ссылкой внутри неизменившегося канонического `CODEX_HOME`; его усекают, сбрасывают его буферы, а затем удаляют ссылку на него (unlink). Подмена ссылкой или точкой повторной обработки (reparse point), изменение идентификационных данных файла или любая другая неоднозначность сохраняют запрет на трафик native-main; файлы с лишь похожими именами никогда не удаляются автоматически. Эта защита рассчитана на сбои добросовестно взаимодействующих экземпляров OpenCodex, а не на вредоносный процесс, уже запущенный от имени того же пользователя ОС. Этот пользователь и файловая система, содержащая `CODEX_HOME`, остаются доверенными, а усечение файла не гарантирует физического стирания данных из хранилища с копированием при записи, снимков или остаточных данных SSD.

Предварительные сборки использовали `<OPENCODEX_HOME>/native-main-profiles`. Эта схема никогда не импортируется без явного действия. Если `doctor` сообщает о состоянии профилей старого формата, остановите все прокси OpenCodex, использующие тот же `CODEX_HOME`. Затем создайте резервную копию и вместе переместите соответствующие `*.vault.json`, `*.journal.json`, маркер восстановления и любой указанный файл карантина журнала в канонический каталог, сохранив права доступа только для владельца. Либо удалите старый набор файлов предварительной версии и снова выполните `ocx account main register`. Пока работает хотя бы один прокси, использующий тот же `CODEX_HOME`, не выбирайте один из нескольких старых корневых каталогов и не используйте обе схемы одновременно. В Windows состояние предварительной версии, привязанное к прежнему идентификатору домашнего каталога без учёта регистра, необходимо сбросить, а не перемещать, поскольку его зашифрованные AAD и идентификатор в системном хранилище ключей намеренно не используются повторно.

## Модели

### `ocx models [subcommand]` · `ocx model <subcommand>`

`ocx model` — alias команды `ocx models`. Без подкоманды команда показывает сохранённые и известные маршрутизатору ID моделей, включая записи реестра, пользовательские модели и кэш обнаружения этого процесса CLI. Кэш нового процесса может быть пустым и не является каталогом работающего прокси. Некоторые старые пресеты с ключом сохраняют записи реестра после смены адреса. `--provider` фильтрует один провайдер, а `--json` возвращает
метаданные моделей. `live` читает работающий каталог; `add`, `edit`, `remove` и `list-custom`
управляют ручными записями каталога; `enable`, `disable` и `provider` управляют видимостью;
`selected` управляет allowlist'ом провайдера; `context` — provider context cap'ами; `shadow`
управляет intercept'ом background shadow-call'ов.

Поле `reasoningEfforts` отображается только с `--json`. Значение `null` означает, что список неизвестен или не запрашивался, в том числе когда для проверки пришлось бы открыть системное хранилище ключей. Пустой массив `[]` означает явно пустой список либо отключённый для модели уровень рассуждения, например через `noReasoningModels`. Каталог работающего прокси доступен через `ocx models live`.

`add` и `remove` по умолчанию сохраняют локально; `--live` меняет работающий прокси. Без прокси локальное сохранение с `--json` возвращает `sync.status: "not-attempted"`, `needsSync: true` и код 0. Неудачная попытка синхронизации сохраняет запись и возвращает ненулевой код. `list-custom` читает локальный список. `display-name` использует исходный upstream ID, а `order` — публичные ID picker. Полная перестановка, префикс featured и сброс native-порядка описаны в [английской инструкции](/reference/cli/providers-accounts/#display-names-and-picker-identities).

| Подкоманда | Поддерживаемые флаги | Действие |
| --- | --- | --- |
| `list` (default) | `--provider <name>`, `--json` | Показать локально сохранённые и известные маршрутизатору модели. |
| `live` | `--provider <name>`, `--json` | Прочитать работающий каталог, включая модели, обнаруженные во время выполнения. Строки помечаются как `native`/`routed`, `custom` и `enabled`/`disabled`. |
| `add <provider> <modelId>` | `--display-name <name>`, `--context-window <tokens>`, `--modalities <text,image,audio>`, `--live`, `--json` | Регистрирует custom-модель локально или на работающем прокси с `--live`. |
| `edit <custom-id>` | `--model-id <id>`, `--display-name <name\|->`, `--context-window <tokens\|0>`, `--modalities <text,image,audio\|->`, `--json` | Изменить custom-модель. `-` очищает поле; `0` очищает context window. |
| `remove <custom-id\|provider/modelId>` | `--yes`, `--live`, `--json` | Удаляет custom-модель; с `--live` или `--json` требуется `--yes`. |
| `list-custom` | `--json` | Показать все custom-модели вместе с `custom-id`, который используют остальные подкоманды. |
| `enable <provider/model\|native-model>` | `--native`, `--json` | Сделать одну модель видимой для Codex. |
| `disable <provider/model\|native-model>` | `--native`, `--json` | Скрыть одну модель от Codex. |
| `provider <name> <on\|off>` | `--json` | Включить или выключить сразу все модели одного провайдера одним действием. |
| `selected <provider>` | `--set <id,id...>`, `--clear`, `--json` | Прочитать или заменить allowlist моделей провайдера. `--clear` удаляет allowlist, и тогда доступны все модели. |
| `context <status\|value <tokens> [--set-all]\|provider <name> on [--value <tokens>]\|provider <name> off\|all <on\|off>>` | `--json` | Прочитать или задать context-window cap глобально либо по провайдерам. `value <tokens> --set-all` также переустанавливает значение для всех маршрутизируемых провайдеров (как переключатель дашборда); без него меняется только значение по умолчанию. `provider ... on --value <tokens>` задаёт отдельный cap только для этого провайдера (`--value` допустим только с `on`). |
| `shadow <status\|set> [model\|-]` | `--enabled <on\|off>`, `--json` | Прочитать или задать модель-замену для background helper-call'ов Codex. `-` очищает модель. `status` также показывает `sourceModels` — helper-slug'и, которые перехватывает proxy (по умолчанию `gpt-6-luna`, `gpt-5.6-luna`; `gpt-5.4-mini` для клиентов до 0.144.x включительно можно восстановить явным переопределением `sourceModels`). |

```bash
ocx models live --json                                  # what Codex can actually see right now
ocx models disable anthropic/claude-haiku-4             # hide one routed model
ocx models enable gpt-5.6-sol                           # no slash, so it is treated as native
ocx models provider zenmux off                          # hide a noisy provider wholesale
ocx models selected anthropic --set claude-opus-5,claude-fable-5
ocx models selected anthropic --clear                   # drop the allowlist again
ocx models add deepseek deepseek-v4 --display-name 'DeepSeek V4' --context-window 128000 --modalities text,image
ocx models list-custom --json                           # read the custom-id for edit/remove
ocx models remove deepseek/deepseek-v4 --yes
```

Селектор модели со слэшем трактуется как routed (`anthropic/claude-opus-5`); bare-id считается
нативной моделью OpenAI, поэтому `--native` нужен только чтобы принудительно закрепить это
прочтение для id, который иначе выглядел бы как routed.

`--modalities` принимает только `text`, `image` и `audio`. Codex разбирает это поле как closed
enum и отвергает *весь* каталог, если встречает любое другое значение, поэтому `add`, `edit` и
management API запрещают такие значения ещё до записи, а не сохраняют то, что catalog writer
потом был бы вынужден вырезать (#759).


Защита основной учётной записи использует независимые короткое и длинное окна с порогом 98% по умолчанию для каждого: целые числа от 80 до 100, где `short <= long`. Каждое окно блокирует отдельно. После известного времени сброса окно перестаёт блокировать и запрашивается новое чтение; без времени сброса наблюдавшаяся блокировка сохраняется до новых данных. `use-remaining` для `__main__` и разрешённые доступные кредиты после лимита обходят блокировку. На карточке основной учётной записи можно временно разрешить использование окна до 100%; также доступны `PUT /api/settings` с `codexMainAccountHardLockUnlock` или `codexMainAccountHardLockResume` и `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short` (значения `short`, `long`, `both` передаются отдельно). Пороги меняются в карточке или флагами `--main-account-hard-lock-short N` и `--main-account-hard-lock-long N`. Разблокировка заканчивается при сбросе окна, смене основного входа, наблюдении другого сброса или перезапуске OpenCodex; если сброс неизвестен, она длится не более одного окна. При 100% Codex Desktop отключает отправку для всех моделей. Ошибочные настройки видны в диагностике запуска и `mainAccountHardLock.configIssues`.
