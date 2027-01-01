---
title: 연동
description: 대시보드에서 OpenCode, Pi, OMP, Hermes, OpenClaw, Kimi Code, gjc, DeepSeek Harness, MiniMax Code, ZCode, Prime Agent, Aside, Raycast, omo, Cline CLI, Kilo, Command Code와 Factory Droid를 opencodex에 연결합니다. 클라이언트마다 스위치가 하나씩 있으며 기록 전마다 백업합니다.
---

**라우트** 페이지는 클라이언트의 설정 파일에 opencodex 프로바이더 블록을 쓰고 다시 제거합니다. 다음 클라이언트는 각각 스위치로 관리합니다.

Windows에서 절대 경로가 필요한 오버라이드는 드라이브 문자(`C:\Users\me\client`) 또는 UNC 공유(`\\server\share\client`)를 포함해야 합니다. 현재 드라이브에 의존하는 `\Users\me\client`와 `/client/config`는 거부됩니다. `~`를 지원한다고 명시된 선택자는 유효 홈을 기준으로 확장합니다. Gentle Shell은 `~`를 확장하지 않습니다.

| 클라이언트 | 설정 파일 | 형식 | 변경 적용 시점 | 자격 증명 |
|---|---|---|---|---|
| OpenCode | `~/.config/opencode/opencode.json` | JSON | 다음 직접 실행 시 | `OPENCODEX_OPENCODE_API_KEY` |
| Pi | `~/.pi/agent/models.json` | JSON | 새 세션에서 | 루프백 자리표시자 |
| OMP | `~/.omp/agent/models.yml` | YAML | OMP 재시작 후 | `opencodex-loopback` 자리표시자 |
| Hermes | `~/.hermes/config.yaml` | YAML | 새 세션에서 | `OPENCODEX_HERMES_API_KEY` |
| OpenClaw | `~/.openclaw/openclaw.json` | JSON5 | 실행 중인 게이트웨이에 즉시 | `OPENCODEX_OPENCLAW_API_KEY` |
| Kimi Code | `~/.kimi-code/config.toml` | TOML | 재시작 또는 `/reload` 시 | 루프백 자리표시자 |
| gjc | `~/.gjc/agent/models.yml` | YAML | 새 세션 또는 `/model` 열 때 | 비밀 정보가 아닌 루프백 자리표시자 |
| DeepSeek Harness Desktop (`dsh`) | `$DSH_HOME/profiles/desktop/cordis.patch.yml` (기본값 `~/.dsh/profiles/desktop/cordis.patch.yml`) | YAML | 즉시 다시 읽음 | 비밀 정보가 아닌 루프백 bearer 자리표시자 |
| DeepSeek Harness TUI (`dsh-tui`) | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml` (기본값 `~/.dsh/profiles/dsh-tui/cordis.patch.yml`) | YAML | 즉시 다시 읽음 | 비밀 정보가 아닌 루프백 bearer 자리표시자 |
| MiniMax Code | `~/.minimax/config.yaml` | YAML | 새 세션 또는 모델 선택기 열 때 | 루프백 자리표시자 |
| Prime Agent | `~/.prime/agent/models.json` | JSON | 새 세션에서 | 루프백 자리표시자 |
| ZCode | `~/.zcode/v2/provider_config.json` (schemaVersion 1); 레거시 대체 경로: `~/.zcode/v2/config.json` | JSON | 재시작 시 | 루프백 자리표시자 |
| Aside | `~/.aside/u/<account>/models.json` | JSON | Aside를 완전히 종료하고 다시 열 때 | 루프백 자리표시자 |
| Raycast | `~/.config/raycast/ai/providers.yaml` | YAML | 저장 즉시 — Raycast가 파일을 감시함 | 없음 — 루프백 전용 |
| omo | `~/.omo/agent/models.json` | JSON | 새 세션에서 | 루프백 자리표시자 |
| Cline CLI | `~/.cline/data/settings/providers.json` 및 같은 위치의 `models.json` | JSON 파일 쌍 | Cline을 중지하고 다시 시작한 뒤 | 루프백 자리표시자 |
| Kilo | `~/.config/kilo`에서 먼저 존재하는 `kilo.jsonc`, `kilo.json`, `opencode.jsonc`, `opencode.json`, `config.json` (`XDG_CONFIG_HOME`로 디렉터리 변경 가능, 모두 없으면 `kilo.jsonc` 생성) | JSONC | 새 세션에서 | `OPENCODEX_KILO_API_KEY` |
| Command Code | `~/.commandcode/providers.json` (Windows 기본 홈 사용 시: `HOME ?? USERPROFILE` 값이 비어 있거나 공백만으로 구성되지 않은 Windows 절대 경로일 때만 사용하고, 그 외에는 `homedir()` 사용. 별도로 전달된 홈은 유지. 해당 홈 아래의 `.commandcode\providers.json`) | JSON | 다음 Command Code 실행 시 | 없음 — 키 없는 루프백 (`apiKey: false`). 데스크톱 앱은 자체 로그인이 필요하며 opencodex는 `auth.json`을 기록하지 않습니다 |
| Factory Droid | `~/.factory/settings.json` (`%USERPROFILE%\.factory\settings.json` Windows에서) | JSON | 파일 변경 시 즉시 | 키 없는 루프백 |
| [Gemini CLI](/guides/integrations/#gemini-cli) | `~/.gemini/.env` + `settings.json` (`GEMINI_CLI_HOME`) | dotenv + JSON | 다음 실행 | 루프백 자리표시자 또는 이미 있는 키 |

생성된 카탈로그에는 각 프로바이더 선택에서 활성화된 모델만 들어갑니다. Pi와 Aside를 포함한 다운로드와 관리형 연동 모두에 적용됩니다. 관리 모델 목록에는 전체 모델이 계속 표시되어 추가 모델을 활성화할 수 있습니다.

Gajae 기본 제공 프리셋에서는 라우팅 선택을 `~/.gjc/agent/config.yml`에 유지하세요.

```yaml
modelProfile:
  proxyProvider: opencodex
  proxyMode: always
