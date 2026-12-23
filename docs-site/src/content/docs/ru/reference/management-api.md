---
title: API управления
description: Аутентификация, ошибки и справочник эндпоинтов плоскости управления opencodex.
---

Management API — это control plane opencodex. Дашборд на `http://localhost:10100` — лишь один из
его клиентов; headless-команды `ocx` для провайдеров, моделей, combo, аккаунтов, настроек,
диагностики и lifecycle тоже используют его. API доступен только пока прокси запущен.

Для интерактивной работы используйте [Веб-дашборд](/guides/web-dashboard/), а этот справочник
нужен, когда вы строите automation. В конечном счёте постоянные значения следуют
[Конфигурации](/reference/configuration/).

<a id="authentication-model"></a>

## Модель аутентификации

У Management API свой admin credential, независимый от data-plane API-key'ов. При старте
opencodex разрешает его в таком порядке:

1. `OPENCODEX_ADMIN_AUTH_TOKEN`, если переменная задана.
2. Сгенерированный токен `ocx_admin_*` в hardened secret file.

Токен из файла принимается только после того, как каталог и файл подтверждённо получили
hardened-permissions или ACL. Если это гарантировать нельзя, management-аутентификация
закрывается, и API возвращает 503, пока вы не зададите env-token или не исправите состояние файла.

Передавайте admin-token в любой из двух форм:

```http
X-OpenCodex-API-Key: <admin-token>
```

```http
Authorization: Bearer <admin-token>
```

:::caution
Admin-token должен отличаться от любого credential data plane. При старте отвергается
management-credential, конфликтующий с proxy-admission key. Не записывайте admin-token в Codex,
Claude Code или любого другого клиента моделей; он даёт право на мутации в control plane.
:::

### Loopback-сессии дашборда

На loopback-привязке bootstrap дашборда может получить short-lived credential `ocx_session_*`.
Каждая такая сессия живёт пять минут и привязана к точному origin дашборда. Safe-запросы должны
совпадать с этим origin. Для unsafe-method'ов браузер дополнительно обязан передать `Origin` и
CSRF-token этой сессии.

Выдача таких сессий отключена всякий раз, когда для data plane требуется аутентификация, в том
числе на удалённых bind'ах. Удалённый оператор обязан аутентифицироваться сырым admin-token'ом;
GUI-сессия в стиле loopback не выпускается.

## Общие ошибки

Все endpoint'ы ниже наследуют эти ошибки границы. В колонке “Notable errors” перечислены только
дополнительные route-specific варианты, а эта таблица не повторяется.

| Статус | Тип или код | Значение |
| --- | --- | --- |
| 401 | `opencodex admin token required` | Admin-token или GUI-session отсутствуют, неверны, просрочены, не совпадают по origin или не содержат CSRF-подтверждение |
| 403 | `cross-origin request blocked` | Origin запроса вне allowlist management API |
| 404 | `not_found` | Ни один management-route не совпал по method и path |
| 413 | `request body too large` | Тело POST, PUT или PATCH превысило лимит management API в 2 MiB |
| 503 | `management API unavailable` | Инициализация admin credential недоступна или hardening не завершён |
| 503 | `oauth_mutation_busy` | Другой writer сейчас мутирует OAuth-credential; ответ включает `Retry-After: 1` |
| 503 | `catalog_busy` | Сборка каталога уже достигла предела конкуренции; ответ включает `Retry-After: 1` |

## Матрица endpoint'ов

