---
title: Claude Code 사용하기
description: Claude Code에서 라우팅된 모든 모델을 사용해요. opencodex는 같은 포트에서 Anthropic Messages API와 게이트웨이 모델 검색을 제공해요.
---

opencodex는 `/v1/responses`와 함께 `POST /v1/messages`(및 `count_tokens`)를 제공해요. 따라서 Claude
Code에서 OAuth 로그인, 계정 풀, 키 장애 조치, 사이드카를 포함한 모든 라우팅 제공자를 별도의
인증 작업 없이 사용할 수 있어요.

Messages API를 통해 사용하는 Devin 경로(SWE-2 포함)에서는 늦게 도착하는 추론 서명을 답변보다 먼저
보낼 수 있도록, 상위 제공자의 턴이 완료될 때까지 텍스트와 도구 호출 전송을 기다려요. 이렇게 하면 Claude Code의
최종 결과가 비어 버리는 것을 막을 수 있어요. 생성 중에도 추론과 keepalive 진행 알림은 계속 전달돼요.
버퍼에는 요청의 32 MiB 변환 한도가 함께 적용되며, 요청을 취소하면 생성 작업도 중단돼요.
이 출력 순서 수정으로 Cognition이 생성된 일부 시스템 텍스트를 거부하는 별개의 문제가 해결되지는 않아요.
시스템 지시와 안전 제약은 그대로 유지해요.

## Claude OAuth 클라이언트 버전 오류

Anthropic OAuth 요청에서 `claude_code_version_too_old`가 반환되면 사용하는 프로바이더를 확인하세요.
Codex에서 `anthropic` 어댑터로 연결할 때는 OpenCodex 자체의 Claude Code 호환 프로필을 사용합니다.
별도로 설치한 `claude` 실행 파일을 업데이트해도 이 프로필은 바뀌지 않습니다. OpenCodex를 업데이트하고
프록시를 재시작하세요. `claude-cli` 프로바이더나 Claude Code를 직접 사용한다면 해당 CLI를 업데이트하세요.
실제 Claude 클라이언트의 식별 정보를 전달받은 Anthropic 네이티브 Messages 요청은 그 클라이언트의 버전을 유지하며,
설정한 헤더가 있으면 그 값이 우선합니다.

예를 들어 `claude-fable-5-2`에서 보고된 오류는 Claude Code 2.1.290 이상을 요구했습니다.
이 버전의 OpenCodex 프로필은 2.1.321을 사용합니다. 향후 상위 버전이 필요해지면 더 최신 OpenCodex
프로필이 필요할 수 있습니다. 프로필을 갱신해도 모델 이용 권한이나 구독 한도는 바뀌지 않습니다.

## CLI와 외부 실행 앱의 티어 기본값

Claude Code 탭에서 Opus, Sonnet, Haiku, Fable 기본 모델을 선택한 뒤 **저장**하세요.
`claudeCode.tierModels` 값은 새 `ocx claude` 실행에 전달되며, 현재 주 모델이나 추론 강도,
Desktop의 모델 계열 할당은 바꾸지 않아요.

`claude`를 직접 실행하는 앱에는 `ocx`의 환경 변수가 전달되지 않아요. 저장 후
**Claude 설정 미리보기**에서 `ANTHROPIC_DEFAULT_*_MODEL` 변경을 확인하고 **Claude 설정에 적용**을
누르세요. 변경 대상은 브라우저가 있는 PC가 아니라 OpenCodex 호스트의 Claude 사용자 설정이에요.
새 값을 사용하려면 새 Claude 프로세스를 실행해야 해요. 기존 세션을 강제 재시작하지 않으며,
라우팅이나 인증 연결도 설정하지 않으므로 직접 실행하는 앱의 OpenCodex 연결은 이미 준비되어 있어야 해요.

명시적으로 선택한 티어만 적용해요. **미지정**은 기존 Claude 설정을 유지하며 네이티브 모델로
초기화하지 않아요. 파일이 없으면 생성할 수 있지만, 기존의 빈 파일이나 손상된 JSON은 거부해요.
미리보기 이후 설정이 바뀌면 다시 미리보기가 필요해요.

적용 시 실제 파일을 Claude 설정 디렉터리의 비공개 `model-default-backups/apply-*/settings.json`으로
잠시 이동해 내용을 확인하고, 대상에 다른 파일이 없을 때만 새 설정을 게시해요. 충돌이나 복원 중에도
다른 프로그램이 만든 파일을 덮어쓰지 않아요. 잠깐 파일이 없는 구간이 있으므로 적용 중에는 설정 편집이나
Claude 실행을 피하세요. 같은 볼륨의 이동과 하드 링크를 지원해야 하며, 실패 시 덮어쓰기 방식으로 우회하지 않아요.
중단이나 자동 복원 실패 후에는 이 백업과 최신 변경을 대조해서 복원하세요. Windows와 Linux 동작은
별도로 검증해야 해요. 실제 제공된 모델은 요청 로그로 확인하세요. Sonnet을 요청하는 외부 분류기에도 유용해요.

## 빠른 시작

```bash
ocx claude
```

`ocx claude`는 프록시가 실행 중인지 확인한 다음, 환경을 연결해 Claude Code를 실행해요.

| 변수 | 값 |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| `ANTHROPIC_AUTH_TOKEN` | 프록시에 API 키가 필요할 때만 설정해요. 그 외에는 설정하지 않으므로 claude.ai 로그인(구독 + 커넥터)이 유지돼요 |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | `1` (기본 `/model` 선택기의 모델 검색) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | 자동 컨텍스트 압축 임곗값(기본값 `829800`). 자동 컨텍스트가 켜져 있을 때만 주입해요 |
| `ANTHROPIC_MODEL` | `claudeCode.model` (선택 사항) |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `claudeCode.tierModels.haiku ?? claudeCode.smallFastModel` (선택 사항, 기존 `ANTHROPIC_SMALL_FAST_MODEL`도 지원) |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE}_MODEL` | `claudeCode.tierModels.*`. 로컬에서 구독으로 실행할 때 `nativePassthrough`가 켜져 있고 컨텍스트 계산 모드가 기본값인 1M이면, 자동 표기 조건을 충족하는 미설정 슬롯에 네이티브 모델이 들어갑니다. Claude Code 2.1.354 이상이면 `claude-opus-5-6[1m]` / `claude-sonnet-5-6[1m]`, 버전이 더 낮거나 확인되지 않으면 `claude-opus-5-5[1m]` / `claude-sonnet-5-5[1m]`입니다. Fable에는 Claude Code 2.1.290 이상이면 `claude-fable-5-2[1m]`, 버전이 더 낮거나 확인되지 않으면 `claude-fable-5-1[1m]`이 들어갑니다. `claudeCode.contextAccounting`을 `200k`로 설정하면 `[1m]`이 자동으로 붙지 않고 미설정 슬롯은 비어 있습니다. 대시보드의 수동 실행 명령은 Fable 슬롯을 설정한 경우에만 Fable을 내보냅니다. 슬롯이 비어 있으면 명령을 붙여넣은 셸에서 Claude Code가 Fable 모델을 선택합니다. |
| `ANTHROPIC_DEFAULT_{OPUS,SONNET,FABLE,HAIKU}_MODEL_NAME` | OpenCodex가 라우팅 별칭으로 설정한 티어 슬롯의 `/model` 라벨(예: `ocx-claude-native--gpt-6.1-sol` → `gpt-6.1-sol (native)`). launchd 시스템 환경과 셸 훅에도 같은 짝으로 기록합니다. 모델 ID는 별칭 그대로입니다. 직접 설정한 슬롯이나 라벨은 건드리지 않습니다 |
| `CLAUDE_CODE_ALWAYS_ENABLE_EFFORT` | `alwaysEnableEffort`가 켜져 있으면 `1` (조건부) |
| `ENABLE_TOOL_SEARCH` | `claudeCode.toolSearch`가 설정된 경우 (조건부, 기본으로는 주입하지 않으며 Claude Code 자체 기본값을 따름) |
| `CLAUDE_CODE_MAX_CONTEXT_TOKENS` | `maxContextTokens`가 설정된 경우 기존 컨텍스트 재정의 값 (조건부) |
직접 내보낸 변수가 항상 우선해요. 추가 인자는 그대로 전달돼요: `ocx claude -p "hello"`.

### Claude 라우팅이 꺼져 있을 때의 네이티브 폴백

예전에는 Claude 라우팅이 꺼져 있으면 `ocx claude`가 오류를 내고 종료했어요. 이제는 네이티브
`claude` 실행 파일을 대신 실행하므로, 라우팅을 꺼 둔 상태에서도 이 명령을 그대로 쓸 수 있어요.

| 라우팅이 꺼진 위치 | 동작 |
| --- | --- |
| 설정의 `claudeCode.enabled: false` | 라우팅이 비활성화되었다는 안내와 함께 네이티브 실행 |
| 실행 중인 프록시가 `GET /api/claude-code`에서 `enabled: false`를 보고 | 네이티브 실행 + 라우팅을 켠 뒤 서비스를 재시작하라는 안내 |
| `claudeCode.enabled`가 없거나 `true` | 기존과 동일하게 프록시로 라우팅 |

명시적인 `false`만 폴백을 유발하므로, 이 필드를 모르는 예전 프록시는 계속 라우팅돼요. 프록시가
없는 것도 폴백 조건이 아니에요 — 라우팅이 켜져 있으면 `ocx claude`가 프록시를 그대로 띄워요.

네이티브 세션이 프록시 상태를 물려받으면 안 되므로, 폴백은 OpenCodex 소유임을 **증명할 수 있는**
값만 제거해요. `ANTHROPIC_BASE_URL`은 이 프록시의 루프백 주소와 설정된 포트를 정확히 가리키고
짝이 되는 admission 토큰도 프록시가 발급한 것일 때만 제거하고, `CLAUDE_CODE_*` 검색·자동 컨텍스트
레버와 프록시를 거쳐야만 해석되는 모델 슬롯(라우팅 별칭과 `provider/model` 형식)도 제거해요.
그 밖의 값은 사용자 것이라 그대로 유지돼요 — 관련 없는 `http://localhost:8080` 게이트웨이와
직접 설정한 `sk-ant-` 자격 증명은 둘 다 살아남아요.

저장된 `/model` 선택기 기본값이 프록시 전용 모델이면, `claudeCode.model`이 네이티브에서 쓸 수
있을 때 그 값으로 대체하고, 그렇지 않으면 `--model <Anthropic 모델>`을 넘기라고 경고해요.
명시적인 `--model` 인자가 항상 우선해요.

## 인증 모드

Claude Code가 게이트웨이와 통신하려면 `ANTHROPIC_AUTH_TOKEN`에 토큰이 필요해요. 그런데 이 변수를
설정하면 claude.ai 로그인과 커넥터가 꺼져요. 둘 중 무엇이 필요한지는 지금 이 컴퓨터에 Claude
로그인이 있느냐에 달려 있고, 그건 opencodex가 직접 확인할 수 있어요.

**라우트 → Claude**의 **인증 모드**를 기본값인 **자동**으로 두면 실행할 때마다 이렇게 판단해요.

| 발견한 것 | 동작 |
| --- | --- |
| Claude 로그인(`~/.claude.json`의 OAuth 계정, `.credentials.json`, macOS 키체인, 내보낸 `ANTHROPIC_API_KEY`) | 토큰을 설정하지 않아요. 구독과 커넥터가 그대로 유지돼요 |
| Claude 인증이 전혀 없음 | 더미 토큰을 넣어요. Claude Code가 로그인을 요구하지 않고 프록시로 라우팅돼요 |
| 확인 실패(키체인 접근 거부, 파일 손상 등) | 구독으로 간주하고 경고를 출력해요. 읽기에 실패했다고 구독자를 프록시로 옮기지는 않아요 |