```

일반 `gjc` 시작 시 적용할 `modelProfile.default`는 원하는 값으로 유지하세요. 관리형 연동은 `models.yml`의 `providers.opencodex`만 소유합니다. 이 프로바이더를 새로 고치거나 비활성화해도 프리셋 선택은 다시 쓰지 않습니다. 내보낼 모델 선택을 바꾼 뒤 연동을 새로 고치세요.

지원되는 추론 강도 단계가 있는 GJC 모델은 `reasoning: true`, `thinking.levels`, `compat.supportsReasoningEffort`를 내보내 GJC에서 강도를 선택할 수 있게 합니다. 네이티브 Codex 모델은 카탈로그에 단계가 없어도 표준 단계를 내보냅니다. 알려진 단계가 없는 모델은 이 필드들을 생략합니다. `none`은 강도를 보내지 않고 `ultra`는 전송 시 `max`로 바뀌므로 선택지에서 제외합니다. 모델 옵션을 갱신하려면 연동을 새로 고치세요.

관리형 OpenCode 연동은 `provider.opencodex`(opencode V1)와 `providers.opencodex`(opencode V2) 두 조각을 소유합니다. 두 블록 모두 선언된 모델별 추론 선택지와 기본값을 같은 내용으로 가집니다. 레거시 블록은 모델 options의 기본값과 변형 맵으로, V2 블록은 모델 settings와 네이티브 변형 배열로 표현하며 둘 다 기록하고 동기화합니다. 두 블록은 같은 프로바이더와 모델 ID를 가리키고 opencode V2는 이를 프로바이더 항목 하나로 병합합니다. Apply, Refresh, Disable, Restore는 두 조각 모두에 작용하며 다른 프로바이더, 에이전트, 단축키, MCP 항목은 유지됩니다. 이 모델 정의는 Kilo 내보내기와 `ocx opencode` 런처와 같은 유효 정규 모델 메타데이터에서 만들어집니다. 명시적 사용자 지정 오버라이드는 항상 우선하고 비워 둔 단계는 그대로 유지되며, 단계나 기본값을 지어내지 않습니다. 신뢰할 수 있는 컨텍스트 한도는 출력 한도와 함께 전달됩니다. 출력은 알려진 값(명시적 또는 카탈로그 메타데이터)이 우선하고, 알려지지 않았으면 스키마 필수 폴백 값 `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))`이 사용되며, 신뢰할 수 있는 컨텍스트가 없으면 limit 블록 전체가 생략됩니다. 기능, 강도 단계, 기본값, 선택적 입력 한도는 알려진 경우에만 기록됩니다. V2 블록의 네이티브 capabilities 객체에는 알려진 tools 값이 필요해서 도구 지원 여부를 알 수 없으면 일부만 쓰지 않고 객체 전체를 생략하며, 레거시 쪽 모달리티 선언은 그대로 남습니다. 단계를 지어내는 대신 제어만 기록합니다. V2 블록은 항상 명시적인 변형 배열을 가지며 선언이 없으면 비어 있는데, 생략하면 OpenCode가 low/medium/high를 합성하기 때문입니다. 고정된 추론은 알려졌지만 조절 가능한 단계가 없는 모델에는 선택 가능한 강도 대신 비활성 전용 억제가 기록됩니다. 레거시 OpenCode 블록과 Kilo 모두 클라이언트가 그냥 생성했을 각 단계 ID를 전부 비활성화합니다. 어느 쪽도 선택 가능한 강도를 추가하지 않습니다. 선택 가능한 변형(모델 자신의 단계가 `none`을 선언한 경우의 `none` 포함)은 알려진 경우에 기록되는 기본 추론 강도를 덮어쓸 수 있습니다. 클라이언트가 무엇을 선택하든 프록시의 업스트림 고정 정책은 계속 실제 요청에 적용됩니다.

**DeepSeek Harness (DSH)**

관리형 연동에는 **DSH 0.1.0-rc.6** 이상이 필요합니다. Desktop은 `dsh`, TUI는 `dsh-tui`를 선택하세요. DSH 0.1.7 이상은 각 프로필의 `cordis.patch.yml`에서 `[id=llm-pi-ai].config.providers.opencodex` 변경 사항을 즉시 반영합니다. 두 프로필을 각각 활성화하고 새로 고칠 수 있습니다.

패치가 없으면 Desktop은 `$DSH_HOME` 아래의 `profiles/desktop/package.json`을 확인합니다. TUI는 이 파일과 `profiles/dsh-tui/package.json`, Desktop 패치를 확인합니다. TUI는 세 파일이 모두 없다고 확인된 경우에만 기존 설정을 사용합니다. 해당 앱을 한 번 실행하세요. 그래도 패치가 없으면 해당 프로필에 내용이 `[]`인 `cordis.patch.yml`을 만드세요.

Desktop 패치와 매니페스트가 없으면 Desktop은 `$DSH_HOME/settings.yaml`의 `llm-pi-ai.providers.opencodex`를 사용할 수 있습니다. Desktop과 TUI 프로필 모두 패치와 매니페스트가 없을 때만 TUI가 `$DSH_HOME/settings.yaml` 파일을 사용합니다. 연동을 끄면 이 파일에 빈 맵 `providers: {}`가 남을 수 있습니다. 공유 블록은 한 번에 하나의 연동만 관리할 수 있습니다. 다른 연동이 같은 블록을 대상으로 삼으면 `conflict`가 표시됩니다.

`settings.yaml`의 블록을 관리하는 동안 패치가 생기면 Apply가 `superseded_store`를 반환합니다. 블록을 소유한 연동에서 Disable을 실행하고 삭제에 성공한 경우에만 프로필을 활성화하세요. `conflict` 또는 `unsafe`가 나오면 중단하고 표시된 파일을 확인하세요. DSH가 이미 블록을 프로필로 가져왔다면 관리를 맡기 전에 해당 항목을 검토하세요.

블록을 직접 삭제하면 대시보드에 연동이 꺼진 것으로 표시돼도 OpenCodex에 소유 기록이 남을 수 있습니다. 중단된 작업부터 마무리하세요. 소유자가 Desktop이면 `ocx client off dsh`를, TUI이면 `ocx client off dsh-tui`를 실행합니다. 명령이 성공한 뒤 다른 연동을 켜세요. 소유 기록을 해제하거나 중단된 작업을 마칠 때는 디렉터리 링크를 포함해 원래 `DSH_HOME` 경로를 사용하세요.

Apply와 Refresh는 관리되는 YAML 블록만 수정합니다. Apply와 Refresh는 기본 모델과 `deepseek-official`을 유지합니다. Restore는 파일 전체를 교체합니다. 파일이 변경된 경우 Restore는 확인을 요청하고 현재 파일을 백업한 후 교체합니다. 이후 변경 사항이 사라질 수 있습니다. 두 연동은 루프백 전용이며 실제 자격 증명을 기록하지 않습니다.

MiniMax Code는 `MINIMAX_DATA_DIR`, 다음으로 `MAVIS_DATA_DIR`를 확인한 뒤 기본값 `~/.minimax`를 사용합니다. 관리형 블록은 `custom_provider.opencodex`만 소유합니다. `defaultModel`, 선택된 MiniMax 자격 증명 출처, MiniMax 로그인은 바꾸지 않습니다. 연결 후 MCode에서 `custom_provider:opencodex/<provider/model>` 항목을 선택하세요. 연동을 새로 고치면 모델별로 신뢰할 수 있는 컨텍스트 창과 추론 강도 선택지도 갱신합니다. 알 수 없는 기능은 생략하고 MCode 세션이 소유한 현재 강도는 유지합니다.

Prime Agent는 `PRIME_AGENT_CODING_AGENT_DIR`를 먼저 확인하고 없으면 `~/.prime/agent`를 사용합니다. 프록시와 에이전트가 서로 다른 파일을 가리키지 않도록 상대 경로는 거부합니다. 관리형 블록은 `providers.opencodex`만 소유하므로 다른 프로바이더와 사용자가 설정한 `modelOverrides`는 유지됩니다. Prime Agent는 세션 시작 시 `models.json`을 읽으므로 연결 후 새 세션을 시작하세요.

Aside는 로컬 프로필을 포함해 등록된 프로필마다 별도 모델 카탈로그를 유지합니다. opencodex는 로컬 프로필까지 모두 나열하고, 함께 동기화하거나 프로필별로 제어할 수 있습니다. 연동을 전환해도 Aside의 활성 계정은 바뀌지 않습니다. 이전에 Aside를 연결했다면 모든 프로필이 기본으로 활성화되며 개별 제외 설정은 이후 동기화에서도 유지됩니다.

Aside만의 주의 사항이 있습니다. 실행 중인 앱이 `models.json`을 직접 다시 쓰므로 적용 후에는 Claude Desktop을 재시작할 때처럼 Aside를 완전히 종료하고 다시 여세요. Aside 블록은 루프백 전용이며 실제 자격 증명을 담지 않습니다.

관리형 Raycast 연동은 **macOS와 Windows**를 지원합니다. Custom Providers는 **Raycast Pro** 기능입니다. 무료 플랜에서도 파일은 쓰지만 Raycast가 읽지 않으므로 `ocx integration client status --client raycast`와 **라우트** 페이지에 경고가 표시됩니다. macOS나 Windows에서 Raycast → Settings → AI → **Reveal Providers Config**를 한 번 열어 `ai` 폴더를 만드세요. 지원 플랫폼에서 opencodex는 이 폴더로 설치 여부를 판단하며 폴더가 생기기 전에는 미설치로 보고합니다. 폴더가 있어도 Linux는 지원하지 않습니다.

상태 필드 `aiDirPresent`는 Raycast 앱 설치 여부나 플랫폼 지원 여부와 관계없이 `~/.config/raycast/ai`의 존재만 알려줍니다. Raycast를 설치했거나 사용할 수 있다는 증거는 아닙니다. CLI는 `plan`을 별도 줄에 출력하고 `aiDirPresent`가 false이면 macOS/Windows 설정 안내를 추가합니다. `--json`은 중첩된 `raycast` 블록을 포함한 원시 상태를 유지합니다. Raycast는 macOS와 Windows 모두에서 `~/.config/raycast/ai/providers.yaml`을 읽고 `XDG_CONFIG_HOME`은 따르지 않으므로 이 경로를 옮길 수 없습니다.

관리형 블록은 파일의 `providers` 배열에 있는 `id: opencodex` 항목 하나입니다. `name: OpenCodex`, `base_url: http://<host>:<port>/v1`, 그리고 각각 `abilities`를 가진 모든 라우팅 모델을 포함합니다. 내보내기는 클라이언트 규약에 따라 `tools`와 `system_message`를 `true`로 설정합니다. `vision`은 카탈로그의 입력 모달리티를 따르고, 모델에 추론 강도 단계가 있으면 `reasoning_effort`를 설정하며, 추론 모델에서는 `temperature`를 끕니다. 다른 프로바이더는 유지되고 Disable은 opencodex 항목만 제거합니다. 파일이 저장되면 Raycast가 즉시 변경을 읽어 재시작이 필요하지 않습니다. 모델은 Raycast의 모델 선택기에서 **OpenCodex** 그룹에 표시됩니다. Raycast는 선택적 `api_keys`를 지원하지만 opencodex는 의도적으로 생략하고 루프백 밖이나 수용 인증이 필요한 목적지는 거부합니다. 이 연동은 opencodex가 요구하는 수용 헤더를 제공할 수 없습니다.