### Настройки агентов и клиентов

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET, PUT /api/v2` | Прочитать или изменить нативный multi-agent v2 mode и thread settings | 400 invalid settings; 502 transition or persistence failure |
| `GET, PUT /api/injection-model` | Прочитать или задать injected sub-agent model, effort, prompt и guidance settings | 400 invalid model, effort or body |
| `GET, PUT /api/effort-caps` | Прочитать или задать глобальный и sub-agent потолок reasoning effort | 400 invalid ladder value |
| `GET, PUT /api/subagent-models` | Прочитать или упорядочить модели, рекламируемые подагентам | 400 invalid list or more than five models |
| `GET, PUT /api/subagent-model-fallback` | Прочитать или задать упорядоченную fallback chain и poll interval | 400 invalid list or poll interval |
| `GET /api/grok` | Прочитать статус управляемой конфигурации Grok и кандидатные модели | 400 status read failure |
| `PUT /api/grok/selection` | Сохранить список исключённых моделей Grok | 400 invalid or oversized selection |
| `POST /api/grok/apply` | Применить сохранённую конфигурацию Grok через managed sync | 409 `grok_apply_busy`; 400/500 apply failure |
| `GET /api/grok/reset-coupons?accountId=...` | Прочитать оставшиеся токены сброса биллинга Grok и окна их действия для активного или указанного аккаунта xAI | 400 отсутствует аккаунт; 401 без аутентификации; 502 ошибка upstream gRPC-Web |
| `POST /api/grok/reset-coupons/consume` | Обменять подходящий купон сброса. Тело `{ accountId?, tokenId?, operationId? }`. Необязательный `operationId` (UUIDv4) делает обмен идемпотентным: повтор того же идентификатора воспроизводит сохраненный результат без повторного обмена. Требуется активный сеанс панели управления. | 403 `session_required`; 400 некорректные JSON/UUID; 401 без аутентификации; 409 `operation_id_owned_by_another_account` / `coupon_unavailable` / `operation_token_mismatch` / `operation_state_changed` / `attempt_in_progress` / `attempt_unresolved`; 502 ошибка upstream; 503 емкость реестра / `ledger_unavailable`; 500 `attempt_mark_failed` |
| `GET /api/anthropic/reset-grants?accountId=...` | Прочитать сбросы лимитов Claude для одного OAuth-аккаунта Anthropic: доступность, число оставшихся сбросов для каждого гранта, срок действия и сбрасываемые окна, а также неподтверждённую попытку, которую ещё можно повторить | 400 подходящий аккаунт не найден; 401 требуется повторный вход; 502 вышестоящий сервис недоступен |
| `POST /api/anthropic/reset-grants/consume` | Использовать один сброс. Тело `{ accountId, grantId, operationId }`; `operationId` — UUIDv4, который передаётся вышестоящему сервису как идентификатор запроса, поэтому повтор с ним возобновляет ту же попытку. Требуется сессия дашборда. | 400 некорректное тело; 401 требуется повторный вход; 403 `session_required`; 409 `grant_not_usable`, `in_flight`, `unresolved_prior_operation`, `unknown_outcome_expired`, `operation_identity_mismatch`; 500 `journal_write_failed`; 502 `unknown_outcome`; 503 журнал занят, недоступен или заполнен |
| `GET, PUT /api/claude-desktop` | Прочитать или сохранить routed/native-профиль Claude Desktop | 400 invalid or unavailable assignment |
| `POST /api/claude-desktop/apply` | Записать сохранённый профиль в managed config Claude Desktop | 400/500 write failure |
| `GET /api/claude-desktop/status` | Проверить согласованность saved-vs-applied profile и здоровье Desktop | 400 status read failure |
| `GET, PUT /api/claude-code` | Прочитать или обновить настройки gateway, auth-mode, model-map, context, agent и sidecar для Claude Code | 400 invalid field or shape |

Если указан `tokenId`, он должен быть непустой строкой; иначе возвращается `400 invalid_token_id` до чтения учётных данных или открытия журнала. В течение 30 дней хранения повтор того же `operationId` без `accountId` использует записанный аккаунт, даже если активный аккаунт сменился. Исполняемый повтор операции `open` без `tokenId` использует записанный токен. Другой явно указанный аккаунт или токен по-прежнему отклоняется. После окончательной ошибки панель снимает соответствующую предварительную блокировку ожидающего запроса и разрешает новую попытку с явным подтверждением; действительно неопределённые результаты остаются заблокированными.

Попытка фиксируется в реестре до обмена. Код `redeemed` записывается только после подтвержденного ответа об успешном обмене от upstream; исчезновение купона из списка не доказывает успех этой операции. После тайм-аута или ошибки сохранения результата повторный запрос только проверяет доступность, не выполняет обмен снова и возвращает `attempt_unresolved`. Недавняя попытка возвращает `attempt_in_progress`. Отказ по результату запоздалой проверки записывается только для операции в состоянии `open`. В той же транзакции подтвержденный окончательный результат с совпадающими учетной записью и токеном воспроизводится с HTTP 200 и исходным кодом. Если результат не подтвержден или идентификаторы не совпадают, возвращается `operation_state_changed`; для восстановления сохраните тот же идентификатор операции. Недоступный или заблокированный реестр возвращает `ledger_unavailable` без обмена.

При неподтвержденном обмене возвращаются HTTP 502, `error.code: "attempt_unresolved"` и фактический `operationId`. Сохраните этот идентификатор: новый ID начнет другую операцию. CLI создает ID до отправки и при неопределенной доставке или ответе предлагает сохранить тот же `--operation-id`. Старые записи `open` реестра версии один и неподтвержденные `redeem_failed` изолируются как неопределенные попытки и не разрешают повторный обмен.

В **Providers > xAI Grok > Accounts** значок-билет каждого аккаунта показывает оставшиеся купоны и сроки действия. Диалог отправляет созданный клиентом `operationId`. При неопределенной доставке или результате панель сохраняет ту же попытку на время сеанса вкладки браузера, включая закрытие и повторное открытие диалога, переход между страницами и перезагрузку. Запись сохраняется до отправки запроса и снимается только окончательным ответом для того же `operationId`. Обновление использует только GET и не разрешает новый POST обмена. С токеном администратора можно просмотреть купоны командой `ocx account grok-reset-coupons`, но использовать их можно только в панели управления.

Сбросы лимитов Claude аналогично доступны в **Providers > Anthropic > Accounts**. В строке каждого вошедшего аккаунта значок-билет показывает число оставшихся сбросов, а диалог использует один сброс после дополнительного подтверждения. У каждого гранта свой срок действия и свой набор сбрасываемых лимитов, поэтому диалог позволяет выбрать грант: по умолчанию выбран доступный грант, который истекает раньше всех, недоступные сейчас гранты показаны неактивными с указанием причины, а шаг подтверждения называет выбранный грант, его срок действия и сбрасываемые лимиты перед отправкой этого `grantId`. Сервер повторно проверяет выбранный грант и отклоняет недоступный ответом `409 grant_not_usable`. Сброс восстанавливает лимиты, которые сбрасывает этот грант (обычно 5-часовой и недельный), не меняя день недельного сброса. Если ответ на запрос не приходит, диалог сохраняет `operationId` и в течение десяти минут предлагает повторить попытку с тем же идентификатором — так восстанавливает запрос и сам клиент Claude Code. До этого момента любая новая операция для этого аккаунта, с любым грантом, отклоняется. Использовать сброс можно только через дашборд: одного токена администратора недостаточно — ответом будет `403 session_required`.

О принципах model roster и поведении encrypted worker-task см.
[Поверхность подагентов](/guides/sub-agent-surface/).

### Журнал отката клиентских интеграций

| Метод и путь | Назначение | Важные ошибки |
| --- | --- | --- |
| `GET /api/client-integrations/journal?client=...` | Получить операции отката, при необходимости только для одного клиента. Каждая запись содержит вычисленный сервером флаг `deletable`. | 400 неверный клиент |
| `DELETE /api/client-integrations/journal?opId=...` | Исключить старую операцию отката и по возможности удалить её снимок. В успешном ответе `snapshotRemoved: false` означает, что очистка сохранена для повторной попытки обслуживания. | 400 нет `opId`; 404 операция отсутствует или уже исключена; 409 последняя операция клиента |

## Предварительный просмотр изменения интеграции

Предпросмотр показывает, что сделало бы изменение, не делая его. Эти маршруты ничего не пишут:
ни снимка, ни записи о владении, ни строки журнала, ни блокировки, ни обслуживания, ни
восстановления.

| Метод и путь | Назначение | Основные ошибки |
| --- | --- | --- |
| `POST /api/client-integrations/preview` | Спланировать `apply`, `overwrite` или `disable` для одного клиента; тело `{ "clientId": "...", "operation": "..." }` | 400 неверный клиент или операция; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/restore/preview` | Спланировать отмену; тело `{ "opId": "...", "confirmDrift": false }` | 404 операция не найдена; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/aside/profiles/{profileId}/preview` | Спланировать изменение одного профиля Aside; для `restore` нужен `opId` | 400 неверное тело или профиль не указан; 404 профиль или операция не найдены; 409 `integration_preview_unavailable` |

План содержит `version`, `clientId`, `operation`, `state`, `foreignEdit`, список `changes` из пар
`kind` и `path`, непрозрачный `fingerprint`, `canApply` и `willChange`; `refusalReason` и
`profileId` необязательны. Пути — это управляемые пути схемы либо фиксированные метки
`$snapshot`, `$ownership` и `$journal`; позиция, определяемая во время работы, показывается как
`*`. Ни значения конфигурации, ни расположение файлов, ни имя выбранного элемента не возвращаются.

`canApply` истинно при `willChange` ложном означает, что операция завершится успешно и ничего не
изменит в управляемом клиентском документе, например повторное применение уже применённого.

Изменение профиля Aside в этом случае всё же кое-что сохраняет: подтверждение записывает настройку
синхронизации профиля до того, как будет затронут хоть один клиентский документ. Поэтому отключение
профиля, управляемый блок которого уже отсутствует, сохраняет настройку и оставляет документ и его
историю нетронутыми.

`integration_preview_unavailable` означает, что сейчас нет пригодного списка моделей: только что
запущенный прокси — один такой случай, список, отброшенный из-за изменения конфигурации или кэша
провайдеров, — другой. Чтение `GET /api/client-integrations` формирует его, когда обнаружение
прошло успешно и конфигурацию удалось определить; это обычное решение, а не гарантия.

## Подтверждение просмотренного изменения

Маршруты изменения принимают `operation` и `planFingerprint` рядом с обычным телом. Отправляйте
оба или ни одного: запрос только с одним отклоняется, как и запрос, `operation` которого не
совпадает с запрошенным изменением. Привязка Aside относится к одному профилю, поскольку один
отпечаток не может описать несколько независимо меняющихся файлов.

Перед записью сервер планирует заново и возвращает `409 integration_preview_stale` с заново
вычисленным `plan`, когда подтверждение больше не описывает происходящее. Примите решение
заново по новому плану; запрос не повторяется автоматически.

Отпечаток — это оптимистичная проверка, а не разрешение. Возможность изменения по-прежнему
определяют аутентификация управляющего API и правила владения.

Удаление добавляет отметку вместо перезаписи журнала. Сервер защищает последнюю операцию каждого
клиента, чтобы сохранить текущую точку отмены.

### Combos

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/combos` | Показать список нормализованных combo и их public model id | Сборка каталога может вернуть `catalog_busy` |
| `PUT /api/combos` | Создать, заменить или переименовать одну combo | 400 invalid id, target, config, rename or ordinary collision; 409 namespace collision for Codex account |
| `DELETE /api/combos?id=...` | Удалить одну combo и очистить её selection/cooldown state | 400 missing id; 404 unknown combo |