잠긴 macOS 키체인은 "확인 실패"로 처리돼요. opencodex는 키체인 응답을 최대 1.5초 기다리고 잠금 해제 창을 취소하지 않아요. 실행 중인 프록시는 조회가 시간 초과된 뒤 60초 동안 키체인을 다시 묻지 않으므로 대시보드를 새로 고쳐도 창이 쌓이지 않아요. 새 `ocx claude` 프로세스는 각자 한 번 물어봐요. `authMode`를 proxy나 subscription으로 직접 지정하면 키체인을 조회하지 않아요.

이 판단은 저장하지 않고 실행할 때마다 다시 계산해요. 그래서 로그인하거나 로그아웃하면 다음
`ocx claude`부터 알아서 반영돼요.

고정하고 싶다면 **구독** 또는 **프록시**를 직접 선택하세요. 직접 고른 값은 `claudeCode.authMode`에
저장되고, 이후에 로그인 상태가 바뀌어도 자동 감지가 이 값을 덮어쓰지 않아요. 다시 자동으로
돌리면 판단을 opencodex에 넘겨요.

macOS의 자동 연결(`claudeCode.systemEnv`)도 같은 방식으로 판단하므로, `ocx` 없이 실행한 `claude`도
동일하게 동작해요. 다만 이쪽은 프록시가 시작하거나 설정을 저장할 때 갱신되는 스냅숏이고,
`ocx claude`는 실행할 때마다 실시간으로 판단해요.

## 시스템 환경 통합(macOS)

`claudeCode.systemEnv`를 `true`로 설정하면(기본값: **꺼짐**) `ocx start`가 `launchctl setenv`를
사용해 `ANTHROPIC_BASE_URL`과 관련 Claude Code 환경 변수를 시스템 전체에 주입해요. 따라서 새
터미널 창과 탭에서는 `ocx claude` 래퍼 없이 일반 `claude` 명령도 프록시를 거쳐요. 이미 열려
있는 셸에는 적용되지 않으므로 다시 열어야 해요.

`ocx stop`과 프록시 종료는 **주입된 키를 해제해요**. 이전 값을 복원하지는 않고 opencodex가
주입한 키만 제거해요. 프록시는 `~/.opencodex/claude-env.sh`도 작성하고, `ocx start`는 이 파일을
자동으로 불러오는 `.zshrc` source hook을 실행 가능한 Claude Code CLI가 `PATH`에 있을 때만 설치해요.
Claude Code가 없거나 시스템 환경 연동이 비활성화되어 있으면 시작 과정과 `ocx ensure`가 OpenCodex가 추가한
hook을 제거해요. Claude Desktop은 별도 profile을 사용하며 shell hook 설치를 유발하지 않아요.

Opus와 Sonnet 슬롯을 설정하지 않으면 공유 값은 프록시가 찾은 Claude Code 버전을 따릅니다. 새 셸의 `claude`가 2.1.354보다 오래된 버전이면 `claude-env.sh`가 그 셸의 값을 `claude-opus-5-5[1m]`와 `claude-sonnet-5-5[1m]`로 바꿉니다. 파일을 불러오는 시점의 `PATH`를 기준으로, Claude Code를 실행하지 않고 설치된 파일에서 버전을 읽습니다. 버전을 알 수 없으면 공유 값을 그대로 둡니다. `launchctl`에서만 환경을 받는 앱은 항상 공유 값을 사용합니다. 그런 앱이 오래된 Claude Code를 실행한다면 OpenCodex에서 두 슬롯을 모두 설정하세요. 셸에서 내보낸 값이나, opencodex가 해당 키를 주입하기 전에 `launchctl`로 설정한 값은 여전히 우선하므로, 먼저 그 값을 바꾸거나 제거하세요.

각 슬롯은 따로 처리됩니다. `claude-env.sh`는 OpenCodex에서 설정하지 않았고 값이 자동 값과 정확히 같은 슬롯만 바꿉니다. 직접 내보낸 값은 자동 값과 똑같은 경우가 아니면 그대로 유지됩니다.

설정에서 `claudeCode.systemEnv: false`로 지정하거나 GUI 토글로 끌 수 있어요. 이 기능은 macOS
전용이며, 다른 플랫폼에서는 `ocx claude`를 사용하세요.

## 네이티브 Claude 패스스루(구독 직접 연결)

인증 재정의가 없으면 Claude Code는 claude.ai OAuth 로그인을 유지한 채 프록시로 보내요. 별칭이나
모델 맵이 차지하지 않은 실제 `claude*`/`anthropic*` 모델 요청은 사용자 자격 증명과 함께
`api.anthropic.com`으로 **그대로** 전달돼요. 베타, thinking 서명, 프롬프트 캐싱, 결제 ID는 모두
네이티브 상태로 유지되고, 같은 세션에서 선택기 별칭을 써서 라우팅 모델도 계속 사용할 수 있어요.

**헤더 처리:** hop-by-hop 헤더와 `host`, `content-length`, `accept-encoding`,
`x-opencodex-api-key`, `origin`은 항상 전달 전에 제거해요. 비루프백 바인드의 네이티브 패스스루는
유효한 프록시 자격 증명을 `x-opencodex-api-key`로도 요구하고, 이때 `Authorization`과
`x-api-key`는 Anthropic 전용이에요. 두 provider 헤더 중 프록시 admission secret이 있으면
제거하고, 다른 헤더의 실제 provider 자격 증명은 유지해요. 쉼표로 결합된 모호한 자격 증명
헤더는 전달하지 않아요.

다음 조건을 **모두** 충족하면 패스스루가 작동해요. `nativePassthrough`가 `false`가 아니고,
모델 이름이 `claude` 또는 `anthropic`으로 시작하며, bearer 토큰 또는 `x-api-key`가 `sk-ant-`로
시작하고, 별칭/모델 맵 해석 결과가 변경되지 않은 같은 모델이며, 비루프백 바인드에서는 전용
프록시 admission 헤더도 유효해야 해요. 그래서 `ocx claude`를
사용할 때 "claude.ai connectors are disabled" 경고도 더 이상 나타나지 않아요.

사용자 자격 증명을 전달하는 이 패스스루에서 바꾸는 것은 도구 호출 ID뿐이에요. Anthropic이 거부할 `tool_use.id`나 `tool_result.tool_use_id`(`a-zA-Z0-9_-` 밖의 문자가 있거나 64자를 넘는 ID, 예를 들어 세션 앞부분에서 라우팅 모델이 만든 ID)는 호출과 결과의 짝을 유지한 채 규칙에 맞는 ID로 바꿔요. 규칙에 맞는 ID는 그대로 보내고, 빈 ID에는 로컬에서 400을 돌려줘요.

프록시에 저장된 OAuth 자격 증명을 쓰는 관리형 네이티브 요청은 선언된 커스텀 도구 이름도 지연 참조와 인라인 추가·제거에 맞춰 바꿔요. 인수, 스키마, 캐시 표시는 유지해요. 시스템 메시지의 인라인 변경에는 `inline-tools-2026-09-15`를 지정하세요. 해당 타입의 블록이 있으면 Anthropic 원본 API로 보내는 빌더가 이 헤더를 유지해요.

`claudeCode.nativePassthrough: false`, `ocx claude config set --native-passthrough off`, 또는
대시보드 Providers → Anthropic Claude → Accounts의 Claude 계정 풀 아래에 있는
**Claude 네이티브 패스스루** 토글로 끌 수 있고,
`claudeCode.anthropicBaseUrl`로 다른 주소를 지정할 수 있어요. Claude 모델 선택기와 Claude Desktop의 요청에 들어온 별칭은 `modelMap`보다 먼저 해석해요.
별칭이 아닌 모델 ID를 키로 쓰는 `modelMap` 항목은 패스스루가 켜져 있든 꺼져 있든 요청을 지정된 다른 공급자의 모델로 보내요.
패스스루를 끄면 매핑이 없는 Claude 모델 ID는 라우터로 넘어가요. 라우터는 먼저 라우팅 정책 별칭을, 그다음 콤보 별칭을 확인해요.
둘 다 일치하지 않으면 그 ID를 `defaultModel`로 둔 활성 공급자,
활성화된 `anthropic` 또는 `anthropic-*` 공급자, 모델 목록에 해당 ID를 포함한 공급자, 공급자 쪽 모델 별칭,
마지막으로 기본 공급자 순서로 확인해요. 경로가 Anthropic OAuth 공급자이면 OpenCodex에
저장한 Anthropic 계정이 요청을 처리하고, 계정을 하나 더 저장해 두면 429 장애 조치가 더해져요. 능동적인
Claude OAuth 계정 풀은 `anthropicAccountPool.enabled`를 켜야 적용돼요. 라우팅은 다음 요청부터
바뀌어요. 이미 실행 중인 Claude Code 세션은 모델 슬롯과 컨텍스트 창이 맞도록 다시 실행하세요.