macOS 비공개 환경설정은 Pro 여부를 알려주는 참고 정보일 뿐입니다. Windows는 이를 읽지 않고 플랜을 알 수 없음으로 보고합니다. 플랜 감지 결과로 쓰기를 허용하거나 막지 않습니다. 내보내기 메타데이터에는 신뢰할 수 있는 도구 지원 플래그가 없으므로 `tools: true`가 모든 라우팅 모델의 도구 지원을 입증하지는 않습니다. 비전과 강도 플래그는 카탈로그 메타데이터를 따르고, 강도 단계가 있는 모델의 temperature를 끄는 것은 보수적인 내보내기 동작입니다. 프로바이더 값은 유지되지만 YAML 형식과 주석의 보존은 보장하지 않습니다. 형식은 [Raycast 사용자 설명서](https://manual.raycast.com/ai/custom-providers)에 문서화되어 있습니다.

Raycast CLI 내보내기와 대시보드 다운로드는 설정된 비인증 루프백 리스너를 포함해 실행 중인 서버의 목적지와 수용 정책을 사용합니다. `ocx ensure`는 저장된 설정 스냅샷에서 Raycast를 새로 고치지 않습니다. 스냅샷은 실행 중인 서버와 다를 수 있기 때문입니다. 서버 시작과 명시적 동기화가 카탈로그 갱신 경로입니다.

Cursor에는 탭이 있지만 이 스위치들에는 속하지 않습니다. 일반 Cursor는 자체 백엔드에서 사용자 지정 엔드포인트를 호출하므로 공개 터널이 없으면 루프백 프록시에 닿지 않습니다. 별도의 Cursor Private Inference 빌드는 Cursor 안에서 설정합니다. **Cursor** 탭은 읽기 전용이며 설치된 빌드를 감지하고 Cursor에 붙여넣을 Base URL과 API Key, Cursor가 프록시로 보낸 마지막 요청을 보여줍니다. 자세한 내용은 [Cursor Private Inference](/ko/guides/cursor-private-inference/)를 참고하세요.

경로는 클라이언트가 제공하는 환경 오버라이드를 따릅니다. OMP에서는 `OMP_PROFILE`이 명시적으로 비어 있어도 존재하기만 하면 `PI_PROFILE`보다 우선합니다. 이름이 있는 프로필은 `PI_CONFIG_DIR`을 사용자 홈 기준 디렉터리 이름으로 사용하고 `PI_CODING_AGENT_DIR`은 무시합니다. 이름이 있는 프로필이 없으면 `PI_CODING_AGENT_DIR`이 우선합니다. OMP는 프로바이더 수준 헤더를 지원하지만 첫 연동은 의도적으로 루프백 전용입니다. 원격 `x-opencodex-api-key` 연결은 추후 작업입니다. 옮겨진 `HERMES_HOME`, `KIMI_CODE_HOME`, `XDG_CONFIG_HOME` 경로도 추측하지 않고 따릅니다. 표에는 클라이언트별 기본값을 표시했습니다.

네이티브 OpenAI 모델에서 생성된 OMP 블록은 모델 수준 Responses API를 선택해 이미지 입력과 추론 강도 제어를 유지합니다. 라우팅 모델은 기존 어댑터와 호환되도록 프로바이더의 Chat Completions 방식을 유지합니다.

OpenClaw에는 역할이 서로 다른 여러 설정이 있습니다. `OPENCLAW_CONFIG_PATH`는 파일을 선택합니다. `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE`, `OPENCLAW_HOME`은 상태 디렉터리를 선택하며 탐지도 이 위치를 봅니다. 따라서 프로필이나 이동한 홈은 설치된 것으로 인식하고 설정 파일 경로 오버라이드는 파일만 옮깁니다. 이전 `.clawdbot` 구조도 찾습니다. 최신 디렉터리가 있으면 우선하고, 없을 때만 이전 디렉터리를 사용합니다.

이 경로들은 **절대 경로**이거나 `~`로 시작해야 합니다. 상대 경로는 각 프로세스가 시작한 디렉터리에 따라 달라지므로 해석하지 않고 거부합니다. 백업에도 경로를 저장하므로 다음 날에도 같은 파일을 가리켜야 합니다.

opencodex는 자체 환경에서 이 값을 읽습니다. 게이트웨이가 프로필이나 옮겨진 홈에서 실행된다면 opencodex도 같은 변수를 설정해 시작하세요. 그렇지 않으면 다른 설치를 올바르게 따라가게 됩니다.

CLI의 `ocx integration client enable|disable --client <id>`는 대시보드 토글처럼 이 컴퓨터만 바꿉니다. route 의도를 쓰는 Remote Link Home에서는 이 변경을 Home 자신의 결정으로 기록하므로 `ocx sync`가 유지하고, 연결된 Child는 기본값을 그대로 따릅니다. Child가 상속하는 값을 바꾸려면 `ocx route to <client> on|off`를 사용하세요. Remote Link Child에서는 일반 토글을 거부하고 그 기기용 Home 명령을 출력합니다. 해당 Child만 제외하려면 그곳에서 `ocx route to <client> off --local`을 사용하세요. [Remote Link](/ko/guides/remote-link/)를 참고하세요.

## Orca

Orca의 **사용량 → 컴퓨터**에서 **로컬** 표시가 붙은 컴퓨터를 선택하세요. 활성 워크스페이스가 원격 컴퓨터라면 로컬 프록시가 켜져 있어도 그 원격 컴퓨터의 사용률이 표시될 수 있습니다.

Orca와 OpenCodex는 사용률을 갱신하는 시점이 다릅니다. Orca에서 Codex 사용량을 새로고침한 뒤 같은 기간의 수치를 비교하세요. Orca의 사용률이 20%라면 남은 한도는 80%입니다.

OpenCodex를 업데이트할 때 Orca가 열려 있었다면 작업을 마치고 Orca를 완전히 종료한 뒤 **Orca 실행**을 눌러 새 실행기를 적용하세요.

Windows x64에서 npm이나 소스 코드로 OpenCodex를 실행 중이면 **라우트 → Orca** 또는 개요의 Codex 옆 **Orca** 카드에서 프록시를 켜거나 끌 수 있습니다. 진행 중인 작업을 마치고 Orca를 완전히 종료한 뒤 **Orca 실행**을 누르세요. 설정은 이 버튼으로 다음에 열 때 적용되며 실행 중인 세션은 그대로 유지됩니다.

설정을 확인할 수 없으면 카드나 탭에서 **재시도**를 누르세요. 설정을 바꾸거나 Orca를 실행하지 않고 저장된 값을 다시 읽습니다.

**Orca 실행**을 누르면 OpenCodex가 내장 Bun으로 `<OPENCODEX_HOME>/orca-launcher/`에 전용 실행기를 만듭니다. 기존 실행기를 교체할 때는 여유 공간이 약 350MB 필요합니다. 단독 실행 파일로 배포된 OpenCodex는 Codex 설정을 공유합니다.

- **켜짐**이면 Orca의 내장 Codex 채팅이 OpenCodex를 거칩니다. 기본 계정 사용량 창에는 라우팅할 수 있는 GPT 계정의 용량을 반영한 통합 사용률이 표시됩니다. 5시간과 주간 사용률은 각 구간에 최신 통합값이 있을 때만 바뀝니다. 통합값이 없거나 오래되면 원래 계정 값을 표시합니다. 통합 사용률에는 공통 초기화 시각이 없습니다. 계정 이름과 초기화 크레딧, 이용 제한은 기존 계정 기준입니다.
- **꺼짐**이면 일반 Codex의 프록시 설정과 관계없이 기본 ChatGPT 계정으로 직접 연결하고 해당 계정의 사용률을 표시합니다.

로컬 단독 실행 대시보드, 사용자별 기본 경로에 설치한 Orca와 npm Codex, 기본 ChatGPT 프로바이더를 지원합니다. 시작 메뉴 등으로 열면 Orca가 선택한 [Codex 홈](/ko/guides/codex-integration/) 설정을 따릅니다. **Codex 설정 공유**만 표시되면 전용 실행기를 사용할 수 없는 환경입니다. 이 기능은 Orca 파일, 바로 가기, 전역 Codex 설정을 변경하지 않습니다. 원격 호스트, WSL, 사용자 지정 프로바이더는 적용 대상에서 제외됩니다.

Orca의 Codex 채팅에서 메시지를 보낸 뒤 [앱별 사용량](/ko/guides/web-dashboard/#앱별-사용량)에서 **Orca**를 선택하세요. Orca 터미널에서 직접 실행한 일반 Codex CLI는 Codex로 집계될 수 있습니다.

## 스위치가 아닌 다른 다섯 서피스

**API Keys**는 클라이언트가 아니라 opencodex 자체 자격 증명을 관리합니다. **Codex CLI**는 프록시 서비스가 직접 연결합니다. opencodex를 시작하면 적용되고 멈추면 네이티브 라우팅이 복원되므로 파일별 스위치가 없습니다. **Claude**는 자체 활성화 플래그와 Desktop의 Save/Apply 흐름을 유지하고, **Grok Build**는 모델을 선택한 뒤 적용하는 경계를 유지합니다. 모두 이 기능보다 먼저 있던 동작이며 바뀌지 않았습니다. **Cursor**는 아무 파일도 쓰지 않습니다. 탭에서 탐지 결과, 게이트웨이 값, 마지막 요청을 보여주고 나머지는 Cursor Private Inference 안에서 처리합니다.

## 롤백

쓰기 성공 전마다 파일 스냅샷을 먼저 남기므로 이전 상태를 복구할 수 있습니다.

- **Undo**는 파일이 아직 opencodex가 기록한 내용과 같을 때 최신 작업에 표시됩니다.
- **Restore this point…**는 오래된 작업이나 작업 이후 파일이 바뀌었을 때 표시됩니다. 이후 변경을 넘어서 복원하려면 최신 편집을 교체하기 전에 다시 확인합니다. 그 편집도 백업하므로 복원 작업 자체를 되돌릴 수 있습니다.
- 클라이언트마다 백업 열 개를 보관합니다. 이를 넘으면 가장 오래된 스냅샷 파일을 제거하고 해당 기록 행에 **Backup expired**를 표시합니다.

Disable은 opencodex가 소유한다고 기록한 항목만 제거합니다. 이후 파일이 바뀌었다면 opencodex 항목이 온전한지와 파일 형식에 따라 동작이 달라집니다. 엄격한 JSON 설정(Pi 등)에서는 블록 **옆에** MCP 서버나 자체 프로바이더를 추가하면 **Update needed**가 표시됩니다. 새로 고칠 때 사용자 항목을 유지하며 병합하지만 형식이 정규화될 수 있습니다. 예외는 JSON이 정확히 다시 쓸 수 없는 값입니다. `1e999` 같은 유한하지 않은 수, 다시 쓰면 반올림되는 수(아주 큰 정수나 0으로 사라질 만큼 작은 수), `-0`, 같은 객체에 중복된 키, 1000단계보다 깊은 중첩이 있으면 내용을 조용히 바꾸거나 버리지 않도록 스위치를 잠급니다. **OpenCode, OpenClaw, OMP, DSH, Hermes, Kimi Code, Gemini CLI**도 주변 편집의 영향을 받지 않습니다. 이들의 기록기는 소유한 프로바이더 범위만 바이트 단위로 수정해 나머지 파일을 다시 쓰지 않기 때문입니다. 주석을 담을 수 있는 나머지 형식(gjc, MiniMax Code, Raycast: 원본 보존 기능이 없는 일반 YAML)이나 opencodex 항목 자체가 수정된 경우에는 어떤 편집이 사용자 것인지 추측하지 않고 스위치를 잠그고 Disable을 거부합니다.

Gemini CLI는 예외입니다. 연결된 동안 세 설정 중 하나를 바꿔도 스위치를 끌 수 있습니다. 바꾼 설정은 남고 나머지 opencodex 항목만 제거됩니다. `gemini -m <provider>/<model>`로 시작하세요. 자체 `.env`가 있는 프로젝트나 Gemini CLI가 신뢰하지 않는 폴더에서는 이 연결을 쓰지 않습니다. 설정 방법과 제한은 [영문 Gemini CLI 안내](/guides/integrations/#gemini-cli)를 참고하세요.

잠겨도 해결 방법이 있습니다. 충돌한 클라이언트는 개요 카드와 클라이언트 페이지의 스위치 옆에 **Replace**를 표시합니다. opencodex 설정을 담은 부분을 새 블록으로 교체하기 전에 확인을 요청합니다. 대화 상자에 파일 이름, 잃게 될 내용, 되돌릴 수 있게 해 주는 스냅샷이 나옵니다. 스위치는 어떤 편집을 유지할지 판단할 수 없으므로 잠긴 채로 둡니다. 그 결정은 사용자가 해야 합니다. 그 밖의 거부 조건은 완화하지 않습니다. 파싱할 수 없거나 구조를 판단할 수 없는 파일은 여전히 거부합니다.

Hermes 세션 식별 설정에는 예외가 있습니다. 기존 관리 설정에 `session_affinity_header: session-id`만 추가했다면 **Apply**로 수용할 수 있습니다. 다른 관리 필드의 수정은 계속 충돌로 처리됩니다. 적용 전에는 백그라운드 모델 목록 갱신도 보류됩니다. 이 설정은 provider의 모든 모델에 적용되며 해당 기능을 지원하는 Hermes 버전이 필요합니다. 캐시 적중률은 보장하지 않습니다. [영문 업그레이드 안내](/guides/integrations/#hermes-session-affinity)를 참조하세요.

<a id="interrupted-changes"></a>

## 중단된 변경

클라이언트 설정을 바꾸는 도중에 opencodex가 강제 종료되거나 전원이 끊기면, 그 변경의 기록이 opencodex 설정 디렉터리의 `integrations` 폴더에 남습니다. 다음 `ocx start`, 같은 클라이언트의 다음 변경 또는 `ocx uninstall`이 이 기록으로 변경을 마무리하거나 되돌립니다. 그사이 파일에 직접 한 편집은 유지됩니다.

이 변경을 처리할 수 없으면 `ocx uninstall`은 opencodex 설정 디렉터리를 삭제하기 전에 멈춥니다. 클라이언트 파일의 블록이 opencodex가 쓴 것임을 보여 주는 유일한 증거가 그 기록일 수 있기 때문입니다. 이때 서비스와 프록시는 이미 중지되고 제거되었을 수 있습니다. 메시지에는 클라이언트와 이유가 나오고, 필요하면 기록 파일도 나옵니다.

| 메시지의 이유 | 해결 방법 |
| --- | --- |
| 클라이언트 디렉터리가 없음(**is missing**) | 드라이브를 다시 연결하거나 디렉터리를 되돌려 놓고 `ocx uninstall`을 다시 실행하십시오. 클라이언트를 완전히 없앤 경우에는 메시지에 나온 기록을 삭제한 뒤 다시 실행하십시오. 그 뒤에 디렉터리가 다시 생기면 opencodex 블록을 직접 지워야 합니다. |
| 더 새로운 버전이 기록함(**a newer opencodex version wrote it**) | 그 버전이나 이후 버전을 설치하고 그 버전으로 `ocx uninstall`을 실행하십시오. 이전 버전은 무엇이 바뀌었는지 알 수 없으므로 기록을 삭제하지 마십시오. |
| 현재 설정이 가리키는 파일이 아님(**is not a file this configuration names**) | 변경할 때 쓴 변수(예: `CLINE_DIR`, `OPENCODE_CONFIG`)를 다시 설정하거나 디렉터리에 쓰기 권한을 준 뒤 `ocx uninstall`을 다시 실행하십시오. |
| `integration_mutation_busy` | 다른 프로세스가 클라이언트를 바꾸는 중입니다. 끝나기를 기다린 뒤 `ocx uninstall`을 다시 실행하십시오. |

기록에는 클라이언트 설정의 사본이 들어 있고 자격 증명이 포함될 수 있으므로 공유하지 마십시오. 손상된 기록은 이름 끝에 `.corrupt`가 붙은 채 같은 폴더에 남으며 아무 작업도 막지 않습니다. Cline은 예외입니다. 변경이 두 파일에 걸쳐 있어서, 기록이 손상되었거나 중단 이후 두 파일 중 하나를 편집했다면 제거가 멈춥니다. Cline을 종료하고 메시지의 안내를 따르십시오.

## Hermes 프로필의 모델 목록 갱신

모델 목록 변경과 `ocx sync`는 실행 중인 프록시의 환경(`HERMES_HOME` 포함)에서 정한 기본 프로필만 자동 갱신합니다. 이름이 있는 프로필은 이전 목록을 유지하므로 **라우트 → Hermes**에서 **Update needed**인 프로필을 선택하고 **Apply** 미리 보기를 검토한 뒤 적용하세요. CLI에는 이름이 있는 프로필 선택자가 없습니다.

모델 목록이 바뀌지 않았다면 주석이나 `providers.opencodex` 밖 설정을 수정해도 갱신은 **Current** 상태를 유지하며 파일과 기록된 기준선을 바꾸지 않습니다. 모델 목록 변경이 대기 중이면 자동 갱신은 마지막 적용 이후 달라진 Hermes 파일을 이런 수정까지 포함해 거부합니다. 모델 목록 변경으로 **Update needed**가 표시되면 해당 변경을 **Apply**하여 자동 갱신을 다시 허용할 수 있습니다. 목록이 같은 상태의 Apply는 아무것도 바꾸지 않으며 새 파일 기준선도 저장하지 않습니다. 비활성화했거나 연결한 적 없는 설정은 자동으로 연결하지 않습니다. [영문 프로필 안내](/guides/integrations/#hermes-profiles)를 참조하세요.

## 변경 미리 보기와 확인

Apply, Replace, Disable, Restore는 미리 보기로 시작합니다. 대화 상자는 제한된 변경 경로와 각 값의 추가·갱신·삭제 여부를 포함해 어떤 관리 설정이 바뀔지 정확히 보여줍니다. 확인하기 전에 계획을 검토하세요.

계획에 변경이 없다면 관리 대상 클라이언트 문서가 이미 요청한 상태라는 뜻입니다. Aside 프로필을 선택했다면 관리 문서가 바뀌지 않아도 확인 시 그 프로필의 동기화 기본 설정을 저장할 수 있습니다.

검토 후 파일이 바뀌면 오래된 계획으로 판단해 쓰기를 거부합니다. 대화 상자가 갱신된 계획을 보여주고 다시 확인을 요청하며, 자동으로 쓰기를 재시도하지 않습니다. 미리 보기가 모델 카탈로그가 아직 로드되지 않았다고 알리면 대화 상자는 열린 채로 **카탈로그 로드 후 다시 시도**를 제공합니다. 통합 목록을 다시 읽은 뒤 계획을 다시 요청합니다.

Aside는 선택한 프로필 하나에 같은 미리 보기와 확인 흐름을 사용합니다. **Sync all profiles**는 별도 일괄 작업이며 하나의 통합 미리 보기에 묶이지 않습니다. 하나의 계획은 한 프로필의 파일만 설명하므로, 충돌 상태인 Aside 개요 카드는 **프로필 선택**을 제공하고 블록 교체는 해당 프로필 페이지에서 합니다.

## 실제로 예상해야 할 동작

**형식은 대체로 보존되지 않습니다.** 적용 과정에서 설정을 파싱하고 다시 기록하므로 JSON의 형식이 달라질 수 있습니다. OpenCode, OpenClaw, OMP, DSH, Hermes, Kimi Code, Gemini CLI는 예외입니다. OpenCode, OpenClaw, Gemini CLI에서는 opencodex가 관리하는 항목만 바뀌고 주석과 키 순서는 유지됩니다. YAML 기록기는 관리하는 부분만 수정합니다. OMP와 Hermes는 `providers.opencodex`를, DSH는 선택한 프로필 패치의 `[id=llm-pi-ai].config.providers.opencodex` 또는 기존 `settings.yaml`의 `llm-pi-ai.providers.opencodex`를 수정합니다. 다른 프로바이더의 주석과 형식은 바이트 단위로 보존합니다. 정확한 원본 범위를 안전하게 찾을 수 없으면 작업을 거부합니다. Kimi Code 기록기는 `config.toml`에서 자신의 `[providers.opencodex]`와 `[models."opencodex/…"]` 테이블만 교체해 주석과 `[[hooks]]` 테이블을 보존하며, 이 테이블이 다른 방식으로 작성되어 있으면 거부합니다. 다른 클라이언트에서 이전 파일 바이트가 필요하면 Restore를 사용하세요. 스냅샷은 원본 그대로의 사본입니다. 단, GitHub Copilot Desktop App은 예외입니다. Undo는 관리 대상 프로바이더와 모델 행만 복원하므로, 데이터베이스 전체를 복구하려면 SQLite 백업을 따로 만들어 두세요.

**값을 충실히 다시 쓸 수 없다면 스위치가 거부합니다.** 왕복 변환은 이 형식에서 실제로 쓰는 값 종류를 지원합니다. 예를 들어 사용 가능한 파서가 정확히 다시 읽을 수 없는 `inf` 또는 `nan`을 사용한 TOML 파일은 변경된 값을 성공으로 간주해 기록하지 않고 적용을 멈추며 이유를 알립니다. 파일 이름이 표시되고 디스크는 바뀌지 않습니다. 파일을 직접 편집하는 것은 계속 가능하며 자동 재작성만 거부합니다.

TOML 날짜와 시간도 관리형 재작성을 거부합니다. 병합 과정에서 유형이 있는 값이 따옴표로 묶인 문자열이 되기 때문입니다. 배열과 인라인 표 안의 값도 포함됩니다. 따옴표가 있는 날짜 문자열은 계속 지원합니다. 따옴표가 없는 날짜는 설정을 직접 편집해 보존해야 합니다.

**Pi, Kimi Code, gjc, MiniMax Code, Prime Agent, Aside, Raycast, omo와 관리형 DSH 연동은 루프백 바인딩에서만 작동합니다.** 처음 네 클라이언트에는 루프백 밖의 바인딩에 필요한 `x-opencodex-api-key` 헤더를 설정할 필드가 없습니다. DSH에는 일반 헤더 맵이 있지만 rc.6은 전용 수용 헤더를 지원하는 연동 계약으로 문서화하지 않아 관리형 기록기가 추측하지 않고 안전하게 실패합니다. Prime Agent 프로바이더 블록은 헤더를 받지만 첫 연동에서 원격 자격 증명 연결은 미뤘습니다. SSH 터널이나 헤더를 추가하는 로컬 포워더로 루프백 접근을 제공하세요.

**생성된 OMP 연동도 의도적으로 루프백 전용입니다.** OMP는 프로바이더 수준 헤더를 지원하지만 첫 연동은 원격 `x-opencodex-api-key` 자격 증명 연결을 내보내지 않습니다. 수동 원격 OMP 설정은 현재 관리형 연동 범위 밖입니다.

**Kimi Code는 환경 변수 참조를 담을 수 없어** 설정에 키 대신 `opencodex-loopback` 자리표시자를 넣습니다. 어느 클라이언트 설정에도 실제 자격 증명을 기록하지 않습니다.

**`ocx opencode`에서는 런처의 프로바이더 블록이 우선합니다.** 런처는 `OPENCODE_CONFIG_CONTENT`를 통해 `provider.opencodex`와 `providers.opencodex`를 주입합니다. 디스크의 같은 항목보다 우선하지만 opencode 설정의 나머지는 평소처럼 적용됩니다. 이 블록은 내보내기와 같은 유효 정규 모델 메타데이터로 구성되므로 런처와 관리형 연동이 같은 모델, 한도, 추론 선택지를 기술합니다. 여기의 스위치는 `opencode`를 직접 실행할 때 중요합니다.

## 터미널에서 사용하기

같은 작업을 화면 없이 실행할 수 있습니다.

```bash
ocx integration client status
ocx integration client enable --client hermes
ocx integration client disable --client hermes
ocx integration client history --client hermes
ocx integration client restore --op <opId> [--confirm-drift]
```

`ocx commandcode restore --op <opId>`는 Command Code 작업만 복원합니다.
`--preview`와 `--plan-fingerprint`에도 같은 조건이 적용되며, 클라이언트나
프로필을 바꾸는 옵션은 받지 않습니다. 실행 중인 프록시가 이 전용 복원 경로를
지원하지 않으면 일반 복원으로 재시도하지 않고 오류를 반환합니다. 일반 작업 기록은 위의
`ocx integration client restore`를, Aside 작업은 아래의 프로필 전용 명령을 사용하세요.

`--overwrite-conflict`는 **Replace**의 터미널 명령입니다.

```bash
ocx integration client enable --client zcode --overwrite-conflict
```

`--confirm-drift`와 마찬가지로 자동 적용되지 않습니다. 옵션이 없으면 충돌을 계속 거부합니다. `enable`에만 적용됩니다. 충돌한 상태에서 강제로 *disable*하면 opencodex가 기록하지 않은 블록을 지울 수 있으므로 그 조합은 거부합니다.

MiniMax Code는 프로바이더를 한 번 연결하고 검증을 거치는 래퍼로 실행하세요.

```bash
ocx integration client enable --client mcode
ocx mcode
```

연결 후 `ocx sync`와 `POST /api/sync`는 소유한 MCode, Pi, Aside, Raycast, omo, OpenCode, Kilo 카탈로그를 현재 모델 선택, 컨텍스트 창, 추론 강도 단계로 갱신합니다. 프록시 시작 시 소유한 Raycast 카탈로그도 갱신합니다. 모델 표시 여부, 프로바이더 선택, 프리셋이 바뀌어도 연결된 Pi, Aside, Raycast, omo, OpenCode, Kilo 카탈로그를 갱신합니다. 누락되거나 외부에서 수정되었거나 안전하지 않은 블록, 그리고 이전에 소유했지만 사용자가 직접 삭제한 블록은 그대로 둡니다. 활성화된 Aside 프로필은 일반적인 소유 블록만 갱신하는 규칙의 예외입니다. 계정 디렉터리가 있고 소유 블록이 생긴 적이 없다면 해당 슬롯이 비어 있을 때 동기화로 첫 블록을 만들 수 있습니다. 이전 Aside 연결이 있으면 이 동작이 기본적으로 등록된 모든 프로필에 적용됩니다. 동기화는 없는 계정 디렉터리를 만들거나 수동 블록을 교체하지 않습니다. 거부되거나 겹친 갱신은 클라이언트마다 따로 보고합니다. 갱신 파일을 읽으려면 새 Pi, OpenCode, Kilo 세션을 시작하거나 Aside를 완전히 종료하고 다시 여세요. Aside 갱신에는 [호환되는 실행 중 프록시](#aside-프로필-제어)가 필요합니다.

Models에 **“Model selection saved”**와 클라이언트 갱신 경고가 함께 표시되면 선택 자체는 저장되었지만 클라이언트 파일 하나 이상을 갱신하지 못한 상태입니다. 경고는 해당 클라이언트와, 필요하면 Aside 프로필을 알려주고 거부 이유를 설명합니다. 새 세션을 시작하기 전에 **라우트**에서 해당 클라이언트나 프로필을 확인하세요. 문제를 해결한 뒤 `ocx sync`를 다시 실행합니다. 겹친 작업은 먼저 끝나야 합니다. 경고에 백업 경로가 있거나 복구가 완료되지 않았다고 나오면 재시도 전 복구 상태를 확인하세요. 선택 저장 성공만으로 클라이언트 파일 복구까지 확인된 것은 아닙니다.

별도의 MiniMax 플랫폼 CLI(`mmx`)는 파일 스위치 연동이 아닙니다. 텍스트 명령은 MiniMax의 Anthropic 호환 엔드포인트를 사용하므로 opencodex가 자격 증명을 분리한 루프백 전용 런처를 제공합니다.

```bash
ocx mmx text chat --model anthropic/claude-opus-5 --message "Hello"
ocx mmx text repl --model openai/gpt-5.6-sol
```

`mmx text chat`과 `mmx text repl`만 프록시합니다. MiniMax 자체 이미지, 동영상, 음성, 음악, 비전, 검색, 할당량, 인증, 설정, 파일, 업데이트 명령에는 일반 `mmx`를 사용하세요. 래퍼는 비밀 정보가 아닌 루프백 자리표시자만 넣은 임시 설정을 사용합니다. 사용자의 `~/.mmx` OAuth나 API 키 자격 증명을 읽지 않고 `--api-key`, `--base-url`, `--region` 오버라이드도 거부합니다. 전체 절차와 제한은 [MiniMax 클라이언트](/ko/guides/minimax/)를 참고하세요.

`--confirm-drift`는 자동 적용되지 않습니다. 복원하려는 작업 뒤에 파일이 바뀌었다면 명령은 거부하고 이유를 알려줍니다. 최신 편집을 교체할지는 사용자가 결정해야 하기 때문입니다.

클라이언트별 세부 사항은 각 프로젝트의 설정 형식과 대조해 검증했습니다. 확인 항목과 시점은 `devlog/_fin/260802_client_toggle_api/002_client_toggle_matrix.md`의 조사 기록을 참고하세요.

## Aside 프로필 제어

Aside 프로필 제어와 `ocx sync`의 Aside 갱신에는 Aside 프로필 API를 지원하는 실행 중 ocx 프록시가 필요합니다. CLI만 업데이트해도 이미 실행 중인 프록시가 업데이트되지는 않습니다. 프록시가 없거나 너무 오래된 경우 Aside 작업을 완료할 수 없으며 CLI가 로컬 Aside 프로필 파일을 대신 기록하지 않습니다.

프록시에서 사용하는 ocx 설치를 업그레이드한 뒤 프록시를 다시 시작하거나, 멈춰 있다면 시작하세요. `ocx sync` 또는 프로필 명령을 다시 실행합니다. 프로필 파일이 성공적으로 갱신된 뒤에는 Aside를 완전히 종료하고 다시 열어 새 카탈로그를 불러오세요.

```bash
ocx integration client status --client aside --json
ocx integration client enable --client aside
ocx integration client disable --client aside --profile 1
ocx integration client history --client aside --profile 1
ocx integration client restore --client aside --profile 1 --op <opId>
```

프로필 번호는 상태 명령에 표시된 계정 ID입니다. Aside 스위치에서 `--profile`을 생략하면 원하는 상태를 등록된 모든 프로필에 적용합니다. 프로필별 변경은 다른 프로필에 영향을 주지 않습니다. 원하는 동기화 설정은 파일 변경 전에 저장되며 실제 상태와 거부 사유는 프로필마다 보고합니다. 일괄 작업이 부분 성공했다고 전체 적용 성공은 아닙니다. CLI도 0이 아닌 코드로 종료합니다. Undo는 선택한 프로필의 파일과 동기화 의도를 함께 복원하므로 나중에 동기화해도 Undo가 조용히 뒤집히지 않습니다.

[프로필 API](/reference/management-api/#aside-profile-controls)는 일괄 작업이 모두 성공하면 HTTP 200을, 프로필 하나라도 거부하면 `ok: false`와 함께 HTTP 207을 반환합니다. `results`의 각 항목을 확인하세요. 다른 프로필이 실패해도 성공한 프로필은 롤백되지 않습니다. 원하는 설정은 저장되므로 전체 변경이 실패했다고 가정하지 말고 영향을 받은 프로필 문제를 해결한 뒤 재시도하세요. 설정 저장 자체에 실패하면 프로필 파일은 변경되지 않습니다.

프로필마다 소유권과 기록은 별개입니다. 기존 사용자 편집, 안전하지 않은 경로, 링크된 카탈로그는 거부하며 명시적인 덮어쓰기와 변경 확인 옵션은 계속 사용할 수 있습니다. 변경된 모델 파일을 읽으려면 Aside를 완전히 종료하고 다시 여세요.

## ZCode 3.14 이상

위 경로는 기본값입니다. 기본 홈의 `~/.zcode/v2/setting.json`에 절대 경로 `dataBaseDir`를 지정하면 저장소는 `<dataBaseDir>/.zcode/v2/provider_config.json`으로 이동합니다. `ZCODE_DATA_DIR`는 `.zcode` 루트 자체를 지정하며 설정값보다 우선하고, `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`는 제공자 파일 경로에 우선합니다. 잘못되거나 읽을 수 없는 설정, 상대 경로는 새 적용과 갱신을 거부합니다. 기존 소유권과 복구 기록은 보존됩니다. [경로와 복구 규칙의 원문](https://opencodex.me/guides/integrations/#zcode-314-and-later)을 참고하세요.

ZCode 3.14는 사용자 정의 프로바이더를 `~/.zcode/v2/provider_config.json`으로 옮겼습니다. `~/.zcode/v2/config.json`은 새 파일이 없을 때 한 번 실행되는 가져오기 경로로만 남았습니다. ZCode를 처음 실행하면 새 파일을 만들므로 한 번이라도 실행한 설치에서는 가져오기 기회가 이미 지나갔고 `config.json`에 써도 반영되지 않습니다.

opencodex는 가능할 때 `provider_config.json`에 직접 기록합니다. 연동을 활성화하면 그 파일에 `opencodex` 프로바이더 규칙을 추가하고, 카탈로그 갱신 시 이를 갱신하며, 비활성화하면 opencodex가 넣은 내용만 제거합니다. opencodex 아래에도 있는 모델 ID를 다른 프로바이더가 규칙으로 사용하더라도 파일의 다른 모든 규칙은 유지됩니다. opencodex가 기록하지 않은 `opencodex` ID 규칙은 가져오지 않고 충돌로 처리합니다. ZCode에서 해결하거나 명시적 덮어쓰기를 사용하세요.

읽을 수 없거나 파일이 아닌 프로바이더 저장소도 쓰기를 거부합니다. 이전 형식 가져오기를 허용하는 빈 저장소로 취급하지 않습니다.

그 밖에도 두 경우에는 기록하지 않고 거부합니다. ZCode 저장소가 이동하기 전에 opencodex가 적용한 블록은 연동을 `config.json`에 유지합니다. 먼저 거기서 비활성화한 뒤 다시 활성화해 새 저장소에 기록하세요. 또 opencodex가 관측하지 못한 `schemaVersion`을 가진 `provider_config.json`은 병합하지 않고 보고합니다. 이 파일에는 ZCode의 모든 프로바이더가 들어 있으므로 알 수 없는 구조에 값을 쓰면 조용한 미반영을 조용한 손실로 바꿀 수 있습니다. 연동이 기록하지 않는 경우 상태에는 ZCode가 읽는 파일 이름이 표시됩니다.

두 번째 경우에는 ZCode 자체 설정에서 프로바이더를 추가하세요. 기본 URL은 `http://127.0.0.1:10100/v1`(바인딩 포트에 맞게 조정), 키는 비어 있지 않은 임의의 값, 모델 ID는 `ocx export --client zcode` 출력에서 가져옵니다. ZCode 가져오기를 다시 실행하려고 `provider_config.json`을 삭제하는 방법은 지원하지 않습니다. 그 파일의 모든 프로바이더를 버리기 때문입니다.

## Cline CLI

이 연동은 네이티브 스키마가 `version: 1`인 현재 Cline CLI/공유 SDK 프로바이더 저장소를 대상으로 합니다. 예전 VS Code 확장의 `globalState`/비밀 저장소는 이 연동으로 이전하거나 탐지하지 않습니다. Cline을 한 번 실행해 설정 디렉터리를 초기화하세요.

**연동을 활성화하거나 동기화하거나 비활성화하거나 복원하기 전에 Cline을 중지하세요.** opencodex는 `providers.json`과 옆의 `models.json` 둘 다에 `providers.opencodex`를 기록합니다. 첫 파일에는 비밀 정보가 아닌 루프백 자리표시자를 사용한 OpenAI Responses 연결이, 두 번째에는 사용 가능한 컨텍스트 및 이미지 메타데이터를 포함하는 필터링된 라우팅 모델 카탈로그가 들어갑니다. 기존 프로바이더 항목과 기본 프로바이더 선택은 유지됩니다.

```bash
ocx integration client list --json
ocx integration client enable --client cline
ocx integration client history --client cline
ocx integration client restore --op <operation-id>
```

활성화 후 Cline을 다시 시작하고 OpenCodex를 선택하거나 `cline --provider opencodex --model <provider/model>`로 실행하세요. 외부 카탈로그 변경은 Cline 재시작 시 읽습니다. Cline은 자동 카탈로그 갱신 대상에서 제외됩니다. 라우팅 모델 선택을 바꾼 뒤에는 Cline을 중지하고 `ocx sync`를 실행하거나 연동을 다시 활성화해 갱신하세요. 선택된 모델이 계속 라우팅되면 유지하고 내보낸 카탈로그에서 사라지면 선택을 해제합니다.

`CLINE_PROVIDER_SETTINGS_PATH`는 기본 파일 경로를 덮어씁니다. 그렇지 않으면 `CLINE_DATA_DIR`이 데이터 디렉터리를, 다음으로 `CLINE_DIR`이 루트를 선택하며, 마지막 기본값은 `~/.cline`입니다. 모델 파일은 언제나 선택된 프로바이더 파일 옆의 `models.json`입니다. 오버라이드는 절대 경로이거나 `~`로 시작해야 합니다. Cline 명령의 `--config` 경로를 사용할 때는 opencodex 시작 시 `CLINE_PROVIDER_SETTINGS_PATH`로 같은 경로를 지정하세요. 파일 두 개가 달라야 하므로 기본 파일 이름이 `models.json`이면 거부합니다.

각 파일은 원자적으로 교체하지만 두 파일을 동시에 교체하는 파일 시스템 작업은 없습니다. 저널 작업 하나가 원본 파일 둘을 스냅샷으로 남기며 쓰기나 장부 기록이 실패하면 둘 다 보정합니다. 중단된 작업은 비공개 복구 기록을 남깁니다. 상태는 완료되지 않은 복구를 '복구 중' 상태로 보고하고, **재시도** 또는 다음 명시적 변경 시 두 파일과 소유권 모두에 관련 없는 편집이 없을 때만 복구합니다. 복구가 거부되면 파일과 작업에서 알려준 복구 경로를 보존하고 충돌을 해결한 뒤 재시도하세요.

Undo는 원래 없던 파일까지 포함해 **두 원본 바이트 문자열 모두** 복원합니다. 작업 후 편집된 내용이 있으면 기존의 명시적 `--confirm-drift`가 필요하며 편집된 파일 쌍도 먼저 백업합니다. 이미 차지된 OpenCodex 항목에는 기존 `--overwrite-conflict` 동의가 필요합니다. Disable은 관리형 항목 두 개를 제거하며 이전 외부 항목을 복원하지는 않습니다. 그럴 때는 Undo를 사용하세요. 스냅샷 보관과 만료에는 다른 연동과 같은 규칙이 적용됩니다.

다운로드되는 `cline-config-bundle.json`에는 두 네이티브 문서 구성 요소가 있습니다. `providers.json`용 `settings`와 `models.json`용 `catalog`입니다. 번들 자체가 Cline 설정 파일은 아닙니다. 저널을 남기는 병합과 롤백에는 연동 명령을 권장합니다. 생성된 연동은 원격 수용 연결을 지원하지 않으며 인증이 없는 루프백 접근이 필요합니다.

## omo (Pi 기반) Responses 방언

관리되는 Pi 기반 omo 블록은 기본으로 Chat 방언(`api: "openai-completions"`)을 씁니다. Chat은 도구 호출 사이에서 이전 단계의 추론을 버리므로 긴 omo 도구 루프에서 차이가 납니다. 연결과 모든 갱신에서 Responses 방언을 쓰게 하려면 opencodex 설정 파일에만 넣을 수 있는 다음 키를 추가하세요.

```json
{ "omoClientExport": { "api": "openai-responses" } }
```

수정한 설정을 읽도록 프록시를 다시 시작한 뒤(서비스로 설치했다면 `ocx service restart`, 아니면 `ocx stop` 다음 `ocx start`), 대시보드의 **라우트 → omo**에서 omo 통합을 갱신하세요. 갱신만 하면 실행 중인 프록시의 설정을 쓰므로 설정 파일을 다시 읽지 않습니다. 이 설정은 omo에만 적용되며 Pi, Gentle Shell 등 다른 Pi 형식 클라이언트는 `openai-completions`를 유지합니다. Chat으로 되돌리려면 키를 지우고 같은 방법으로 다시 시작한 뒤 **라우트 → omo**를 갱신하세요. 알 수 없는 값은 무시됩니다. opencodex는 여전히 `~/.omo/agent/models.json`의 `providers.opencodex`만 관리하며 다른 프로바이더는 그대로 둡니다.

## omo (Codex / LazyCodex) 역할별 추론 강도

LazyCodex가 감지되면 omo 탭의 **omo (Codex / LazyCodex)** 섹션에서 `$CODEX_HOME/agents/*.toml`에 있는 역할마다 모델과 추론 강도를 고른 뒤 **저장**을 누를 수 있습니다. 모델 고정이 없는 역할의 행은 강도만 저장할 수 있고, 그 역할은 계속 모델을 상속합니다. opencodex는 그 역할 파일의 루트 `model`과 `model_reasoning_effort` 키만 고치고, 없는 고정값은 파일 위쪽에 추가합니다. 역할의 지침, 다른 주석과 다른 키는 그대로 둡니다. 모델만 바꿔 저장하면 `effort`를 보내지 않으므로 두 파일의 추론 강도가 그대로 유지됩니다. 단계를 고르면 역할 파일의 `model_reasoning_effort`를 추가하거나 바꾸고, LazyCodex가 그 단계를 지원하면 `~/.omo/omo.jsonc`의 `[codex].agents.<role>.reasoning`에도 씁니다(`ultra`는 역할 파일에만 남고, 이전 `reasoning`은 제거합니다). 명령줄에서는 `ocx agent roles set <role> <model> --effort <level>`로 같은 작업을 합니다.

이미 강도가 고정된 역할을 포함해 모든 행에 **추론 강도 상속** 항목이 있습니다. 고정된 강도를 이 항목으로 바꾸고 저장하면 `"effort": null`을 보내, 역할 파일의 루트 `model_reasoning_effort` 줄과 그 줄 끝의 주석, omo.jsonc의 `[codex].agents.<role>.reasoning`을 제거합니다. 모델 고정은 그대로 남습니다. 이후 Codex는 자체 값이 없는 다른 역할과 같은 방식으로 추론 강도를 정합니다(명시적인 spawn 값, `[agents]` 기본값 또는 상위 세션). 모델의 고정 기본값을 쓰는 것이 아닙니다. 제거할 수 있는 값은 기존의 한 줄짜리 문자열뿐이며, 여러 줄이거나 문자열이 아닌 값은 409 `unsupported_model_value`로 거부되고 두 파일 모두 바뀌지 않습니다.

`PUT /api/codex-agent-roles/{role}`에서 `model`을 생략하면 역할 파일의 `model` 고정과 omo.jsonc의 `model`을 그대로 둡니다. 따라서 고정이 없는 역할은 모델을 계속 상속하면서 강도만 바뀌거나 지워집니다. 대시보드는 이런 행에 강도만 담은 요청을 보내며, omo.jsonc에 그 역할의 항목이 없으면 LazyCodex가 지원하는 강도를 저장할 때에 한해 `reasoning`만 담은 항목을 만듭니다. 저장은 모델 고정을 지우지 않으므로 `null` 모델은 400 `invalid_model`로 거부됩니다. `model`과 `effort`가 모두 없는 요청은 역할 파일이나 omo.jsonc를 읽기 전에 400 `empty_update`로 거부됩니다. `ocx agent roles set`은 항상 모델을 받습니다.

`~/.omo/omo.jsonc`가 없으면 새로 만들지 않습니다. 저장할 때는 파일 안에서 그 값만 바꾸므로 주석, 키 순서, 서식은 그대로 남습니다. 형식이 올바르지 않거나, 바꿀 키가 두 번 있거나, 지울 키의 이름과 값 사이에 주석이 있으면 파일을 바꾸지 않고 그 사실을 알립니다. 이때는 해당 항목을 직접 고치세요. 미러를 건너뛰어도 역할 파일 저장은 취소되지 않습니다. 역할 파일은 저장됐지만 omo.jsonc 쓰기에 실패하면 그 행의 버튼이 **omo.jsonc 다시 시도**로 바뀌고, **추론 강도 상속**으로 해제한 경우(`null`)를 포함해 같은 강도 선택을 다시 보냅니다. 재시도가 성공하기 전까지는 그 역할에서 강도를 바꾸지 않는 다음 **저장**이나 **자동 배정**의 **적용**도 대기 중인 선택을 함께 보냅니다. 강도를 직접 고르면 그 값이 우선합니다.

**자동 배정**은 필요한 능력과 추론 강도를 판정한 역할 가운데 선택된 모델의 강도 단계 목록이 비어 있지 않은 모든 역할에 추론 강도를 제안하며, **적용**, **모두 적용** 또는 `ocx agent roles suggest --apply`는 그 역할의 `model_reasoning_effort` 값을 추가하거나 바꿉니다. 강도는 선택된 모델 자체의 단계에서 정하며, 가장 낮은 단계, 기본 단계, 기본보다 한 단계 높은 단계, 가장 높은 단계 중 하나입니다. 단계 목록이 비어 있으면 강도를 제안하지 않고(`proposedEffort: null`), 적용할 때 `effort`를 보내지 않아 기존 강도 고정을 그대로 둡니다. `null` 제안은 고정값을 지우지 않습니다.

CLI의 `ocx agent roles suggest --apply`는 한 이력 묶음에 **변경할 역할을 최대 50개** 적용합니다. 이미 같은 값으로 설정됐거나 평가·배정되지 않은 역할은 세지 않습니다. 50개를 넘으면 역할 업데이트를 하나도 보내지 않고 종료 코드 5로 거부합니다. `--apply` 없이 미리 확인한 뒤, 개별 변경에는 `ocx agent roles set <role> <model> [--effort <level>]`을 사용하세요. 도중에 실패했을 때 확인된 쓰기와 미확인 요청을 구분하고 재시도하는 방법은 [CLI 적용·복구 규칙](/reference/cli/agents/)을 참고하세요.

## Kilo

Kilo CLI, VS Code, JetBrains는 전역 설정을 공유합니다. 이 연동은 `~/.config/kilo` 아래의 `kilo.jsonc`, `kilo.json`, `opencode.jsonc`, `opencode.json`, `config.json` 중 먼저 존재하는 파일에 `provider.opencodex`를 씁니다. `XDG_CONFIG_HOME`로 이 디렉터리를 옮길 수 있습니다. 후보 파일이 없으면 `kilo.jsonc`를 만듭니다. 프로젝트 설정은 수정하지 않습니다.

Kilo는 이 전역 파일을 모두 병합합니다. 다른 후보 파일에도 `provider.opencodex`가 있으면 상태에 충돌 파일을 표시하고 적용과 교체를 거부합니다. 연동을 켜기 전에 해당 파일에서 `provider.opencodex`를 제거하세요. 이미 소유한 파일의 블록은 충돌 중에도 비활성화할 수 있습니다. 읽을 수 없거나 안전하지 않은 후보 파일도 쓰기를 막습니다.

OpenCodex는 이 후보 파일을 JSONC로 읽습니다. `//` 한 줄 주석은 CR, LF, CRLF 줄바꿈에서 끝나므로, 어떤 줄바꿈으로 저장한 파일이든 주석 뒤의 설정을 그대로 읽습니다.

관리하는 부분은 OpenCode V1 형식의 `provider.opencodex`(`npm`, `options`, `models`)뿐입니다. OpenCode V2의 `providers` 키는 내보내지 않습니다. 대신 모델별 추론 선택지는 프로바이더 블록 안의 변형 맵으로, OpenCode 내보내기와 같은 유효 정규 메타데이터에서 기록됩니다. `$schema`, `model`, `enabled_providers`, MCP 등의 키는 사용자가 관리합니다. 적용한 뒤 Kilo에서 `opencodex/<provider/model>`을 선택하세요.

루프백에서는 `options.apiKey`로 `{env:OPENCODEX_KILO_API_KEY}`를 사용합니다. 루프백이 아닌 바인드에서는 인증을 `options.headers["x-opencodex-api-key"]`로 옮기며 실제 키를 저장하지 않습니다. 적용 시 전역 파일 전체를 보기 좋은 JSON으로 다시 쓰므로 다른 키의 주석과 후행 쉼표는 보존되지 않습니다. Kilo는 자동 카탈로그 갱신 대상입니다. `ocx sync`, `POST /api/sync`, 표시 여부·프로바이더·프리셋 변경은 다른 클라이언트와 같은 소유 블록만 갱신하는 안전한 규칙으로 소유한 Kilo 블록을 갱신하며, 새 Kilo 세션이 갱신된 파일을 읽습니다.

후보 파일을 읽을 때 배열 요소나 객체 속성 뒤의 후행 쉼표는 허용합니다. 빈 배열과 객체는 `[]`, `{}`로 작성하세요. `[,]`, `{,}`는 잘못된 형식으로 거부합니다.

```bash
ocx integration client enable --client kilo
ocx export --client kilo --out ./kilo.jsonc
```

## GitHub Copilot 앱

대시보드 스위치 또는 `ocx integration client enable --client github-copilot-app`으로 데스크톱 앱이 OpenCodex의 로컬 Responses 엔드포인트를 사용하도록 설정합니다. 설정, 카탈로그 새로 고침, 세션 연결 보호 방식은 [GitHub Copilot Desktop App 가이드](/guides/github-copilot-app/)를 참고하세요. 이 통합은 Copilot 구독을 OpenCodex의 백엔드로 사용하는 상위 `github-copilot` 프로바이더와는 별개입니다.

## Factory Droid

**라우트 → Factory Droid** (`/#integrations/droid`)에서 연결된 모델별 추론 기본값을
설정할 수 있습니다. 모델이 지원하는 effort를 선택하고 변경 내용을 검토한 뒤
확인하세요. **기본값 없음**은 해당 모델의 편집 중인 값을 지웁니다. 실제로 적용하려면
**변경 사항 저장 / 검토**에서 확인해야 합니다. 지원 effort
목록이 없는 모델에는 사용 가능한 기본값이 없다고 표시됩니다.

이 값은 Droid 요청에 effort가 없을 때만 적용됩니다. 요청이 effort를 명시하면
그 값을 사용하며, 기존 OpenCodex pin과 cap 정책은 계속 적용됩니다. OpenCodex가
기본값을 적용하더라도 Droid에는 **Dynamic**으로 표시될 수 있습니다. Droid 기본값
헤더가 없는 요청에는 영향을 주지 않습니다. 이 헤더는 요청의 선호 값이며,
클라이언트 신원을 증명하지 않습니다.
콤보와 라우팅 정책에서는 각 실제 대상이 자체 effort 목록으로 이 선호 값을
확인하므로, 첫 대상이 지원하지 않아도 지원하는 다음 대상으로 전달됩니다.

저장된 기본값을 라우팅된 모델이 더 이상 지원하지 않으면 요청에는 적용하지
않습니다. 현재 모델의 effort 목록에서 빠진 값은 패널의 기본값에서도 제외되며,
새로고침할 때 관리 행에서 제거됩니다. 편집 없이 변경 내용을 검토하면 여전히
지원되는 기본값은 유지됩니다.

새로고침은 정확히 같은 `provider/model` 선택자가 계속 연결되고 저장된 effort를 지원하는 동안 기본값을
유지합니다. 프로바이더, 모델, 콤보 별칭의 이름을 바꾸면 관리 행이 교체되고
기본값이 지워지므로 새 행에서 다시 선택하세요. 연동을 해제하면 관리되는 모델
행과 기본값이 함께 제거되며, 되돌리기는 저장된 행과 기본값을 함께 복원합니다.

Factory Droid는 `~/.factory/settings.json`(Windows에서는 `%USERPROFILE%\.factory\settings.json`)을 사용합니다. `ocx integration client enable --client droid`로 명시적으로 활성화한 다음 `/model`에서 사용자 지정 모델을 선택하세요. 관리되는 항목에는 키가 없으며 루프백에서만 동작합니다. 비활성화하면 관리되는 항목이 제거되고, Undo는 저장된 원본 바이트를 복원합니다. 기존 `config.json`에 OpenCodex 항목이 있거나 `settings.local.json`이 `customModels`를 덮어쓰면 활성화 전에 충돌을 해결하세요. [Factory BYOK 문서](https://docs.factory.ai/model-independence/byok)를 참고하세요.

## Hermes / Command Code: model names

Hermes and Command Code support `--model-names alias|routed` (API: `modelNames`).
The default is `routed`, independent of `preferModelAliasIds`. A connection
stores its mode; later Apply without the option preserves it. Alias mode uses
only provider-qualified aliases that the router proves equivalent; missing,
unsafe or colliding aliases fall back to routed keys. Combos keep their keys.
Removed/renamed aliases migrate on the next successful managed refresh, with
foreign-edit refusal. Named Hermes profiles need explicit Apply.

`ocx export --client hermes --model-names alias --json` previews a current
already loaded catalog without writing client files or managed state; a cold or
stale catalog returns unavailable. Explicit `--out` writes an export artifact.
See the [English integration guide](/guides/integrations/#opt-in-alias-model-names)
for the canonical workflow.