О стратегиях целей, cooldown, alias и routing-failure см. [Combos](/guides/combos/).

### Слои промпта Codex

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/codex-prompt` | Прочитать снимок слоёв промпта: слои, базовые варианты, выбор и состояние drift | — |
| `GET /api/codex-prompt/text` | Проверить текст промпта, видимый модели, через `codex debug prompt-input` | Fail-soft: недоступный probe деградирует до статуса в теле, а не HTTP-ошибки |
| `PUT /api/codex-prompt/toggle` | Включить или выключить один переключаемый слой | 400 invalid body или unknown layer; 409 `stale_revision`, `layer_not_toggleable` |
| `PUT /api/codex-prompt/custom` | Заменить набор пользовательских слоёв | 400 invalid body, `invalid_characters`, `body_too_large`, когда нормализованный UTF-8 слой превышает 65 536 байт, `composed_too_large` свыше 131 072 байт; 409 `stale_revision` |
| `PUT /api/codex-prompt/base/select` | Выбрать базовый промпт по умолчанию или один сохранённый вариант | 400 invalid body, `unknown_layer` для id, не совпадающего ни с одним сохранённым вариантом; 409 `stale_revision`, `developer_instructions_not_owned`, когда текущий base внешний |
| `PUT /api/codex-prompt/base` | Создать (`id` опущен или `id: null`), изменить или удалить (`delete: true`) один базовый вариант. Указанный `id` предназначен только для редактирования и должен ссылаться на сохранённый вариант. `body` нормализуется (табуляции раскрываются, CR/CRLF сворачиваются в LF) до измерения или сохранения | 400 invalid body, `unknown_layer` для id `default` или id, не совпадающего ни с одним сохранённым вариантом, `body_too_large`, когда нормализованное UTF-8 тело превышает 65 536 байт; 409 `stale_revision` |
| `POST /api/codex-prompt/adopt` | Импортировать `developer_instructions` из `config.toml` как пользовательский слой | 400 invalid body, `invalid_characters`, `body_too_large`, `composed_too_large`; 409 `config_unreadable`, `nothing_to_adopt`, `adopt_unsupported_form`, `stale_revision` |
| `POST /api/codex-prompt/repair` | Устранить drift между `config.toml` и принадлежащей projection | 400 invalid body; 409 `config_unreadable`, `nothing_to_repair`, `repair_unsupported`, `stale_revision` |

О модели слоёв и ключах, которые записывает каждый слой, см. [Слои промпта Codex](/ru/guides/codex-prompt/).

### Конфигурация, startup, sync и updates

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/config` | Вернуть redacted DTO конфигурации, безопасный для management API | — |
| `PUT /api/config` | Отключённая защита от полной замены конфигурации | 405; используйте вместо этого узкие endpoint'ы |
| `GET, PUT /api/settings` | Прочитать runtime/startup setting'и или обновить auto-start, stream mode, budget app-owned memory и `codexAccountPickerEnabled` | 400 invalid, non-object or empty update |
| `GET /api/startup-health` | Прочитать кэшированное startup health службы/shim'а | — |
| `POST /api/startup-action` | Установить или починить службу или Codex shim | 400 invalid action; 500 action failure |
| `GET, POST /api/windows-tray` | Прочитать состояние Windows tray или установить/запустить/остановить/удалить её | 400 unsupported platform/action; 500 operation failure |
| `GET /api/diagnostics/project-config` | Прочитать кэшированные предупреждения project config | — |
| `POST /api/sync` | Синхронизировать текущий каталог моделей в Codex | 500 failed sync |
| `GET /api/update/check` | Асинхронно проверить канал пакета `latest` или `preview` и при успехе обновить кеш | 400 invalid tag |
| `POST /api/update/run` | Асинхронно проверить новую версию пакета, затем запустить задание обновления с возможным перезапуском | 400 invalid body; job-specific conflict/error status |
| `GET /api/update/status` | Опрашивать update job по id | 404 unknown job |
| `GET, PUT /api/sidecar-settings` | Прочитать или обновить model/backend-settings web-search и vision sidecar'ов | 400 invalid shape, backend or limit |
| `GET, PUT /api/shadow-call-settings` | Прочитать или обновить настройки shadow-call interception | 400 invalid shape or value |