**패스스루의 레이트 리밋.** 패스스루 요청은 호출자가 보낸 자격 증명을 그대로 쓰므로 그 로그인의 한도를 따라요. 그 로그인이 429를 돌려주면 OpenCodex는 레이트 리밋 헤더와 `Retry-After`를 유지한 429를 돌려주고, 사용자 자격 증명으로 인증된 요청을 다른 프로바이더나 계정으로 다시 보내지 않아요. Claude Code는 `claude-haiku-5-5`에서 실행하는 WebSearch처럼 일부 요청을 small-fast 모델로 보내기 때문에, 라우팅된 메인 턴은 잘 되는데 이런 요청만 레이트 리밋에 걸린 로그인에서 실패할 수 있어요. 이 트래픽을 관리형 프로바이더로 옮기려면 모델 ID를 매핑하세요. 1P Desktop·CLI 트래픽은 `claudeCode.intercept.modelMap`(또는 `ocx claude desktop bind`), 모든 진입점은 `claudeCode.modelMap`을 쓰면 돼요. 매핑된 ID는 자기 자신으로 해석되지 않으므로 위 패스스루 조건을 만족하지 않고 다른 요청처럼 라우팅돼요. `ocx claude` 세션에서는 `claudeCode.tierModels.haiku`로 그 슬롯이 라우팅된 모델 ID를 요청하게 할 수도 있어요. 다만 여기에 일반 `claude-*` ID를 넣으면 여전히 패스스루되고, 직접 export한 `ANTHROPIC_DEFAULT_HAIKU_MODEL`이 우선해요([#7912](https://github.com/lidge-jun/opencodex/issues/7912)).

## Claude Desktop 모드: 게이트웨이(기본값)와 1P

대시보드의 **라우트 → Claude Desktop → 연결 모드** 또는
`ocx claude desktop apply --first-party|--gateway`로 서로 배타적인 두 모드 중 하나를 선택해요.

### 게이트웨이(기본값)

새 설치는 게이트웨이 프로필을 적용해요. 채팅 탭을 포함한 앱 전체가 OpenCodex를 사용하며,
claude.ai 전용 기능은 사용할 수 없어요. 기존 `--static`, `--hybrid`, `--discovery-only` 옵션도
게이트웨이를 선택해요.

### 1P(직접 선택)

:::caution[계정 위험]
1P 모드에서는 Claude 구독 트래픽이 로컬 인터셉트 프록시를 거쳐요.
Anthropic이 이를 약관 위반으로 판단해 계정을 정지할 수 있어요. 기본값은 게이트웨이예요.
이 위험을 받아들일 때만 1P를 선택하세요.
:::

Desktop 1P를 켜면 Code 탭과 서브에이전트의 요청을 OpenCodex가 처리해요. 독립 실행 Claude Code CLI에는 별도 1P 스위치가 있어요. 두 클라이언트는 같은 `settings.json` 프록시·CA 설정을 읽기 때문에 하나만 켜도 다른 쪽 트래픽이 로컬 프록시를 거칠 수 있어요. 그때 TLS는 로컬에서 끝나지만 Messages 요청은 바꾸지 않고 Anthropic으로 전달해요.

모드는 `claudeCode.desktopMode`에 저장돼요. 명시적으로 1P를 적용했거나 이번 업데이트 전에
적용한 설치는 1P를 유지하고, 기존 게이트웨이 설치도 그대로 유지해요. 명시 설정이 없다면
OpenCodex 소유의 선택된 게이트웨이 항목, 저장된 게이트웨이 지문, `settings.json`의 소유된
1P 설정 순으로 확인하고, 아무 증거도 없으면 게이트웨이를 선택해요. CLI 1P만을 위해 작성된 env는 Desktop이 1P 모드라는 증거가 아니에요. 카탈로그 동기화와 모델
목록 업데이트는 1P 설치 위에 게이트웨이 프로필을 쓰지 않아요.
`claudeCode.intercept.enabled: false`라면 기존 1P 설치의 apply는 `intercept_disabled`로
거절되고, 새 설치는 게이트웨이를 적용해요. 회사 프록시 같은 외부 설정은 덮어쓰지 않아요.
모드 전환 후에는 Desktop을 완전히 종료하고 다시 열어 주세요.

### Claude Code CLI 1P

라우트 → Claude에서 CLI 1P를 켜거나 `ocx claude config set --first-party on`을 실행하세요. 끌 때는 `off`를 사용해요. 프록시가 꺼져 있거나 실행 중이지 않거나, CA·설정 파일을 준비할 수 없거나, 다른 프로그램이 프록시 설정을 소유하면 켜기 요청은 거절돼요. 끄기는 프록시 상태와 관계없이 저장돼요. Desktop 1P만 켜진 상태에서 터미널을 완전히 직접 연결하려면 셸에 `NO_PROXY='*'`를 설정하세요. 위의 계정 위험은 CLI 1P에도 적용돼요. 1P가 켜져 있는 동안 OpenCodex는 `~/.claude/settings.json`의 `NO_PROXY`에 `127.0.0.1`, `localhost`, `::1`, `0.0.0.0`도 추가해서 로컬 MCP 서버(`*.localhost` 이름 포함)가 프록시를 거치지 않게 해요. 그 밖의 `127.x` 주소는 직접 추가하세요. 기존 `NO_PROXY` 값에는 빠진 항목만 덧붙이고, 끄면 OpenCodex가 원래 값을 기록할 수 있었고 그 뒤로 값을 바꾸지 않았을 때 원래 값으로 되돌려요. 그렇지 않으면 추가된 항목을 포함한 현재 값을 그대로 둬요.
Claude 라우팅을 꺼도 소유한 설정 환경 변수는 남아요. 리스너가 실행 중이면 모든 Messages 요청을 그대로 전달하지만, 프록시가 멈추면 OpenCodex를 실행하거나 Desktop/CLI 1P를 끄기 전까지 일반 `claude`는 연결할 수 없어요. `ocx claude`는 소유한 설정 환경 변수가 있고 상속된 외부 HTTPS 프록시가 없을 때만 `NO_PROXY=*`를 설정해요. 외부 프록시가 있으면 보존하고, 설정의 인터셉트가 계속 적용되므로 1P를 끄거나 설정을 해제하라는 경고를 표시해요.
화면은 설정을 읽지 못한 상태(unknown), opencodex 토큰이 있는 프록시에 관리 대상이 아닌 CA가 붙은 상태(foreign), Claude 라우팅이 꺼졌지만 리스너는 살아 있어 요청을 그대로 전달하는 상태(disabled)를 구분해요. foreign이면 HTTPS_PROXY / NODE_EXTRA_CA_CERTS를 직접 고치고, disabled이면 재시작 전에 1P를 꺼서 설정을 지우세요. 리스너가 없으면 stopped, 관리 대상 CA를 쓰지만 포트·토큰이 다르면 broken이에요. 1P가 켜진 상태에서 인터셉트를 제공할 수 없으면 stopped와 broken 모두 routingOff 경고를 보여 줘요. Claude 라우팅이나 인터셉트가 꺼졌거나 이 기기가 다른 opencodex 허브의 클라이언트일 수 있으므로, 이 기기에서 다시 켜거나 1P를 꺼서 설정을 지우라고 안내해요. 인터셉트가 가능한 설정일 때만 stopped는 opencodex 실행, broken은 `ocx ensure` 또는 재시작을 안내해요. CLI 1P만 켰는데 프록시 설정이 없으면 미적용, 한쪽만 켜고 프록시가 정상이면 공유 전달, 둘 다 껐는데 설정이 남으면 잔여 설정으로 표시해요.
unknown은 설정이 아직 opencodex 프록시를 가리키는지 판단할 수 없다는 뜻이에요. 외부 CA와 토큰 없는 127.0.0.1 프록시가 함께 있으면 local로 표시해요. opencodex 소유인지 확인할 수 없으므로 더 이상 사용하지 않는다면 ~/.claude/settings.json에서 HTTPS_PROXY를 지우세요. disabled는 현재 리스너와 설정이 정확히 맞을 때만 나타나고, 포트나 토큰이 어긋나면 라우팅이 꺼져 있어도 broken이에요.

### Picker 모드: 1P Code 탭에 opencodex 모델 표시하기

Picker 모드는 1P 모드의 일부예요. macOS, Windows, Linux에서 1P를 선택하면 기본으로 켜지지만,
`claudeCode.intercept.picker: false`를 설정하면 꺼져요. 1P Desktop의 Code 탭 모델 선택기를 바꿔서
사용 가능한 opencodex 모델을 이름으로 보여줘요. 처음 켤 때 macOS 로그인 키체인이나 Windows 현재 사용자 Root 저장소에서 로컬 인증 기관을
신뢰하라는 메시지가 표시될 수 있어요. 이 인증 기관은 `claude.ai`와 그 하위 도메인으로 제한돼요.
내보낼 수 있는 서명용 인증서와 키는 OS 자격 증명 저장소로 보호하며, 일반적인 재시작에서는 같은 것을 재사용해요.
OpenCodex 설정 디렉터리에 Picker 서명 키를 평문으로 저장하지 않아요. 제한된 CA의 전체 검증과 OS 신뢰 확인은
계속 적용돼요(Windows에서는 정확한 지문과 확인된 리프로 검증해요). 승인한 인증서와 키가 같고 자격 증명 저장소를 사용할 수 있다면 재시작 시 macOS 인증서 신뢰 설정을
추가하거나 삭제하지 않아요. 시작 시 복원이나 상태 확인은 신뢰를 설치하지 않아요. 신뢰가 없거나 철회됐거나 확인할 수 없다면
Picker는 대기 상태로 남아요. `ocx claude desktop picker on` 또는 `ocx claude desktop picker trust`를 직접 실행해
신뢰를 부여하면 돼요(Windows에서는 확인 창이 나올 수 있어요).

이전 인증서에서 한 번 마이그레이션할 때는 기존 신뢰를 제거하기 위한 동의가 필요할 수 있어요. 정리가 끝나지
않으면 Picker는 사용할 수 없고 적용된 프로필은 복호화하지 않는 중계로 동작해요. 키체인 잠금 해제나 앱의
자격 증명 접근 허용은 별도의 macOS 동작이며, 재시작이나 업데이트 때도 메시지가 나올 수 있어요. Windows에서는 `on`이나 `trust`를 직접 실행할 때 루트 추가 확인이 나올 수 있어요.
Linux에서 Picker를 직접 활성화하면 `certutil`로 사용자 NSS 데이터베이스에 제한된 Picker CA를 신뢰하도록 등록해요.

Picker 모드가 켜져 있는 동안 Claude Desktop의 네트워크는 OpenCodex를 거쳐요. OpenCodex가 중단되면
Picker 모드를 끄거나 Desktop을 완전히 다시 시작할 때까지 Desktop은 오프라인이에요.
`ocx claude desktop picker status`로 상태를 보고, `ocx claude desktop picker trust`로 신뢰 절차를
다시 실행할 수 있어요. `ocx claude desktop picker off` 또는 대시보드 **라우트 → Claude Desktop**의 토글로
끌 수 있어요. Picker 프로필을 선택한 뒤에는 Claude Desktop을 완전히 종료하고 다시 열어야 해요.

Picker 모드는 1P의 일부이므로 [1P 계정 위험](#1p직접-선택)도 그대로 적용돼요.

상위 서버의 첫 응답 전에는 60초 동안 전송이 진행되지 않는 Picker 업로드를 종료해요. 유휴 시간 만료는 성공 응답을 보내지 않고 업로드를 실패 처리하며, HTTP/2에서는 해당 스트림만 재설정해요. 상위 서버가 데이터를 받지 못해 전송을 일시 중지한 동안에는 이 타이머도 멈추고, 업로드가 끝나거나 첫 응답이 오면 해제해요. 이 유휴 타이머는 전체 업로드 시간에 추가 제한을 두지 않으며, 기존 런타임·프로토콜 제한은 그대로 적용돼요. 응답 스트림은 이 타이머의 적용 대상이 아니에요.

### Code 탭에서 opencodex 모델 쓰기 (1P 바인딩)

1P 모드에서 Code 탭의 모델 선택기는 claude.ai가 채워요. Opus 5.5, Sonnet 5, Haiku 4.5와
**More models** 아래의 이전 모델은 계정에서 오고, 로컬 설정으로 opencodex 행을 추가할 수는
없어요. 대신 요청마다 선택기의 Anthropic 모델 ID가 OpenCodex로 들어오므로, 선택기 행을
opencodex 라우트에 묶어서 씁니다.

```bash
ocx claude desktop bind claude-sonnet-4-6 xai/grok-4.7
ocx claude desktop bind claude-opus-4-6 native/gpt-6.1-sol
ocx claude desktop unbind claude-opus-4-6
```

대시보드의 **라우트 → Claude Desktop → Code 탭 모델 바인딩**에서도 같은 작업을 할 수 있어요. 이렇게 묶으면
Code 탭에서 **Sonnet 4.6**을 고를 때 `xai/grok-4.7`이 응답해요. 선택기에는 Anthropic 이름이
그대로 보이고, Claude Code 시스템 프롬프트도 모델에게 그 Claude 모델이라고 알려 주므로 평소에
쓰지 않는 행(**More models** 쪽)을 고르는 편이 좋아요. 바인딩은 다음 요청부터 적용되고 Desktop을
다시 열 필요는 없어요.

- 라우트는 Desktop 라우트 표기(`provider/model`, 네이티브 OpenAI 풀은 `native/<slug>`)를 쓰고,
  대시보드에 사용 가능으로 표시된 라우트만 지정할 수 있어요.
- 날짜가 붙은 ID(`claude-haiku-4-5-20251001`)는 날짜 없는 바인딩(`claude-haiku-4-5`)에 맞고,
  `[1m]`과 빠른 모드 선택도 같은 바인딩을 따라가요.
- 바인딩은 `claudeCode.intercept.modelMap`에 저장되고, 로컬 인터셉트 프록시를 거치는 Claude Code
  트래픽(1P 모드의 Desktop Code 탭과 터미널 `claude` CLI)에만 적용돼요. `ocx claude` 세션과 공개
  `/v1/messages` 엔드포인트는 바인딩을 무시해요. 전역 `claudeCode.modelMap`은 어디서나 그대로
  적용되고, 같은 ID라면 바인딩이 우선해요.
- 적용 중인 바인딩은 `ocx claude desktop status --json`의 `firstParty.modelBindings`에서 확인해요.

## 원격 허브에 연결된 Claude Desktop

허브에 연결된 컴퓨터에서 `ocx claude desktop apply` 또는 `ocx claude desktop`을 실행하면
허브의 Desktop 모델 스냅샷을 받아요. 로컬 별칭을 새로 만들지 않고 허브가 발급한 모델 ID와
연결된 허브 origin을 로컬 Desktop 설정에 써요. static·hybrid 모드는 모델 목록도 복사하고,
discovery-only 모드는 목록을 넣지 않고 허브 origin을 사용해요.

Desktop 프로필과 모델 계열 배치·기본값은 허브에서 관리해요. 허브에서 바꾼 뒤 연결된
클라이언트에서 다시 적용하고 Desktop에서 모델을 다시 선택하세요. 과거에 클라이언트에서만
만든 별칭은 자동 이전되지 않으므로 재적용·재선택이 필요해요. 로컬 `show`, 프로필 편집,
import/export는 로컬 설정만 다뤄요. 허브 프로필을 바꾸지 않아요. 연결 중에는
`ocx claude desktop import <path> --apply`를 지원하지 않으며 저장 전에 거절해요.
`--apply` 없는 import는 로컬 작업으로 남아요.

스냅샷은 기존 연결의 데이터 자격 증명으로 읽어요. 관리자 토큰이나 프로필 업로드는
필요하지 않아요. 구형 허브가 스냅샷을 지원하지 않거나 응답이 잘못됐거나 Desktop 모델이
없으면 적용에 실패해요. 로컬 목록이나 루프백 주소로 대신 적용하지 않아요.
허브를 업데이트하거나 설정을 확인한 뒤 다시 적용하세요.

이번 별칭 변경에는 [#3719](https://github.com/lidge-jun/opencodex/issues/3719)의 별도 `thinking` / `redacted_thinking` 재전송과 프롬프트 캐시
요청은 포함되지 않아요. 프록시 접속 자격 증명만으로 네이티브 Anthropic 패스스루가 켜지지는
않지만, 번역된 Anthropic 요청도 프롬프트 캐시를 쓸 수 있어요. 재전송 보존과 캐시 적중률
비교는 별도 작업으로 남아요.

### 키 회전·복구와 연결 해제

키 회전과 복구는 로컬 연결 자격 증명과 함께 이 연결이 관리하는 Desktop 프로필의 키도
갱신해요. 키를 바꾸려고 Desktop apply를 수동으로 다시 실행할 필요는 없어요. 기존 모델 ID,
계열·기본값과 현재 프로필 선택을 유지하며, 관리 프로필을 다시 선택하거나 꺼둔 통합을 켜지
않아요. CLI JSON의 `rotation: "committed"`는 새 키가 활성화됐다는 뜻이에요.
`rotation: "rolled_back"`는 이전 키를 유지하거나 복원했다는 뜻이며, 새 키 적용이나 이전 키
폐기를 뜻하지 않아요. 복구 결과가 불확실하거나 미완료면 성공으로 표시하지 않아요.

처음 연결된 Desktop 설정을 적용할 때 복원에 필요한 기존 관리 설정과 선택을 기록해요.
재적용과 키 회전은 이 최초 기록을 유지해요. `ocx disconnect`는 연결이 관리하던 설정을
복원하면서 사용자가 추가한 필드와 다른 프로필을 보존해요. 관리 프로필이 아직 선택돼 있을
때만 이전 선택으로 돌아가며, 이후 사용자가 다른 유효한 프로필을 선택했다면 그대로 둬요.
새로 만든 프로필에 사용자 설정이 추가됐다면 지우지 않고 읽을 수 있는 표준 모드로 남겨요.
`--keep-catalog`는 카탈로그를 남기는 옵션이지 Desktop의 연결 키를 남기는 옵션이 아니에요.

이전 설정 기록이 없는 구형 관리 프로필도 현재 허브와 확인된 연결 키에 속하면 이전할 수
있어요. apply, 키 회전·복구 또는 바로 disconnect를 실행하면 되고, 새 플래그나 사전 재적용은
필요하지 않아요. 이 경우 이전 설정이 기록되지 않아 연결 해제 시 표준 모드로 바뀐다는
경고를 표시해요. 연결이 관리하던 게이트웨이 설정만 제거하고 사용자 필드와 별도로 선택한
유효한 프로필을 보존해요. 이 결과는 원본 복원이 아닌 표준 모드 전환으로 표시해요.

관리 설정 충돌, 알 수 없는 자격 증명, 손상된 복원 기록은 덮어쓰지 않고 문제를 알려줘요.
중단된 정리는 같은 연결에 한해 이어갈 수 있으며, 새 연결을 지우거나 복원이 끝나기 전에
완료됐다고 하지 않아요. 연결 해제 전에 진행 중인 키 회전 복구를 마치고, 연결 해제를
재시도할 때는 처음 고른 카탈로그 유지 옵션을 그대로 쓰세요.

적용·키 회전·복구·설정 복원 후에는 Claude Desktop을 완전히 종료하고 다시 여세요.
파일을 바꿔도 실행 중인 앱이 가진 키는 바뀌지 않으며, 앱을 자동 종료하거나 재시작하지
않아요. 연결 해제는 로컬에서 처리하고 허브 키나 외부에 따로 복사한 키를 자동 폐기하지
않아요. 폐기가 필요하면 허브에서 별도로 처리하세요.

## /model 선택기("From gateway")
각 항목은 `gemini-3-pro (gemini)` 같은 정직한 표시 이름과 함께, 공식 ModelInfo 형태의 모델
능력 정보(추론 강도 사다리, thinking 타입)를 실어 보냅니다 — Claude Desktop의 서드파티
게이트웨이 모드가 추론 강도 선택 UI를 열 수 있게 하기 위해서입니다. 실제 Anthropic 모델은
원래 id를 그대로 유지합니다. 합성된 2026 날짜는 내부 슬롯이며 출시일이 아닙니다. 구버전의
해시 별칭과 `claude-ocx-<provider>--<model>`, `claude-ocx2-<provider>--<model>` 별칭도 계속 해석됩니다. 저장된 `claude-ocx-`는 `ocx-claude-`로, 이스케이프된 `claude-ocx2-`는 `ocx-claude2-`로 한 번 다시 고르면 카탈로그의 유효 컨텍스트 창과 compact가 함께 적용됩니다. 컨텍스트가 1M이거나 기본 압축 임곗값(829,800) 이상인 모델에는
`…[1m]` 행이 하나 더 생깁니다 — 이걸 고르면 Claude Code가 그 모델의 컨텍스트를 1M로 계산합니다
(자동 요약 유지, 프록시가 표식을 떼고 라우팅). 선택하면 Claude Code의
`settings.json` `model` 필드에 저장되고, 인바운드 요청에서
별칭이 라우팅 모델로 되돌려집니다. 구버전 Claude Code에서는 `ANTHROPIC_MODEL`로 슬롯을
지정하거나 `/model`에 라우팅 id를 직접 입력하세요 (Claude Code는 문자열을 그대로 통과시킵니다).

Claude Code 2.1.129 이상은 `GET /v1/models?limit=1000`에서 게이트웨이 모델을 찾아 기본 `/model`
선택기에 표시해요. `description`이 없는 항목은 "From gateway"로 보이는데, opencodex는 Claude Code CLI용
항목마다 `description`(`Routed by OpenCodex to <provider>/<model>`, 네이티브 항목은 `Routed by OpenCodex to native <model>`, Fast 항목은 끝에 ` · Fast`, 1M 항목은 기본 설명 그대로)을 보내고 Claude Code 2.1.257 이상은
그 내용을 대신 보여줘요. Claude Code 2.1.278 선택기는 `claude` 또는 `anthropic`을 포함한 ID를 받아요. `claude-`로 시작하는 모르는 ID는 compact를 끄지 않으면 200k로 계산되므로, 라우팅 모델은 `claude`를 포함하되 `claude-`로 시작하지 않는 안정적이고 되돌릴 수 있는 별칭으로 노출해요.

| 화면 | 형식 | 예시 |
| --- | --- | --- |
| Claude Code CLI | `ocx-claude-<provider>--<model>` (plain) 또는 `ocx-claude2-…` (escaped) | `ocx-claude-native--gpt-5.6-sol` |
| Claude Desktop 3P | `claude-fable-5-p<code>` (3자리 base36 프로필 슬롯) | `claude-fable-5-p01q` |

프록시는 요청마다 계열을 골라요. `?ids=cli` 또는 `?ids=desktop`이 우선하고, 지정하지 않으면
`claude-code/*` user-agent에는 읽기 쉬운 CLI 형식을, 다른 클라이언트에는 Desktop 코드를
제공해요. 두 계열은 계속 디코딩할 수 있으므로 어느 형식이든 `settings.json`에 저장한 모델이
계속 작동해요.

Claude Desktop의 하단 선택기로 이미 실행 중인 3P 대화의 모델이 바뀌지 않는다면,
`/model <id>`를 시도할 수 있지만, 문제가 있는 Desktop 빌드에서는 이 우회 방법도 실패할 수 있어요.
[이슈 #3782](https://github.com/lidge-jun/opencodex/issues/3782)에는 Windows의
Claude Desktop 1.46388.4에서 하단 선택기와 `/model`로 각각 변경해도 대화가 처음 모델을 계속
사용한다는 보고가 있어요. 이 보고만으로는 클라이언트나 라우팅의 어느 구성 요소가 이 동작을
일으키는지 확정할 수 없어요.

OpenCodex의 Claude Desktop 프로필에서 원하는 기본 모델을 선택하고, 프로필을 다시 적용한 뒤
새 대화를 시작하는 방법도 시도할 수 있어요. 이는 문제 해결을 위한 시도이며 해결을 보장하지는
않아요. OpenCodex는 선택기 상태를 볼 수 없고 각 요청에 실린 모델 ID를 라우팅해요.
클라이언트가 실제로 무엇을 보내는지는 **Logs → requestedModel**에서 확인하세요.

**별칭 문법 규칙:** provider에는 `/`나 `--`를 넣을 수 없고 `native`와 같아도 안 돼요. `/`와 `~`가
없는 plain model ID는 v1 접두사 `ocx-claude-…`를 유지해요. `/` 또는 `~`가 있는 model ID는 v2
접두사 `ocx-claude2-…`로 만들고 이스케이프해요(`/` → `~s`, `~` → `~t`). 예:
`openrouter/anthropic/claude-opus-4-8` → `ocx-claude2-openrouter--anthropic~sclaude-opus-4-8`.
v1 별칭은 리터럴로 디코딩해요(예전 model ID에 들어 있던 두 글자 시퀀스 `~s` / `~t`도 그대로 보존).
v2 별칭은 이스케이프를 펼쳐요. 읽기 쉬운 형식으로 표현할 수 없는 라우트는 해시 별칭으로 대체해요.
모델 ID에는 `--`를 넣을 **수 있어요**(해석할 때 첫 번째 `--`만 기준으로 나눠요). `--`가 포함된
네이티브 슬러그는 해시 형식으로 대체해요.

**모델 해석 순서:** `[1m]` 표식 제거 → 읽기 쉬운 별칭 디코딩 → Desktop 해시 별칭 디코딩 →
`modelMap` 정확히 일치 → 날짜를 제거한 값과 일치(`-20250514` 제거) → 패스스루 순서예요.

해결되지 않은 날짜형 Desktop ID는 모델 탐색에서 빠진 실제 네이티브 모델일 수도 있어요.
확인된 정보만으로 ID를 해석할 수 없으면 Messages와 count-tokens는 고정된 `desktop_model_mapping_unavailable`
오류와 HTTP 503을 반환해요. 모델이 잘못됐다고 확정한 것은 아니에요. 알 수 없는 레거시
해시 별칭은 계속 HTTP 400으로 거절해요. 두 경우 모두 날짜를 떼거나 다른 경로로 폴백하지
않아요. 알려진 ID, 등록된 매핑, 정확한 `modelMap` 일치와 인식된 실제 네이티브 ID는 기존
방식대로 처리해요. 모델 탐색을 새로 하거나 연결된 허브 프로필을 다시 적용한 뒤 시도하세요.
재시도만으로 해결된다는 보장은 없어요.

각 항목에는 `gemini-3-pro (gemini)` 같은 표시 이름과 공식 `ModelInfo` 형식의 전체 모델 기능
(reasoning-effort 단계, thinking 유형)이 들어 있어요. 실제 Anthropic 모델은 두 화면 모두에서
정식 ID를 유지해요.

### 컨텍스트 변형 `[1m]` 표식

이 판단에는 카탈로그의 유효 컨텍스트 창을 쓰며, [사용자 지정 공급자의 추정값](/ko/reference/configuration/providers/#사용자-지정-공급자의-컨텍스트)이 포함될 수 있어요. 추정값은 중계 서비스의 실제 용량을 보장하지 않아요.

카탈로그의 유효 컨텍스트 창이 1M이거나 기본 압축 임곗값(829,800) 이상인 모델에는 `…[1m]` 선택기 행이 하나 더
생겨요. 이 기준은 고정이라 압축 값을 직접 바꿔도 낮아지지 않고, Anthropic 경로의 Claude 모델은 실제 1M이어야
해요. 자동 컨텍스트를 끄면 1M 모델만 해당해요. 실제 창을 넘으면 `prompt is too long` 오류가 오고 Claude Code가 자동으로 압축해요. 이 행을 선택하면 Claude Code가
전체 1M 컨텍스트를 계산해요. 프록시는 별칭 해석과 라우팅 전에 대소문자를 구분하지 않고 `[1m]`
접미사를 제거해요.

## 자동 컨텍스트(200k 한계 없이 대형 컨텍스트 모델 사용)

Claude Code는 알 수 없는 모델의 컨텍스트를 200k 토큰으로 계산해요. 기본으로 켜져 있는 **자동
컨텍스트**는 이 문제를 해결해요.

1. 실행 환경 슬롯에는 카탈로그의 유효 컨텍스트 창이 200k보다 크고 설정한 자동 압축 임곗값 이상일 때
   `[1m]` 표식이 붙어요. 디스커버리와 Desktop 선택기 행은 그 임곗값을 따르지 않고, 고정된 829,800 토큰 하한
   (Anthropic 경로의 Claude 모델은 실제 1M)을 써요.
2. `CLAUDE_CODE_AUTO_COMPACT_WINDOW`(기본값 `829800`, 범위 `100000`–`1000000`)를 주입해 해당
   지점에서 대화를 자동으로 요약해요. 프록시를 경유하는 `ocx claude`는 카탈로그에 더 작은 컨텍스트 창이
   있으면 `--settings`로 모델별 압축 임곗값을 설정할 수 있어요. 인수가 런처의 길이 제한을 넘으면
   환경 변수를 사용해요.

생성된 JSON은 Claude Code의 명령줄 설정 범위에 적용돼요. 로컬, 프로젝트, 사용자 설정 파일보다 우선하며 관리 설정보다는 우선순위가 낮아요. `--settings <file>`이나 `--autocompact`를 지정하면 JSON 생성을 건너뛰어요. 런처는 명시한 `--settings` 인수를 그대로 전달하고, 파일 처리는 Claude Code에 맡겨요.

두 옵션 중 하나로 JSON 생성을 건너뛰면, 자동 컨텍스트가 설정한 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`는 그대로 전달돼요. 이 환경 변수를 직접 내보내도 JSON 생성이 생략되고 값은 유지돼요. Claude Code에서 이 변수의 유효한 값은 `--autocompact`와 저장된 압축 설정보다 우선해요. 파일의 압축 설정을 사용하려면 `claudeCode.autoContext`를 `false`로 설정해 자동 주입을 끄고, 내보낸 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`를 해제한 뒤 `--settings <file>`을 지정하세요. [Claude Code의 자동 압축 설정 우선순위](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window)를 참고하세요.

옵션 값과 `--` 뒤의 인수를 포함해 인수 하나라도 Remote Control 명령이나 별칭(`remote-control`, `rc`, `bridge`, `remote`, `sync`)과 정확히 일치하면 런처는 생성된 설정을 적용하지 않고 기존 인수와 실행 환경을 그대로 전달해요.

설정 상태는 세 가지예요.

- **없음 / `true`:** 사용(기본값)
- **`false`:** 사용 안 함. 표식도 붙지 않고 압축 창도 주입하지 않아요
- **기존 `maxContextTokens` 설정:** 자동 컨텍스트를 자동으로 꺼요

**라우트 → Claude**에서 압축 값을 조절할 수 있어요. **경고:** 모델의 실제 컨텍스트 창보다 크게 올리면
요약을 시작하기 전에 채팅 오류가 발생해요.

Messages 오류 응답 정규화에서는 제공자 문구나 토큰 수 대신 고정 문구를 사용해요. 인식된 컨텍스트 초과는 `prompt is too long: The request exceeds the model's context window.`로 전달해요. 스트림의 첫 필드가 오류 이벤트인 블록에는 1 MiB 한도가 적용돼요. 한도를 넘으면 압축 문구 없는 고정 오류를 보내요. 자세한 범위와 두 예외는 [영문 가이드](/guides/claude-code/#auto-context-big-context-models-without-the-200k-ceiling)를 참고하세요.

1M 미만인 네이티브 Anthropic 모델에는 자동으로 표식을 붙이지 않아요. 직접 내보낸 압축 값은 실행 슬롯 표식에서 항상
우선하며, 프록시는 **사용자가 지정한** 값을 기준으로 어떤 모델에 안전하게 표식을 붙일지 결정해요.
디스커버리 행은 그 값을 무시하고 고정 하한을 유지해요.
직접 편집한 설정값이 잘못되면 829,800로 돌아가요.

### 컨텍스트 계산 방식 (기본 1M, 200k는 옵트인)

`claudeCode.contextAccounting`은 opencodex가 기본으로 고르는 값을 정해요. 설정하지 않으면(`1m`, 기본값)
긴 컨텍스트 모델이 실행 환경 슬롯, Desktop 선택기, Desktop 3P(`prefer1m`), 생성된 서브에이전트에서 1M으로
잡혀요. `200k`로 바꾸면 자동 `[1m]` 표식을 붙이지 않고 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`도 넣지 않으며,
Desktop 3P는 `supports1m`은 남기고 `prefer1m`만 빼요. 직접 `[1m]`을 붙인 선택은 계속 쓸 수 있어요(생성된
서브에이전트와 강제 서브에이전트는 모델 창이 감당하지 못하는 표식을 여전히 떼요). 디스커버리 목록에는 카탈로그 창이 1M 이상인 모델의
`· 1M` 행이 계속 나와요. `200k`는 자동 컨텍스트보다 우선해요. 직접 export한 압축 값이 있어도 자동 표식은 다시 켜지지
않고, 그 export 값은 opencodex가 건드리지 않아요.

```bash
ocx claude config set --context-accounting 200k
```

### 실제 모델 환경

`effectiveModelEnv`는 `ocx claude` / 시스템 환경 / 셸 파일이 주입할 슬롯 여섯 개를 계산해요.
`ANTHROPIC_MODEL`, 네 개의 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL`, 기존
`ANTHROPIC_SMALL_FAST_MODEL`이에요. 실제 Haiku 값은 `tierModels.haiku ?? smallFastModel`이며,
두 Haiku 변수에 모두 들어가요.

`ocx claude`를 구독 모드로 실행하면 Claude Code 자체 로그인이 `claude-sonnet-5` 같은 맨 Claude ID를 바로 Anthropic으로 보내요. 그래서 이런 ID의 컨텍스트 창은 다른 프로바이더가 같은 ID로 무엇을 적어 두든 프로바이더 레지스트리에서 가져와요. 비어 있는 Opus, Sonnet, Fable 슬롯에는 Claude Code가 그 별칭을 풀어 쓰는 네이티브 ID가 `[1m]` 표시와 함께 들어가요. 게이트웨이 뒤의 Claude Code는 표시가 없는 ID를 200k로 계산하기 때문이에요. 1M 미만으로 제한한 `anthropic` 행이나 `claudeCode.modelMap` 항목이 있는 ID에는 표시를 붙이지 않고, Haiku는 채우지도 표시하지도 않아요. 프록시 인증으로 실행하거나 `nativePassthrough`가 꺼져 있으면 라우터가 정하고, 라우팅된 행의 창만 쓰여요. 시스템 환경과 셸 파일은 허브를 거치는 실행에도 값이 전달되므로 비어 있는 슬롯을 그대로 둬요.

`tierModels.haiku`와 `smallFastModel`이 모두 없으면 OpenCodex는 두 보조 모델 변수를 설정하지 않아요. 그러면 Claude Code가 네이티브 보조 모델(현재 Sonnet)을 선택하며, 네이티브 프로바이더 요금이 발생할 수 있어요.

## 로스터 에이전트(injectAgents)

프록시 시작/ensure, `ocx claude`, 관련 대시보드 저장은 추천 서브에이전트 로스터(Subagents 탭, 최대 5개 모델)와
`ocx-self`를 `~/.claude/agents/ocx-*.md`에 동기화해요.

- **`ocx-self`**는 `/model` 선택기의 기본값을 고정하고, 값이 없으면 `claudeCode.model`을 사용해요.
  둘 다 없으면 만들지 않아요. 모델 상속은 사용하지 않아요.
- 각 에이전트 본문에는 `<!-- ocx-route: <model> -->` 지시문이 들어 있어요. 프록시는 이 지시문으로
  실제 라우트를 고정해요. 따라서 Agent 도구의 `model` 인자는 작동하지 않으며, 자리 표시자로
  `"haiku"`를 전달하세요.
- frontmatter에는 별칭이 들어가고, 라우팅은 지시문을 따라요.
- `generated-by: opencodex`가 들어 있는 표식 검증된 `ocx-*.md` 파일만 덮어쓰거나 정리해요.
  사용자가 만든 에이전트는 건드리지 않아요.
- 파일마다 원자적으로 동기화해요(write + rename).
- `enabled: false` 또는 `injectAgents: false`를 설정하면 소유권이 확인된 정의를 모두 정리해요.
- CLI 1P 설정 저장이나 Desktop 1P 설정 저장이 성공하면 에이전트 등록도 시도해요. 같은 설정을 다시 저장하면 누락된 정의를 복구할 수 있어요. 연결이 거부되거나 롤백되면 등록하지 않아요. 1P만 끄더라도 자동 등록은 유지해요.
- GUI PUT과 로스터 변경은 즉시 다시 동기화하고, launcher/system-env는 실행할 때 동기화해요. 등록한 에이전트를 쓰려면 Claude 세션을 새로 시작하세요.

디스패치 예시: `subagent_type: "ocx-gpt-5-6-sol"`. 1M을 지원하는 대상에는 `[1m]`이 자동으로
붙어요.

## 번들 스킬 생략(blockedSkills)

Claude Code의 번들 `claude-api` 스킬은 Anthropic 문서 약 840KB(약 136k 토큰)를 주입하며,
Claude 모델을 언급하면 자동으로 실행돼요. 라우팅 모델은 이 번들로 학습되지 않았으므로,
opencodex는 기본적으로 **라우팅된** 요청에서 스킬 내용을 짧은 스텁으로 바꿔요. 네이티브
Anthropic 패스스루는 그대로 유지해요.

**두 가지 전달 형식을 처리해요.**

1. **도구 결과 전달:** assistant의 `Skill(...)` 호출에서 소문자로 바꾼 JSON 입력에 차단된 이름이
   있으면 짝을 이루는 `tool_result` 본문을 스텁으로 바꿔요.
2. **텍스트 블록 전달:** `Base directory for this skill: `로 시작하는 10,000자 이상의 사용자
   텍스트 블록에서 디렉터리 basename이 차단된 이름과 일치하는지 확인해요(대소문자 구분 없음).
   디렉터리 줄은 UTF-16 코드 단위 4,096개까지만 검사해요. 그보다 긴 줄은 끝에 줄바꿈이 없어도 그대로 보내요.

`claudeCode.blockedSkills`로 설정할 수 있어요(기본값 `["claude-api"]`, `[]`이면 생략 기능을 완전히
꺼요). 스텁은 도구 호출과 결과의 짝을 유지해요.

## 모델 맵(가로채기)

`claudeCode.modelMap`은 라우팅 전에 들어오는 Anthropic 모델 ID를 다시 써요.

```json
{
  "claudeCode": {
    "modelMap": {
      "claude-sonnet-4-5": "gemini/gemini-3-pro",
      "claude-haiku-4-5": "gemini/gemini-3-flash"
    }
  }
}
```

조회 순서: 검색 별칭 → 정확한 ID → 날짜 접미사를 제거한 ID(`-20250514`) → 패스스루 순서예요.

해결되지 않은 날짜형 Desktop ID는 모델 탐색에서 빠진 실제 네이티브 모델일 수도 있어요.
확인된 정보만으로 ID를 해석할 수 없으면 Messages와 count-tokens는 고정된 `desktop_model_mapping_unavailable`
오류와 HTTP 503을 반환해요. 모델이 잘못됐다고 확정한 것은 아니에요. 알 수 없는 레거시
해시 별칭은 계속 HTTP 400으로 거절해요. 두 경우 모두 날짜를 떼거나 다른 경로로 폴백하지
않아요. 알려진 ID, 등록된 매핑, 정확한 `modelMap` 일치와 인식된 실제 네이티브 ID는 기존
방식대로 처리해요. 모델 탐색을 새로 하거나 연결된 허브 프로필을 다시 적용한 뒤 시도하세요.
재시도만으로 해결된다는 보장은 없어요.

## 사이드카 매트릭스: 웹 검색과 이미지 이해

라우팅 모델마다 쓸 수 있는 호스팅 도구와 이미지 지원 범위가 달라요. opencodex는 메인 모델이
답하기 전에 부족한 기능을 다음 두 사이드카로 보완해요.

- **웹 검색 사이드카**는 실제 호스팅 검색을 실행한 뒤 답변과 출처를 도구 결과로 라우팅 모델에
  전달해요.
- **비전 사이드카**는 `noVisionModels`에 등록된 모델을 호출하기 전에 첨부 이미지를 설명하고,
  원본 이미지를 그 설명으로 바꿔요.

두 사이드카 모두 아래 백엔드 중 하나를 사용할 수 있어요.

| 백엔드 | 실행 방식 | 필요한 조건 |
| --- | --- | --- |
| `openai` | ChatGPT `forward` 프로바이더를 통해 작은 GPT 모델을 호출 | ChatGPT 로그인과 활성화된 `authMode: "forward"` 프로바이더 |
| `anthropic` | 저장된 Anthropic OAuth로 Claude를 호출. 웹 검색은 `web_search_20250305`를 쓰고, 비전은 Claude가 이미지를 설명 | 활성 계정이 `needsReauth` 상태가 아닌 `adapter: "anthropic"`, `authMode: "oauth"` 프로바이더 |

`backend`를 직접 지정하면 그 값이 항상 우선해요. 생략하면 쓸 수 있는 Anthropic OAuth 계정이
있을 때 `anthropic`, 없을 때 `openai`를 선택해요. 사용할 수 있는 자격 증명 없이
`anthropic`을 명시하면 **실패 후 중단(fail closed)** 해요. ChatGPT 자격 증명을 빌리거나 다른
백엔드로 몰래 바꾸지 않아요. OpenAI 백엔드도 ChatGPT 로그인과 forward 프로바이더가 둘 다
없으면 켜지지 않아요.

Claude Code에서 들어온 라우팅 요청을 내부에서 재생할 때는 메인 ChatGPT 로그인을 붙여 줘요.
그래서 Claude Code의 bearer가 프록시 인증용 값이어도 OpenAI 사이드카에 연결할 수 있어요. 이
ChatGPT bearer는 메인 라우팅 프로바이더에는 전달하지 않아요.

```json
{
  "webSearchSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxSearchesPerTurn": 3
  },
  "visionSidecar": {
    "backend": "anthropic",
    "model": "claude-sonnet-5",
    "maxDescriptionsPerTurn": 8
  }
}
```

`maxDescriptionsPerTurn`은 메인 모델의 한 턴에서 새로 만들 이미지 설명 수를 제한해요. 캐시
적중과 같은 턴에서 중복된 설명 요청은 한도를 쓰지 않아요. 성공한 `data:` 이미지 설명은 백엔드,
모델, detail, 이미지 바이트, 요청 문맥을 기준으로 캐시해 같은 이미지와 문맥을 매번 다시 설명하지
않아요. 내용이 바뀔 수 있는 원격 `https:` 이미지는 캐시하지 않아요.

전체 설정 키는 [설정 레퍼런스](/ko/reference/configuration/server/#sidecars)에서 확인할 수
있어요. Anthropic OAuth 웹 검색과 이미지 설명은 저장소에서 이미 사용 중인 Claude Code OAuth
fingerprint 방식을 그대로 따르지만, 장시간 무인 작업에 쓰기 전에는 본인 계정과 실제 작업으로
충분히 soak test하는 편이 좋아요.

<!-- TODO(WP5 GUI): GUI 컨트롤이 완성되면 사이드카 설정 화면 안내를 추가하세요. -->

## 추론 강도

Messages → Responses로 변환되는 요청에서는 Claude Code의 `/effort` 설정을 다음과 같이 매핑해요.

| 전송 형식 | 매핑 |
| --- | --- |
| `thinking.type: "adaptive"` + `output_config.effort` | Effort를 그대로 전달해요(`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`\|`ultra`) |
| `thinking.type: "enabled"` + `budget_tokens` | ≤4096→`low`, ≤16384→`medium`, 그보다 크면→`high` |
| `thinking.type: "disabled"` | `reasoning: { effort: "none" }`을 명시하고 `summary`는 생략해요 |

변환된 요청에서는 매핑된 단계가 요청 로그의 **Reasoning effort** 열에 표시돼요.
관리형 네이티브 Messages는 인식 가능한 `output_config.effort`가 없을 때 활성화된 thinking 예산을
`budget:<tokens>`로 기록하며, 이 로깅은 전송 본문을 변경하지 않아요.

### Codex Persistent

Claude Code에는 Persistent 단계가 없으므로, OpenCodex는 Persistent를 지원하는 경로에서 Codex
Persistent를 요청하는 두 가지 방법을 제공합니다. 네이티브 `gpt-6.3-astra`를 사용하거나, Codex의
Persistent effort를 받아들이고 모델의 `modelReasoningEfforts`에 `persistent`를 나열한 OpenAI 호환 Chat
또는 Responses 경로를 사용하세요. CLI 세션, ACP 에이전트 또는 Messages 경로에 이 레이블을 추가하는
것만으로는 이 모드가 켜지지 않습니다.

- **메인 세션:** `/model`에서 `· Persistent` 행을 고르거나, 기본 id에 `--persistent` 접미사를 붙여
  입력합니다(예: `ocx-claude-native--gpt-6.3-astra--persistent`). 이 행은 네이티브 모델에만 표시되며,
  라우팅 모델은 접미사가 붙은 id를 직접 입력해 선택합니다. 프록시는 접미사를 떼고 기본 모델로
  라우팅합니다. 전체 id가 실제 모델(`claudeCode.modelMap` 항목, 또는 카탈로그나 공급자가 나열한
  모델)을 가리키거나 기본 경로가 Persistent를 지원하지 않으면 접미사를 해석하지 않고 그대로 라우팅합니다.
- **Fast 등급의 Persistent:** `· Fast · Persistent` 행을 고르거나 두 접미사를 이 순서로 붙입니다:
  `ocx-claude-native--gpt-6.3-astra--fast--persistent`. 이 행은 `· Fast` 행도 있는 네이티브
  모델에만 표시되며, 라우팅 모델은 두 접미사를 직접 입력합니다. `--fast`만 쓸 때와 같이, Fast 등급이 없는
  경로는 그 부분을 무시하고 Persistent로만 실행합니다. `fastRows: false`이면 결합된 접미사를 해석하지 않습니다.
- **생성된 서브에이전트:** `claudeCode.subagentEffort`를 `persistent`로 설정합니다.

어느 방법이든 요청은 Codex Persistent effort로 전송되며 `/effort` 설정을 대신합니다. 확정된 경로가
네이티브 모델이면 Codex CLI와 같이 카탈로그의 persistent-mode 지침과 작업 예산 지침도 시스템 프롬프트
뒤에 추가하고, `count_tokens`도 이를 포함해 셉니다. 24시간 기한은 12시간마다 갱신됩니다. Persistent를
지원하지 않는 경로에는 둘 다 추가하지 않습니다.

## 입력 변환(Messages → Responses)

프록시는 모든 Anthropic Messages API 요청을 Codex Responses API 형식으로 변환해요.

| Messages 입력 | Responses 출력 |
| --- | --- |
| 최상위 `system` | `instructions`(텍스트 블록을 `\n\n`으로 연결). Codex 로그인으로 GPT-6.2 Sol·Astra 및 GPT-6.3 Astra를 쓰면 캐시되도록 첫 `developer` 메시지로 보내요 |
| `messages[].role: "system"` | 원래 위치의 `developer` 메시지로 바꿔요 |
| 사용자 텍스트 / 이미지 | `input_text` / `input_image`(base64 → data URL) |
| Assistant 텍스트 | `output_text` |
| Assistant `tool_use` | `function_call`(`input` → JSON 문자열로 변환한 `arguments`) |
| 사용자 `tool_result` | `function_call_output`(`is_error` → `[tool error]` 접두사) |
| 도구 결과의 `tool_reference` | 기본적으로 짝지어진 결과에 `Tool loaded: <tool_name>` 텍스트를 보존합니다. [append-only 옵션](/guides/claude-code/#preserve-cache-prefixes-when-client-tools-load)을 켠 적격 최종 Responses 경로에서는 성공한 클라이언트 검색 결과 위치에 현재 선언된 지연 함수의 정의를 배치할 수 있습니다. 참조만으로 도구 권한이나 서버 측 검색 기능을 추가하지는 않습니다. |
| `thinking` / `redacted_thinking` 재생 | 서명과 비공개 페이로드를 제한된 `ocxr1` 봉투에 담은 `reasoning` 항목 |
| Function 도구 | `{type: "function"}`(`web_search*` → `{type: "web_search"}`). `api.anthropic.com`으로 번역하여 보내는 경로에서는 타입이 지정된 `web_search_*`와 `web_fetch_*` 선언도 Anthropic에 전달되어 서버에서 실행됩니다. 웹 검색 사이드카가 `web_search`를 제공하면 사이드카가 우선합니다. 검색과 가져오기 결과는 `server_tool_use` 및 대응하는 `web_search_tool_result` / `web_fetch_tool_result` 블록으로 클라이언트에 반환됩니다 `allowed_domains`, `blocked_domains`, `user_location`이 있으면 번역된 Responses/Chat 경로에서 호스팅 검색을 제외하며, 제외된 검색을 강제하면 400을 반환합니다. 유효한 `defer_loading` 함수 정의는 일반 함수로 호출할 수 있습니다. [번역 제한](/guides/claude-code/#search-restrictions-and-deferred-tools-on-translated-routes)을 참고하세요. |
| `tool_choice` | `auto`→`auto`, `none`→`none`, `any`→`required`, 이름 지정 함수→`{type:"function",name}`, 호스팅 WebSearch/web_search→`{type:"web_search"}` |
| `max_tokens` | `max_output_tokens` |
| `stop_sequences` | `stop` |

Claude Code 자동 모드는 항상 `stop_sequences`를 보냅니다. 라우팅된 제공자의 `noStopModels` 목록에 있는 모델이면 OpenCodex는 Chat Completions와 Responses 양쪽 와이어에서 `stop`을 빼고 보냅니다. 그래서 grok-4.7, grok-4.6 같은 xAI 추론 모델이 `400 invalid-argument`를 돌려주거나 일시적으로 쓸 수 없는 모델로 표시되지 않습니다. [`noStopModels`](/ko/reference/configuration/providers/)를 참고하세요.

의도한 Anthropic 어댑터에서는 숨기지 않은 서명 블록(빈 thinking 포함)과 불투명 redacted 블록을 보존해요. `hideThinkingSummary` 정책은 유지돼요. 로컬에서 숨긴 서명 텍스트를 Claude 클라이언트에 노출하지 않으며, 이 숨김 경계를 통한 무손실 재생은 아직 보장하지 않아요. 이전 결합 봉투는 스트리밍 텍스트가 이미 전송됐다면 원래 블록 순서를 복원할 수 없어요. `claudeCode.compatibility: "enforce"`는 여전히 thinking 재생을 거절해요. 실제 Anthropic 수락이나 캐시 적중 개선을 증명한 것은 아니며 [#3719](https://github.com/lidge-jun/opencodex/issues/3719)는 열어 둬요.

**오류 조건(400):** 잘못된 JSON, 누락되거나 빈 `model`, 누락되거나 빈 `messages`, 지원하지 않는
role, `tool_use_id` 없는 `tool_result`, id/name 없는 `tool_use`, name 없는 이름 지정 `tool_choice`예요.

### 도구 스키마의 유니코드 속성 패턴

자바스크립트 기준으로 작성한 JSON Schema `pattern`에는 `\p{Cc}`나 `\P{L}` 같은 유니코드 속성
이스케이프가 들어갈 수 있어요. OpenAI 계열 백엔드는 `pattern`을 파이썬 `re`로 컴파일해 검사하는데
`re`는 이 이스케이프를 지원하지 않고, 컴파일하지 못한 스키마는 통째로 거절해요. 그래서 내장 도구
하나에 그런 패턴이 하나만 있어도 그 도구 호출뿐 아니라 세션의 모든 요청이 실패해요.

일반적인 Artifact 매개변수가 동작하도록 `openai-chat`·`openai-responses` 어댑터는 일반적인 양의 조건
위치에 있는 문자열 `pattern` 중 유니코드 속성 이스케이프를 쓰는 제약을 빼요. 형제 제약, `required`,
리터럴 데이터와 지원되는 정규식은 그대로 둬요. 빠진 제약을 프록시가 대신 검사하지 않으므로 도구 구현이
입력을 직접 검증해야 해요.

`patternProperties`의 매처와 값 스키마는 그대로 전달해요. 매처를 빼면 상위 `unevaluatedProperties`가
검사하는 키가 달라질 수 있어, 해당 객체가 열려 있다는 사실만으로 안전성을 판단할 수 없어요.
`not`, `oneOf`, `if`, `contains`, `$defs`, `definitions` 아래의 패턴도 그대로 둬요. 이 하위 조건을
느슨하게 바꾸면 부정 조건, 분기 선택, 일치 개수나 참조의 의미가 달라질 수 있기 때문이에요.

보존된 스키마는 목적지 백엔드가 검사해요. ECMA 정규식을 지원하는 백엔드는 원래 패턴을 쓸 수 있고,
컴파일하지 못하는 백엔드는 스키마를 거절할 수 있어요. OpenCodex가 이를 원래 허용되던 입력까지 막는
스키마로 조용히 바꾸지는 않아요.

이건 선택된 어댑터 경로에서 일어나는 정규화이지 프로바이더 전체에 대한 보장이 아니에요. 프로바이더 설정과
인증은 건드리지 않고, 다른 어댑터를 쓰는 프로바이더는 영향을 받지 않아요.

호환성을 위한 조치일 뿐, 모든 OpenAI 호환 백엔드가 이런 패턴을 거절한다고 확인한 건 아니에요. 대가는
알아 두는 게 좋아요. 빠진 정규식은 어디에도 보존되지 않고 상위에서 강제되지도 않으니, 도구 구현이
스키마의 거절에 기대지 말고 입력을 직접 검증해야 해요.

## 출력 변환(Responses → Messages SSE)

| Responses 이벤트 | Messages SSE |
| --- | --- |
| `response.created` | `message_start` + `ping` |
| Heartbeat | `ping` |
| 텍스트 delta | `content_block_start` → `content_block_delta`(text) → `content_block_stop` |
| 추론 요약/텍스트 | 재생된 서명 또는 제한된 `ocxr1` 폴백이 있는 `thinking` 블록 |
| 비공개 추론 | 추론 봉투에서 재생되는 `redacted_thinking` 블록 |
| Function-call 프레임 | `input_json_delta`가 있는 `tool_use` 블록 |
| 종료 이벤트 | `message_delta` → `message_stop` |
| 종료 전에 EOF | 502 형식 `api_error` |

**중단 이유 매핑:** `completed` → `tool_use`(클라이언트 `tool_use` 블록이 있을 때), `refusal`(업스트림이 거부 문구를 보냈을 때, [자세히](/reference/proxy-formats/#post-v1messages-and-count_tokens)) 또는 `end_turn`,
`incomplete/max_output_tokens` → `max_tokens`, `incomplete/content_filter` → `refusal`이에요.

**오류 분류:** 400 `invalid_request_error`, 401 `authentication_error`,
402 `billing_error`, 403 `permission_error`, 404 `not_found_error`, 409 `conflict_error`,
413 `request_too_large`, 429 `rate_limit_error`, 504 `timeout_error`, 529 `overloaded_error`,
그 밖의 5xx는 `api_error`예요. `Retry-After`는 정수 초로 보내며(HTTP 날짜는 남은 초로 바꿔요) 최대 8일로 제한해요.

## 프롬프트 캐싱과 토큰 사용량

**Anthropic 라우팅 요청:** 어댑터가 도구, 시스템 내용, 끝에서 두 번째 사용자 메시지의 캐시
분기점과 최상위 자동 `cache_control`을 관리해요. 안정적인 대화에서는 보통 캐시 적중률이 약
99.9%예요.

**네이티브 OpenAI/ChatGPT 라우팅:** `prompt_cache_key`(`metadata.user_id`가 문자열이면
사용하고, 없으면 시스템 내용 해시 사용)와, 세션 식별자가 있을 때만 캐시 선호도를 위한 `session_id` 헤더를 만들어요(공유 대체 키로는 만들지 않아요).
시스템 내용 해시로 만드는 대체 키(시스템 내용이 있을 때만 사용)에는 모델과 전체 도구 스키마도 들어가요.

**토큰 계산:** Anthropic 출력은 `input_tokens`에서 `cached_tokens`와 `cache_write_tokens`를 빼고,
각각 `cache_read_input_tokens`와 `cache_creation_input_tokens`로 노출해요. 요청 로그는 이를 다시
포괄적인 `inputTokens`로 매핑하며, 읽기는 `cachedInputTokens`와 `cacheReadInputTokens`에 모두,
쓰기는 `cacheCreationInputTokens`에 기록해요. Usage 페이지는 캐시 적중과 캐시 생성을 따로 보여줘요.

**count_tokens:** 라우팅 모델은 직렬화한 system + messages + tools를 바탕으로 근삿값을 사용해요.
`sk-ant-` 자격 증명이 있는 네이티브 Anthropic 모델은 요청을 실제 Anthropic
`/v1/messages/count_tokens` 엔드포인트로 전달해요.

## 디버그 캡처

`ocx debug claude on|off|status|reset`, `OCX_CLAUDE_DEBUG=1` 또는
`PUT /api/debug {"claude": true}`로 입력 캡처를 제어해요. `GET /api/claude/inbound-debug`는
`{enabled, entries}`를 반환해요(최신 항목부터, 20개 순환 버퍼).

각 항목에는 `at`, `endpoint`, `model`, `resolvedModel`, `stream`, `maxTokens`,
`thinkingType`, `thinkingBudgetTokens`, `outputConfigEffort`, `metadataKeys`,
`hasMetadataUserId`, `hasSystem`, 원본 `anthropicBeta`, 사용자 ID / system의 8자리 HMAC 동등성
태그가 기록돼요. **프롬프트 텍스트, 원본 객체, 실행 간에 유지되는 해시는 저장하지 않아요.** Claude
디버그를 끄면 순환 버퍼가 즉시 비워져요.

## GUI(Claude 페이지)

대시보드의 **라우트 → Claude**에서 Claude Code를 설정할 수 있어요. 설정은 한 페이지에 모여 있고, **Claude Desktop**은 **라우트**의 별도 탭에서 설정해요. 페이지에는 다음 순서로 항목이 표시돼요.

1. **Claude Code CLI 1P**: CLI의 first-party 모드를 켜고 끄는 스위치예요.
2. **시작하기**: `ocx claude` 명령과 수동 설정용 환경 변수 블록이 있어요.
3. **일반**: Fast Mode, 자동 컨텍스트, 압축 임곗값, 서브에이전트 자동 등록을 설정해요.
4. **백그라운드 보조 모델**: 백그라운드 작업에 쓸 모델을 선택해요.
5. **모델 가로채기**: `modelMap` 규칙을 편집해요.
6. **사용 가능한 모델**: `/model` 선택기에 표시될 별칭을 미리 볼 수 있어요.
7. **Claude 연결**: 전체 라우팅을 켜고 끄는 스위치예요. **라우트** 개요의 Claude 카드에 있는 스위치와 같은 설정이에요.

화면 아래의 저장 막대는 스크롤해도 계속 보여요. 변경 여부에 따라 **바뀐 설정 없음** 또는 **저장하지 않은 변경 사항**이 표시돼요. **되돌리기**를 누르면 저장하지 않은 설정 변경을 취소하고, **저장**을 누르면 적용해요. **Claude 연결**과 **Claude Code CLI 1P** 스위치는 즉시 적용되며 **저장**을 눌러도 바뀌지 않아요.

`GET /api/claude-code`는 실제 기본값, 설정, 컨텍스트 창 레지스트리, 실제 환경, 사용 가능한 라우트
ID, 별칭, 포트를 반환해요. `PUT /api/claude-code`는 부분 업데이트이며 생략한 필드를 유지해요.
`null`은 context/blocklist/compact-window 값을 초기화해요.

## 문제 해결

**Claude Code에 "Did 0 searches"가 표시됨** — 현재 버전은 완료된 Responses
`web_search_call`을 Anthropic의 `server_tool_use`와 `web_search_tool_result` 블록 쌍으로 바꾸고,
`usage.server_tool_use.web_search_requests`도 함께 기록해요. 검색은 됐는데 0회로 표시되는 예전
버전을 쓰고 있다면 opencodex를 업데이트하세요.

**사이드카가 켜지지 않음** — `backend: "openai"`라면 ChatGPT 로그인과 활성화된
`authMode: "forward"` 프로바이더가 모두 있는지 확인하세요. `backend: "anthropic"`이라면 저장된
Anthropic OAuth 활성 계정이 `needsReauth` 상태가 아닌지 확인하세요. 사용할 수 있는 자격 증명 없이
Anthropic 백엔드를 명시하면 의도적으로 실패 후 중단해요.

**"claude.ai connectors are disabled"** — 셸에 `ANTHROPIC_API_KEY` 또는
`ANTHROPIC_AUTH_TOKEN`이 설정되어 있어요. `ocx claude`는 의도적으로 `ANTHROPIC_API_KEY`를
설정하지 않으므로, 직접 내보냈다면 해제하세요. `ocx claude`를 사용할 때는
`ANTHROPIC_BASE_URL`, 검색, 자동 컨텍스트, 설정된 모델 슬롯을 주입하지만
`ANTHROPIC_API_KEY`는 절대 주입하지 않아요.

**/model 선택기에 모델이 표시되지 않음** — `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`이
설정되어 있는지 확인하세요(`ocx claude`에서는 자동). 게이트웨이를 사용하려면 먼저 API 페이지에서 Messages를 켜고(`apiSurfaces.messages.enabled`), Claude 라우팅이 활성화되어 있는지 확인하세요(`claudeCode.enabled`가 `false`가 아님). 모델 목록 제공에서는 Messages의 명시적 설정이 우선합니다. 설정이 없으면 기존 동작에 따라 `claudeCode.enabled`가 `false`가 아닌 경우 목록이 활성화됩니다. `claudeCode.enabled`는 라우팅을 독립적으로 제어합니다. 그다음 `ocx claude`를 실행해 `~/.claude/cache/gateway-models.json`의 캐시를 갱신하세요.

**포트 변경 뒤 오래된 환경이 남음** — 프록시 포트가 바뀌었다면 기존 셸의
`ANTHROPIC_BASE_URL`이 오래된 값일 수 있어요. 새 터미널을 열거나 `ocx claude`를 다시 실행하세요.

**대형 모델인데도 컨텍스트가 200k로 제한됨** — 선택기에서 `[1m]` 변형을 고르거나 기본으로
켜져 있는 자동 컨텍스트를 사용하세요. 선택기에 `[1m]` 행이 없다면 카탈로그에 표시된 모델의 유효 컨텍스트 창이
고정된 829,800 토큰 하한보다 작을 수 있어요.

**스킬을 불러올 때 토큰 수가 많음** — 번들 `claude-api` 스킬(약 136k 토큰)은 Claude 모델을
언급하면 자동으로 불러와요. 네이티브 패스스루에서는 정상이며, 라우팅 모델에서는 opencodex가
기본적으로 스텁으로 바꿔요(`blockedSkills: ["claude-api"]`).

**첫 턴부터 MCP 도구 스키마가 컨텍스트를 채움** — 게이트웨이 뒤에서 Claude Code가 MCP 도구를 지연 로드하는지는 버전에 따라 다릅니다. v2.1.304부터는 `ANTHROPIC_BASE_URL`이 게이트웨이를 가리켜도(모든 `ocx claude` 세션 포함) 도구 검색이 기본으로 켜집니다. 그 이전 버전은 게이트웨이 뒤에서 지연 로드를 끄고 첫 턴에 모든 도구 스키마를 넣으므로 `claudeCode.toolSearch: true`로 다시 켤 수 있습니다. `ocx claude`는 이 설정이 켜는 값일 때만 `ENABLE_TOOL_SEARCH`를 주입하고, 설정이 없으면 클라이언트 자체 기본값을 따릅니다. `toolSearch: false`는 아무것도 주입하지 않으므로 도구 검색을 끄지 않습니다. 번역 Chat 경로(DeepSeek, GLM 등)에서는 `ToolSearch`로 도구를 불러올 때마다 도구 목록과 시스템 메시지가 바뀌어 다음 요청이 프롬프트 캐시를 대부분 놓칩니다([#7963](https://github.com/lidge-jun/opencodex/issues/7963)). 캐시를 우선하려면 `ocx claude` 실행 전에 `ENABLE_TOOL_SEARCH=false`를 export하세요. 직접 export한 값이 항상 우선합니다. 도구 검색을 켠 채로 prefix를 유지하려면 검증한 직접 Chat 경로를 `claudeCode.chatToolDispatchModels`로 선택하세요(아래 Chat 경로 설명 참고). 네이티브 Anthropic 경로는 서버 측 검색과 지연 도구 참조를 그대로 전달합니다. 기본 번역 경로는 같은 서버 기능을 제공하지 않으므로 모든 타사 경로에서 켜도 된다는 뜻은 아닙니다.

예외적으로, 클라이언트가 직접 실행하는 eager `ToolSearch` 함수와 구조화된 검색 결과를 제공하고 최종 Responses 목적지가 `additional_tools`를 지원한다면 `claudeCode.appendOnlyToolLoadingModels`로 그 목적지를 명시하여 사용할 수 있습니다. 이 옵션은 사용하지 않은 지연 정의를 초기 카탈로그에서 제외하고 성공한 검색 위치에 현재 정의를 배치합니다. 런처의 `toolSearch` 설정만으로 이 동작이나 서버 측 검색이 활성화되지는 않습니다. 지원되는 클라이언트와 게이트웨이 조합에서만 켜고, 그 밖의 타사 경로에서는 꺼 두세요. 기존 compatibility-enforcement 검사는 그대로 적용되므로 지원하지 않는 요청을 거절할 수 있습니다. 캐시 적중이나 네이티브 검색과의 완전한 동등성은 보장하지 않습니다. [영문 설정 안내](/guides/claude-code/#preserve-cache-prefixes-when-client-tools-load)를 참고하세요.

OpenCode Go의 Responses 엔드포인트와 공식 xAI Responses 호스트는 선택 목록에 있어도 원래 전체 도구 카탈로그를 유지합니다. 이 목적지들은 `additional_tools`를 초기 `tools`로 승격하거나 거절하므로 시간순 로딩 prefix를 보존할 수 없습니다. 검색 결과의 정의를 초기 `tools`로 승격하는 다른 게이트웨이에서도 이 옵션을 꺼 두세요.

`additional_tools`를 받아들이지만 오류 없이 버리는 Responses 공급자도 이 옵션의 대상이 아닙니다. 불러온 정의가 모델에게 전달되지 않기 때문입니다. 2026-10-31 측정에서 DeepSeek 공식 Responses API가 이렇게 동작했습니다. DeepSeek에는 아래 Chat 경로 옵션을 사용하세요.

Chat Completions 경로에는 `additional_tools`에 해당하는 수단이 없습니다. 변환된 Chat 경로에서는 ToolSearch로 도구를 불러올 때마다 도구 카탈로그와 시스템 메시지의 도구 이름 목록이 바뀌어, 다음 요청이 대화 전체에서 공급자 프롬프트 캐시를 놓칩니다. `ENABLE_TOOL_SEARCH=false`로 도구 검색을 끌 수도 있고, 도구 검색을 켠 채로 사용하는 모델로 검증한 직접 Chat 경로라면 `claudeCode.chatToolDispatchModels`(예: `["deepseek/deepseek-flash"]`)로 둘을 고정할 수 있습니다. 선택자 문법, 제한, 메타데이터와 eager `ToolSearch` 전제, combo·policy·늦은 대체 경로 규칙은 `appendOnlyToolLoadingModels`와 같고, 최종 물리 경로가 직접 `openai-chat` 공급자일 때만 적용됩니다. 선택된 경로에서는 첫 요청부터 카탈로그에 `use_loaded_tool` 함수 하나를 더하고 사용하지 않은 지연 도구는 뺍니다. 검색으로 찾은 도구의 이름, 설명, 매개변수 스키마는 그 도구를 불러온 ToolSearch 결과 뒤에 텍스트로 붙습니다. 모델은 `use_loaded_tool`로 그 도구를 호출하고, opencodex는 형식이 올바른 `use_loaded_tool` 호출을 모두 이름이 가리키는 도구 호출로 바꿔 Claude Code에 전달하므로 Claude Code는 항상 실제 도구 이름을 받습니다. 선언된 도구는 직접 호출한 것과 똑같이 실행되고, Claude Code가 모르는 이름은 그 이름 그대로 알 수 없는 도구로 보고됩니다. 형식이 맞지 않거나 다른 키가 섞인 호출은 그대로 전달되어 알 수 없는 도구로 실패합니다. 모델이 ToolSearch로 불러오지 않은 지연 도구를 직접 또는 `use_loaded_tool`로 호출하면 그 도구가 카탈로그로 돌아와 캐시 prefix를 한 번 잃습니다. 정의가 텍스트로 전달되므로 공급자 측 strict 스키마 검사는 적용되지 않습니다. 안내가 도구 결과 안에 있어 따르지 않는 모델이 있을 수 있으니 모델마다 검증한 뒤 켜세요. 옵션이 없거나 비어 있거나 목록에 없는 경로는 이전과 같은 요청 바이트를 보냅니다. 캐시 적중을 보장하지는 않습니다. Claude Code는 래퍼 호출의 인자를 호출이 끝난 뒤에 받는데, 변환된 Chat 경로의 모든 도구 호출이 이렇게 전달되므로 이 옵션으로 달라지는 점은 아닙니다. [영문 설정 안내](/guides/claude-code/#chat-routes)를 참고하세요.

어떤 도구든 `allowed_callers` 목록을 지정했는데 그 값이 정확히 `["direct"]`가 아니라면 원래 카탈로그를 유지합니다.
Chat 경로는 이 제한을 표현할 수 없어 공급자에게 보내기 전에 요청을 거절합니다.
호출자 목록이 없거나 `["direct"]`만 있는 도구는 계속 이 옵션을 사용할 수 있습니다.

**서브에이전트가 잘못된 모델로 디스패치됨** — 로스터 에이전트(`ocx-*`)는 Agent 도구의 `model`
인자가 아니라 `<!-- ocx-route: ... -->` 지시문을 사용해요. 지시문이 원하는 라우트와 일치하는지
확인하고, 모델 자리 표시자로 `"haiku"`를 전달하세요.

`config.json`에서 `claudeCode.stabilizePromptCache`를 `true`로 설정하면 변환 경로의 시스템 지시 끝에 붙은 지원 대상 Claude 알림을 떼어냅니다. 인식된 `<total_tokens>N tokens left</total_tokens>` 토큰 푸터는 반복된 경우에도 모두 제거합니다. TaskCreate 알림은 기존처럼 마지막 사용자 메시지로 옮기며, 토큰 푸터만 떼어낸 경우에는 입력 메시지를 추가하지 않습니다. 기본값은 `false`입니다. 사용하는 클라이언트에서 이 역할 변경을 허용할 때만 켜세요. 코드 펜스 안의 예제와 일치하지 않는 원문은 보존하며, Anthropic 원본 전달 경로는 바꾸지 않습니다. 메타데이터가 없는 요청의 캐시 키는 정리된 지시문을 기준으로 계산합니다. 대화 식별자를 만들거나 상위 서비스의 캐시 적중을 보장하는 기능은 아닙니다.

변환된 모든 Chat 경로에서 타임라인 알림은 대기 중인 도구 결과 뒤, 대화 안의 원래 위치를 그대로 유지합니다. 덕분에 새 알림을 추가해도 맨 앞의 시스템 프롬프트를 다시 쓰지 않고, 대화 중간의 지시가 그 지시보다 앞선 턴으로 끌려가지도 않습니다. 그 자리가 어떤 역할을 싣는지는 따로 정합니다. 공급자가 `foldDeveloperRoleToSystem: false`를 기록하지 않는 한 알림은 `system`으로 보내며, 이 기록은 상위 서비스가 `developer` 역할을 받아들인다는 뜻이라 같은 위치에서 그대로 전달합니다. 받아들이지 않는 상위 서비스는 `400 role 'developer' is not allowed`로 응답해 턴이 시작조차 못 하므로, 기록이 없는 목적지는 접는 쪽을 씁니다. `stabilizePromptCache` 설정과 관계없이 적용되며 Anthropic 네이티브 전달은 기존 동작을 유지합니다. 캐시 재사용에는 안정적인 세션 식별자와 사용 가능한 상위 서비스 캐시가 여전히 필요합니다. 이전 지시나 도구의 변경, 대화 압축도 캐시 적중에 영향을 줄 수 있으며, 알림 순서를 유지하는 것만으로 재사용을 보장하지는 않습니다.

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` when the effective catalog window reaches the fixed 829,800-token floor, and only for a genuine 1M window on Anthropic Claude models and bare `claude-*` selectors; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.

Explicit gateway selectors on a generated agent request take precedence over its legacy `ocx-route` fallback, even if the saved force setting changes after launch. For shell or settings overrides of generated roster agents, use an explicit gateway alias; bare Claude ids retain the older-client fallback behavior. Native aliases restore their bare model before the existing credential and model-map checks. Connected launches validate force targets against a fresh authenticated gateway catalog; failed discovery skips automatic force injection, and cached context windows alone never prove availability.

출력 전의 응답에서만 정확한 HTTP 401 authentication_error (error.code 없음) 메시지가 “OAuth access token has been revoked.”이면 요청을 보낸 OAuth 계정에 재로그인이 필요하다고 표시하고 세션 연결을 해제합니다. 출력 전에는 기존 전송 제한 안에서 같은 풀의 사용 가능한 계정으로 전환할 수 있습니다. 대체 계정이 없으면 원래 401을 반환하며, 해당 계정은 재로그인할 때까지 선택에서 제외됩니다. 다른 401의 처리는 바뀌지 않습니다.