### Логи, usage и storage

В журналах запросов поле `servedModel` сохраняется, когда вышестоящий сервис сообщает модель, которая ответила.
Поле `wireModel` сохраняется, когда отправленная вышестоящему сервису модель отличается от модели, показанной клиенту.
Если эти модели различаются, панель показывает `wire → served`, а подсказка сохраняет оба значения. Если вышестоящий
сервис не сообщил модель ответа, она остаётся неизвестной и не выводится из запрошенной модели.

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/logs` | Запросить отфильтрованные in-memory request log'и | — |
| `GET, PUT /api/debug` | Прочитать debug flag'и; задать, очистить или сбросить capture category | 400 invalid or empty update |
| `GET /api/debug/logs` | Прочитать ограниченные записи provider/debug-логов | — |
| `GET /api/debug/usage-logs` | Прочитать ограниченные usage-debug-записи | — |
| `GET /api/debug/injection-logs` | Прочитать ограниченные guidance-injection debug-записи | — |
| `GET /api/claude/inbound-debug` | Прочитать состояние и записи Claude inbound debug | — |
| `GET /api/usage` | Сводка usage по диапазону и client surface | При сбое чтения storage вернёт 500 `{ "error": "read_failed" }` |
| `GET /api/metrics` | Вернуть локальные для процесса текстовые метрики Prometheus: логические запросы, физические отправки, виды восстановления, длительность и TTFT. Метки запросов используют закрытые наборы, а метрики Kiro добавляют только ограниченные непрозрачные метки аккаунтов; идентификаторы запросов и учётных данных не экспортируются. Четыре метрики `opencodex_kiro_quota_{used_credits,limit_credits,used_percent,seconds_to_reset}` читают только кэш и используют не более 32 непрозрачных меток аккаунтов. При сборе сетевых запросов нет. | 404, если `metricsExport.enabled` не был true при запуске; требуется обычная management-аутентификация, data-plane credentials доступа не дают |
| `GET /api/storage` | Просканировать использование storage Codex по bucket'ам | При ошибке scan вернёт payload с `error: "scan_failed"` |
| `POST /api/storage/cleanup/preview` | Предпросмотр cleanup archived-session и возврат binding digest | 400 `invalid_json` or `invalid_percent` |
| `POST /api/storage/cleanup` | Поместить preview'нутый архивный набор в quarantine или удалить его навсегда | 400 invalid input; 409 stale/busy/referenced state; 500 filesystem/database failure |
| `GET /api/storage/trash` | Список quarantine-записей cleanup | 500 `trash_list_failed` |
| `POST /api/storage/trash/restore` | Восстановить одну quarantine-запись | 400 invalid id; 404 missing trash; 409 busy/destination conflict; 500 restore failure |
| `GET /api/storage/trash/restore/test-stream` | Тестовый restore-stream hook | 404 `not_available`, когда test hook'и выключены |
| `GET, PUT /api/storage/cleanup-policy` | Прочитать или обновить расписанную cleanup-policy и job-state | 400 invalid policy |
| `POST /api/storage/cleanup-policy/run` | Запустить manual cleanup-policy run | 409 `already_running`; 500 `cleanup_failed` |
| `GET /api/storage/cleanup-policy/test-stream` | Тестовый policy-stream hook | 404 `not_found`, когда недоступен |

Если строка превышает существующий лимит размера парсера, `GET /api/usage` и `GET /api/keys` сохраняют агрегаты читаемых строк и добавляют в ответ `usageIncomplete: true` и `usageIncompleteReason: "oversized_rows"`. Диагностика сохраняется в кеше и при инкрементальных добавлениях, в том числе для пустых результатов и отсутствующих совпадений; при перестроении она вычисляется заново. Идентификаторы провайдеров, моделей и API-ключей не сокращаются. Отсутствие флага не доказывает корректность всех строк. Это отдельный сигнал от `historyTruncated`, `entriesTruncated` и покрытия измерений токенов.

Строки в `models`, `providers` и `days[].models` также содержат `cacheHitRate` — долю входных
токенов, полученных из кэша промптов провайдера и ограниченную диапазоном `[0, 1]`. Значение равно
`null`, а не `0`, если провайдер не передал телеметрию кэша или в строке нет входных токенов: отсутствие
данных о кэше и фактическая доля попаданий 0 % — разные сведения, и диаграмма, отображающая их
одинаково, вводит в заблуждение.

:::caution
Endpoint'ы storage cleanup могут перемещать или навсегда удалять архивные данные сессий. Всегда
сначала выполняйте preview и отправляйте возвращённый digest. Если может понадобиться восстановление,
предпочитайте quarantine.
:::

### Модели и каталог

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/catalog` | Вернуть установленный документ каталога Codex | 404 catalog not found |
| `GET /api/models` | Вернуть model-row'ы для дашборда и CLI | `catalog_busy`, когда сборка перегружена |
| `GET /api/client-config?client=...` | Собрать read-only client config для любой поддерживаемой файловой интеграции | 400 unsupported client; 503 catalog unavailable |
| `PUT /api/disabled-models` | Полностью заменить общий список disabled-models | 400 invalid JSON |
| `PUT /api/model-visibility` | Атомарно изменить видимость на уровне провайдера или модели | 400 invalid provider, scope, target or body; 409 `initial_model_selection_pending` (Обновите список моделей и повторите попытку.) |
| `GET, POST /api/custom-models` | Показать список custom-моделей или добавить одну | 400 invalid fields; 404 provider missing; 409 duplicate model |
| `PUT, DELETE /api/custom-models/{id}` | Изменить или удалить одну custom-модель | 400 invalid id/fields; 404 not found; 409 duplicate model |
| `GET, PUT /api/selected-models` | Прочитать allowlist'ы и availability провайдеров либо заменить один allowlist | 400 missing provider/body; 404 unknown provider; PUT 409 `initial_model_selection_pending` |
| `GET, PUT /api/model-presets` | Прочитать пресеты или выбрать режим preset/all/custom | 400 неверный режим или неподдерживаемый пресет; 404 неизвестный провайдер; PUT 409 `initial_model_selection_pending` |

Ручная модель заменяет строку панели Models с тем же провайдером и идентификатором модели. Для OpenAI ручная строка сохраняет `openai/<model>` и поддерживает управление видимостью. При её удалении восстанавливается нативная строка без уточнения аккаунта. Нативные строки с указанием аккаунта остаются отдельными. Нативные маршруты и права аккаунта не меняются. Ненативная цель видимости OpenAI должна соответствовать настроенной ручной модели.


Пока достоверный исходный список моделей не получен, корректные PUT-запросы к `/api/selected-models` и `/api/model-presets` возвращают HTTP 409 с кодом `initial_model_selection_pending`. Обновите список моделей, например через `GET /api/models`, и повторите запрос после успешного получения списка.

### OAuth-аккаунты, ключи провайдеров и ключи data plane

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/oauth/providers` | Показать провайдеров с публичным OAuth-login flow | — |
| `GET /api/key-providers` | Показать провайдеров, настраиваемых через API-key login | — |
| `POST /api/oauth/login` | Запустить OAuth-login или add-account flow | 400 unknown/invalid provider; `oauth_mutation_busy` |
| `POST /api/oauth/login/code` | Отправить manual callback URL или authorization code | 400 invalid provider/code; `oauth_mutation_busy` |
| `POST /api/oauth/login/cancel` | Отменить публичный OAuth-flow в progress | 400 unknown provider |
| `GET /api/oauth/status` | Опрашивать OAuth-flow одного провайдера | 400 unknown provider |
| `POST /api/oauth/logout` | Удалить сохранённый credential выбранного провайдера | 400 unknown provider; `oauth_mutation_busy` |
| `GET, DELETE /api/oauth/accounts` | Показать список masked-аккаунтов или удалить один аккаунт Строки Kiro содержат `autoSelectable` и закрытый `skipReason` при исключении из автоматического выбора; единственный активный аккаунт всё ещё может отправлять запросы. Чтение квоты остаётся необязательным. | 400 invalid provider/id; 404 account missing; `oauth_mutation_busy` |
| `PUT /api/oauth/accounts/active` | Выбрать активный OAuth-аккаунт | 400 invalid provider/account; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` (Anthropic: `selectionCommitted: true`, `retryable: true`; выбор сохранён; повторите тот же запрос, даже если аккаунт уже активен) |
| `GET, PUT, PATCH /api/pool/settings` | Прочитать или обновить policy пула любого вида (codex, anthropic, generic); все три отвечают одинаковыми ключами, а поля, которые вид действительно применяет, перечислены в `supported`; `inert` равно true для пула generic, пока `pool.kernel` выключен и сохранённые `strategy` и `stickyLimit` не применяются; для codex и anthropic оно всегда false и никогда не описывает `enabled`. `autoSwitchThresholdInert` равно false для всех видов, потому что `autoSwitchThreshold` применяется независимо от `pool.kernel` | 400 неизвестный provider, поле, которое вид не поддерживает, или недопустимое значение |
| `GET, PUT, PATCH /api/oauth/accounts/pool` | Прежняя policy пула для Anthropic и обычных OAuth-провайдеров; заменена на `/api/pool/settings` и сохранена для существующих клиентов | 400 codex или api-key provider, либо недопустимая policy |
| `POST /api/oauth/accounts/clear-cooldown` | Очистить runtime cooldown одного OAuth-аккаунта | 400 invalid provider/account |
| `PUT /api/oauth/accounts/alias` | Задать или очистить alias OAuth-аккаунта | 400 invalid provider/account/alias |
| `PUT /api/oauth/accounts/pause` | Приостановить/возобновить Anthropic или обычный OAuth-аккаунт. Body `{ provider, accountId, paused }`; при паузе активного аккаунта выбирается другой пригодный аккаунт, если он есть. | 400 неподдерживаемый provider или неверный body; 404 аккаунт не найден; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` (Anthropic: `pauseCommitted: true`, `retryable: true`; состояние паузы сохранено; сохраните тот же аккаунт и состояние, добавьте `retryAffinityReset: true` и повторите запрос, в том числе после перезапуска сервера) |
| `GET, POST, DELETE /api/providers/keys` | Показать список masked provider-key'ов, добавить/активировать один или удалить один | 400 invalid input; 404 provider/key missing |
| `PUT /api/providers/keys/active` | Выбрать активный ключ провайдера | 400 invalid input; 404 provider/key missing |
| `PUT /api/providers/keys/alias` | Задать или очистить alias provider-key'а | 400 invalid input; 404 provider/key missing |
| `PUT /api/providers/keys/pause` | Приостановить или возобновить один provider API key. Body `{ name, id, paused }`. При паузе активного ключа выбирается следующий доступный ключ по порядку кольца. Успешный ответ содержит итоговый `activeAccountId` (или `null`) и `activeAccountChanged`. | 400 invalid input; 404 provider/key missing |
| `GET, POST, PATCH, DELETE /api/keys` | Показать список, создать, отредактировать или удалить admission key data plane | 400 invalid body/id; 404 key missing |
| `PUT /api/oauth/accounts/affinity-reset` | Подтвердить запись сброса привязок разговоров provider без обязательного аккаунта. Body `{ provider }`; успех: `affinityResetConfirmed: true`. CLI: `ocx account reset-affinity anthropic --json` (`anthropic2` supported). | 400 invalid body/provider; 503 `affinity_reset_not_persisted`, `retryable: true` |

Панель сохраняет предупреждение до подтверждения записи сброса, даже если аккаунт исчез. Ошибка загрузки, пауза или необходимость повторного входа не удаляют попытку. После подтверждения отсутствия аккаунта повтор вызывает `PUT /api/oauth/accounts/affinity-reset` с `{ provider }` и снимает предупреждение только при `affinityResetConfirmed: true`. Операция очищает все привязки, включая созданные после первого сбоя, не выбирает и не возобновляет аккаунты и работает при пустом списке. Удаление с незавершённым сбросом передаёт `retryAffinityReset=true`; ошибка записи возвращает 503 `affinity_reset_not_persisted`, `deletionCommitted: true` и `retryable: true`. Аккаунт уже удалён: повторяйте только сброс. Обычное удаление сохраняет привязки остальных аккаунтов. Сброс доступен только зарегистрированным Anthropic OAuth instances и сохраняет проверки управляющей аутентификации и источника.

Ответы со списками credential'ов намеренно маскируются. OAuth access-token'ы и полные API-key'и
провайдеров клиентам дашборда не возвращаются.

#### Anthropic OAuth: `pause` / `resume`

Команда CLI приостанавливает или возобновляет аккаунт Anthropic OAuth по id или уникальному alias: сначала точное совпадение, затем без учёта регистра. CLI и дашборд используют `PUT /api/oauth/accounts/pause` с `{ provider: "anthropic", accountId, paused }`. Поле `paused` сохраняется в аккаунте и возвращается через `GET /api/oauth/accounts`. Пауза действует и при отключённом проактивном пуле: аккаунт исключается из выбора, привязок сессий и кандидатов после 429. Если приостановлены все аккаунты, запросы получают 403 до возобновления одного из них. Уже отправленные запросы продолжаются; учётные данные и состояние здоровья сохраняются. Пауза переживает перезапуск и повторный вход, но удаляется вместе с аккаунтом. Индивидуальные пороги в эту операцию не входят.

### Провайдеры

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/providers` | Список redacted provider config'ов и состояния discovery | — |
| `POST /api/providers` | Добавить или заменить одного валидированного провайдера и при желании сделать его default | 400 invalid/dangerous destination or config; 409 namespace collision |
| `PATCH /api/providers?name=...` | Обновить допустимые поля провайдера (включая объединяемый блок `headers`), enabled/default state или OpenAI account mode | 400 invalid field or transition; 404 unknown provider |
| `DELETE /api/providers?name=...` | Удалить провайдера, при возможности переназначив default | 404 unknown provider; 409 `last_provider`; 409 `provider_has_dependent_combos` |
| `POST /api/providers/test?name=...` | Выполнить ограниченный live-probe connectivity/model-discovery для провайдера | 404 unknown provider; сбои обычно возвращаются как evidence с `ok: false` |
| `GET /api/provider-quotas` | Прочитать отчёты по provider quota; `refresh=1` форсирует refresh | — |
| `GET, PUT /api/provider-context-caps` | Прочитать или обновить context cap глобально, для всех провайдеров или для одного провайдера | 400 invalid request; 404 unknown provider |
| `GET /api/provider-presets` | Вернуть GUI-presets провайдеров, выведенные из runtime registry | — |

Ответ API лимитов контекста содержит `caps` (активные лимиты) и `values` (последние выбранные
значения, сохраняемые после отключения). Включение лимита провайдера без `value` восстанавливает
его выбор, а при первом включении использует глобальное значение `contextCapValue`.
Это относится и к OpenAI: переключатель не выбирает специальный режим 922k. Активный лимит
ограничивает каждое нативное окно; модели с поддержкой длинного контекста могут расширять окно
только до собственного поддерживаемого предела.
`{ "value": 600000, "setAll": true }` меняет глобальное значение и только активные лимиты.
Провайдеры с отключённым лимитом сохраняют свой выбор для последующего включения.
`{ "setAll": true }` без `value` включает лимиты всех настроенных провайдеров с текущим глобальным
значением и заменяет сохранённый выбор. Отключение сохраняет выбор даже после перезагрузки,
но не применяет его как ограничение.

`provider_has_dependent_combos` — это safety-барьер: сначала удалите или отредактируйте
зависящие combo, и лишь потом удаляйте их провайдера.

### Sidebar и действия, завязанные на согласие

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/github/star` | Прочитать статус star для репозитория через пользовательскую `gh`-сессию | Фиксированные result-code'ы, зависящие от статуса |
| `POST /api/github/star` | Поставить star репозиторию только из аутентифицированного человеческого действия | 403 `agent_consent_required` для agent-driven callers без dashboard-session evidence |
| `GET /api/update/badge` | Прочитать кешированный значок пакета без обращения к реестру; отсутствие кеша, другой канал или возраст от 40 часов дают `unknown: true`. `surface=desktop&session=<id>` читает только указанную сессию настольного приложения. | 400 неверная surface; отсутствующая или истёкшая настольная сессия возвращает `unknown: true` |
| `POST /api/update/desktop-snapshot` | Настольная оболочка публикует состояние отображения обновлятора Tauri через привязанный прокси-клиент | 403 при наличии заголовка `Origin` или без principal с исходным `admin-token`; 400 неверные поля; 413 при размере свыше 1 KiB |

Настольный snapshot — временное состояние отображения, а не запрос на установку. Прокси хранит в памяти не более 32 сессий и удаляет сессию через 180 секунд после последнего heartbeat. Обычный браузер без surface=desktop продолжает читать значок обновления пакета.

После запуска прокси проверяет подходящую установку пакета, если кеш отсутствует или старше 20 часов, а затем проверяет его свежесть каждый час. `OCX_DISABLE_UPDATE_CHECK=1` отключает только автоматические проверки. Явные запросы проверки и запуска продолжают работать.

:::caution
Management-аутентификация доказывает доступ к прокси, но не доказывает согласие тратить
пользовательскую идентичность. Агент не должен обходить `agent_consent_required`. Решение о star
принимает сам пользователь.
:::

### Жизненный цикл системы

`POST /api/system/restart` сохраняет стандартный период drain в 60 секунд, если тело отсутствует или равно `{}`. Сессия управления или токен администратора позволяют явно выбрать более короткий период через `{"drainGraceMs":2000}`. Значение должно быть целым числом от 1 до 60000 миллисекунд. Некорректное тело или значение возвращает 400 без запуска перезапуска; локальная capability, привязанная к целевому процессу, не разрешает этот параметр (403). Поле ответа `drainTimeoutMs` сообщает первый принятый период, который повторные вызовы не меняют. Отсчёт включает задержку отправки ответа; отдельные бюджеты очистки и готовности замены остаются равными 60 и 70 секундам. Прерванный запрос мог уже выполниться: проверьте результат перед повторной отправкой. Автоматическая повторная отправка не добавляется.

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET /api/system/memory` | Вернуть скалярные метрики процесса, heap, stream, response-state, watchdog и active-turn | — |
| `POST /api/system/restart` | Начать restart процесса с учётом drain, не снимая client injection | Возвращает 202; повторные вызовы сообщают о текущем drain |
| `POST /api/stop` | Остановить службу, восстановить native Codex, убрать managed Grok injection и выполнить drain прокси | 409 service ownership conflict; 409 `respawnable_service`, когда обёртка планировщика заданий Windows может перезапустить прокси, а вызывающая сторона — не `ocx stop` (ничего не изменяется); 409, когда установленный менеджер отказывается останавливаться; 409 `service_state_unknown`, когда состояние планировщика заданий не удаётся прочитать (ничего не изменяется; исправьте запрос и повторите) |

### Делегирование аутентификации Codex

`GET /api/settings` возвращает эффективный boolean `codexAccountPickerEnabled`. `PUT` этого strict
boolean при включении пустой map создаёт privacy-safe selector'ы, сохраняет существующие labels,
сначала записывает config и лишь затем один раз запускает bounded catalog convergence, если видимость
picker изменилась. `catalogRefreshPending: true` в успешном ответе означает, что настройка сохранена,
но catalog refresh нужно повторить через `POST /api/sync`.

Корневой dispatcher management API делегирует каждый запрос `/api/codex-auth/*` менеджеру
аккаунтов Codex. Его маршруты таковы:

| Метод и путь | Назначение | Особые ошибки |
| --- | --- | --- |
| `GET, POST, DELETE /api/codex-auth/accounts` | Показать/обновить список либо удалить аккаунты Codex. POST сохранён только как отключённый endpoint совместимости; успешный DELETE включает `catalogRefreshPending`. | POST всегда возвращает 403 `manual_import_disabled`; 400 при неверных данных DELETE |
| `PUT /api/codex-auth/accounts/alias` | Задать или очистить alias аккаунта | 400 invalid account/alias |
| `PUT /api/codex-auth/accounts/pause` | Вручную приостановить или возобновить аккаунт и существующие записи основного аккаунта и пула с той же идентичностью; возвращает `affectedAccountIds` | 400 неверный аккаунт/состояние; 404 аккаунт не найден; 503 данные идентичности основного аккаунта заняты или недоступны для чтения |
| `PUT /api/codex-auth/accounts/pause-exhausted` | Поставить на паузу аккаунты с исчерпанной квотой | Сбои mutation-lock превращаются в 503 |
| `POST /api/codex-auth/accounts/clear-cooldown` | Очистить runtime cooldown для одного аккаунта или для всех | 400 invalid id |
| `GET, PUT /api/codex-auth/active` | Прочитать или выбрать активный аккаунт | 400 invalid or missing account; 409 paused/legacy-row conflict или `account_selection_unavailable` |
| `PUT /api/codex-auth/auto-switch` | Задать глобальный порог через `{ threshold }` без `id` или переопределение аккаунта через `{ id, threshold }`; `id: '__main__'` выбирает аккаунт Codex Desktop. При указанном `id` значение `threshold: null` удаляет переопределение и восстанавливает наследование глобального порога | 400 invalid id/threshold; 404 missing account |
| `PUT, PATCH /api/codex-auth/pool-strategy` | Обновить стратегию выбора в пуле аккаунтов Codex | 400 invalid strategy/config |
| `PUT /api/codex-auth/failover` | Задать порог failover аккаунтов | 400 invalid threshold |
| `GET /api/codex-auth/quota` | Прочитать кэшированное состояние квоты по аккаунтам | — |
| `GET /api/codex-auth/reset-credits` | Проверить право аккаунта на reset credit | 400 missing account id; upstream status passthrough; 500 lookup failure |
| `POST /api/codex-auth/reset-credits/consume` | Израсходовать доступный reset credit. Необязательный `operationId` (UUIDv4) делает списание идемпотентным: тот же id воспроизводит один сохранённый результат вместо расходования второго кредита. Требуется активный сеанс панели управления. | 403 `session_required`; 400 missing account id или некорректный `operationId`; 409 `identity_mismatch`, если id принадлежит другому аккаунту; upstream status passthrough; 503 `server_busy`, `capacity` или `unavailable`; 500 consume failure |
| `POST /api/codex-auth/login` | Запустить login или reauthentication для Codex | 400 invalid request; conflict/busy login states |
| `POST /api/codex-auth/login/code` | Отправить manual code для login-flow Codex | 400 invalid flow/code |
| `POST /api/codex-auth/login/cancel` | Отменить только ожидающий вход Codex с `{ "flowId": "..." }` | 400 ID потока отсутствует, неизвестен или не ожидает завершения |
| `GET /api/codex-auth/login-status` | Опрашивать flow или login-state аккаунта. Завершение нового аккаунта включает `catalogRefreshPending: true` только при необходимости восстановления. | Неизвестные flow'ы сообщаются как `expired`; отсутствие активного flow — как `idle` |

`PUT /api/codex-auth/active` требует `{ "accountId": "<id>" }` или явно указанного
`{ "accountId": null }` для сброса выбора. Повторный выбор текущего аккаунта считается явным
выбором, даже если другой процесс изменил сохранённый аккаунт. Сервер сохраняет остальные
сохранённые настройки и отклоняет выбор аккаунтов, удалённых или приостановленных после загрузки
панели управления. Если сохранённая конфигурация недоступна или некорректна, текущий выбор
в работающем процессе и привязка запросов к аккаунту не меняются; перед повторной попыткой
перезагрузите настройки. Успешный ответ описывает зафиксированный выбор. Существующие правила
квот и failover по-прежнему могут снять закрепление; `pinDrained` сообщает известную на данный
момент причину снятия закрепления.

Если config row нового аккаунта сохранён, но credential setup не завершён, OAuth `login-status`
сообщает `status: "error"` и содержит
`code: "codex_credential_persistence_failed"`, `accountId`, `needsReauth: true` и при необходимости
`catalogRefreshPending: true`; детали storage error не раскрываются. Account row остаётся сохранённым:
перед повторным созданием аккаунта выполните reauthentication или удалите его.

Если внутри этого delegated family writer конфигурации или refresh credential'ов не получает lock
в разумное время, возвращается HTTP 503 с кодом `CONFIG_MUTATION_LOCK_UNAVAILABLE`. Клиенту нужно
немного подождать и повторить запрос, а не трактовать это как постоянный сбой аккаунта.

Создание и удаление аккаунта записывает credentials/config до catalog convergence. Сбой или
отложенная попытка обновления каталога не откатывает сохранённое изменение аккаунта и не раскрывает
в ответе внутренние сведения о provider, account, path или credentials: клиент получает только
boolean завершения. При удалении аккаунта его selector binding сохраняется, поэтому exact routes
fail closed, пока аккаунт отсутствует, а при повторном добавлении того же id восстанавливается тот же
селектор.

## Как выбрать клиента

Для обычного администрирования самый безопасный guided-workflow даёт
[Веб-дашборд](/guides/web-dashboard/). Для headless-host'ов и automation используйте
соответствующие команды `ocx`: они обращаются к тому же живому API и возвращают ненулевой код,
если прокси недоступен или операция завершилась неудачей. Прямой HTTP полезнее всего там, где
интеграции нужен точный контракт endpoint'ов, описанный выше.

## Удалённые сессии и ротация ключей данных

`POST /api/keys/rotate {id}` начинает десятиминутный overlap и один раз возвращает новый секрет. `POST /api/keys/rotate/commit {id,rotationId}` подтверждает, `DELETE /api/keys/rotate {id,rotationId}` отменяет. Требуется management auth; ключ данных не подходит. `POST /api/session/logout` требует текущую `gui-session`, совпадающий Origin и CSRF. Admin token получает 403 и не может создать consent session.

## Порог использования аккаунта Anthropic

`PUT /api/oauth/accounts/auto-switch`

Экземпляры Anthropic OAuth и общие OAuth-провайдеры, включая Google Antigravity; `{ provider, accountId, threshold }` принимает целое 0–100 или null для наследования. Отсутствие порога недопустимо; провайдеры API-ключей и неподдерживаемые провайдеры отклоняются с 400. Сохранённое переопределение переживает перезапуск и повторный вход и удаляется вместе с аккаунтом. Общие пулы наследуют `providers.<name>.oauthAccountFailover.autoSwitchThreshold` (по умолчанию 80); экземпляры Anthropic наследуют свой `anthropicAccountPool.autoSwitchThreshold` (по умолчанию 80). В общем пуле явный положительный порог провайдера или любое переопределение аккаунта включает лимит без требования `pool.kernel` или стратегии; явный `enabled: false` провайдера по-прежнему отклоняет проактивный выбор.

DTO содержит `autoSwitchThresholdOverride` (целое/null), `autoSwitchThreshold` (порог пула) и `effectiveAutoSwitchThreshold`. 0 отключает только переключение по использованию; пауза и восстановление после 429 сохраняются.

HTTP: 400 invalid/unsupported; 404 missing account; `oauth_mutation_busy` on lock contention.

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` only for an authoritative million-token window; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.
