---
title: "콤보: 페일오버와 로드 밸런싱"
description: "하나의 가상 모델을 여러 공급자에 걸쳐 페일오버나 가중 로드 밸런싱으로 라우팅합니다."
---

**콤보**는 정해진 순서로 나열된 실제 공급자/모델 대상 목록 앞에 서는 하나의 가상 모델입니다. 클라이언트는 `combo/<id>`로 요청하고, opencodex는 대상을 하나 선택해 요청을 그 구체적인 `provider/model`로 다시 쓰며, 첫 번째 대상이 재시도 가능한 실패를 내면 다른 대상을 시도할 수 있습니다.

이 방식은 다음 두 경우에 유용합니다.

- **페일오버:** 하나의 모델을 우선 사용하되, 예비 모델도 준비해 둡니다.
- **로드 밸런싱:** 성공한 요청을 여러 모델이나 공급자에 걸쳐 가중치에 따라 나눕니다.

콤보는 일반 공급자 라우팅 앞단에 놓입니다. `provider/model` 선택자에 익숙하지 않다면 먼저 [Model Routing](/guides/model-routing/)을 읽으십시오.

## 응답한 모델 확인하기

**모델 → 콤보**에서 **실제 응답 모델 표시**를 켭니다. 기본값은 꺼짐입니다.
콤보나 동적 라우팅에서는 마지막으로 성공한 시도의 모델을 Codex 답변 끝에 표시합니다.
라우팅 추론 수준은 요청값입니다. 전송한 값은 미확인으로 표시하며 정보가 없을 때도 이를 알립니다.

켤 때의 언어와 이후 대시보드에서 직접 선택한 언어가 허브 전체의 새 라벨에 적용됩니다.
복사본과 기록에는 라벨이 남습니다. 지원되는 기록 재전송에서는 동일한 형식의 답변 끝부분도 제거될 수 있습니다.
로컬 Responses HTTP를 통해 완료된 스트리밍 및 일반 답변에 적용됩니다.
WebSocket, 고정 모델, 도구 호출, 구조화된 출력, 취소 또는 모델을 확인할 수 없는 경우에는 표시하지 않습니다.

## 60초 퀵스타트

이 예시는 Anthropic을 먼저, OpenAI를 나중에 두는 `combo/main`을 만듭니다. 두 공급자는 이미 존재하고 활성화되어 있어야 합니다.

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

기본 전략은 페일오버이므로 일반 요청은 `anthropic/claude-opus-4-8`으로 갑니다. 그 시도가 재시도 가능한 실패를 내면 opencodex는 `openai/gpt-5.6-sol`로 넘어갈 수 있습니다.

가상 모델은 평소에 모델 ID를 넣는 자리 어디서나 사용할 수 있습니다.

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

저장된 정의를 확인합니다.

```bash
ocx combo show main
```

:::tip
먼저 페일오버와 동일 가중치로 시작하십시오. 트래픽을 의도적으로 분산하고 싶을 때만 round-robin으로 바꾸고, 동일 분산이 적절하지 않을 때만 가중치를 추가하십시오.
:::

## 콤보 이름 동작

`ocx combo set <id>`의 콤보 ID는 문자나 숫자로 시작해야 합니다. 그 뒤에는 문자, 숫자, `.`, `_`, `-`를 포함할 수 있고, 전체 길이는 64자 이하여야 합니다. 정식 모델 ID는 항상 `combo/<id>`입니다. 예를 들어 ID `main`은 `combo/main`이 됩니다.

콤보를 설정하면 `combo/` 네임스페이스는 예약됩니다. 이름이 `combo`인 공급자는 그 자리를 차지할 수 없고, 콤보 ID도 이미 설정된 공급자 이름과 겹칠 수 없습니다.

선택적 alias를 쓰면 콤보의 공개 모델 이름을 따로 둘 수 있습니다. alias는 다음 조건을 따릅니다.

- ID와 같은 문자를 사용합니다.
- `daily-fast`처럼 단독일 수도 있고, `team/daily-fast`처럼 `/`를 하나 포함할 수도 있습니다.
- `combo`일 수 없고 `combo/`로 시작할 수도 없습니다.
- 다른 콤보 alias와 중복될 수 없습니다.
- 일반적으로 `gpt-`, `o1-`, `o3-`, `o4-`, `codex-`로 시작하는 bare OpenAI 계열 이름일 수
  없습니다. 명시적 `nativeAlias: true` Desktop 호환 모드만 예외입니다.

alias를 설정해도 정식 `combo/<id>` 형식은 계속 해석됩니다. 정식 조회가 alias 매칭보다 먼저 실행되므로, alias가 다른 콤보의 정식 ID를 가로챌 수는 없습니다.

:::note
alias는 클라이언트가 요청하는 공개 이름만 바꿉니다. 콤보에 저장된 ID나 그 뒤의 실제 공급자/모델 선택자는 바꾸지 않습니다.
:::

## Codex 계정 네임스페이스 대상

대상의 `provider`에는 물리 공급자 키 대신 `codexAccountNamespaces`에 설정된 selector를 지정할 수 있습니다. OpenCodex는 직접 `<selector>/<model>` 경로와 같은 계정 해석기를 사용해 canonical `openai` 공급자에서 매핑된 저장 Codex 계정만으로 요청을 보내고, bare native 모델 ID를 upstream에 전달합니다. bare native OpenAI 계열 모델 ID만 허용하며 canonical `openai` 공급자가 설정되고 활성화되어 있어야 합니다.

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

두 selector가 같은 모델을 서로 다른 계정으로 지정할 수 있습니다. 중복 검증은 서로 다른 바인딩을 구분하지만, 일반 `provider/model` 대상의 중복은 계속 중복으로 처리합니다. 매핑된 계정이 없거나 제거되었거나 일시 중지, 할당량 소진, 쿨다운, 재인증 필요 또는 사용 불가 상태이면 해당 대상은 사용 불가로 처리되며 같은 대상 안의 다른 계정이나 기본 계정으로 대체하지 않고 다른 콤보 대상으로만 failover합니다. 선택된 계정은 전달 동안 고정되고, 매핑 변경은 다음 요청부터 적용됩니다. 저장된 설정에서 selector를 제거하면 combo 검증이 실패하고, 설정되지 않은 대상 공급자와 마찬가지로 로더가 해당 combo를 제거합니다. 물리 공급자 대상은 기존 동작을 유지합니다.

## 콤보를 바꾼 뒤 대화 압축

클라이언트가 콤보를 바꾼 뒤 공급자 접두사 없는 모델 이름으로 압축을 요청하면, opencodex는 같은 대화에서 가장 최근에 응답을 성공적으로 마친 콤보를 기억해 사용할 수 있습니다. 모델 이름이 완료된 응답과 일치하고, 현재 설정에 해당 콤보와 대상이 남아 있어야 합니다. 압축 요청도 일반 콤보 선택과 페일오버를 따릅니다.

명시한 공급자·콤보 선택자와 설정된 콤보 별칭이 기억한 값보다 우선합니다. 실패·미완료·취소된 응답은 마지막 성공 기록을 덮어쓰지 않습니다. 기록은 프로세스 안에서 최대 256개 대화, 30분 동안 유지하고, 모델 이름 하나당 1 KiB·전체 64 KiB로 제한하며, 만료된 기록은 배경에서도 정리합니다. 모델 이름이 너무 커서 보관할 수 없는 응답은 이전 선택을 지우지 않고 그대로 둡니다. 기록은 계정 자격증명을 저장하지 않습니다. 유효한 대화 식별자나 기록이 없으면 일반 압축 라우팅을 사용합니다. 재시작하면 기록은 사라집니다.

## 전략 선택

필수 `tool_choice`를 보존할 수 없는 대상은 전송 전에 건너뛰며, 모든 대상이 호환되지 않으면 해당 제약을 오류로 반환합니다. 자동 선택만 허용하는 Chat 모델과 OpenAI 가상 모델의 실제 전송 모델 정책도 이 판단에 반영됩니다. 직접 hosted/MCP 선택, `tool_search`, 잘못된 선택값의 처리 범위는 [영문 기준 설명](/guides/combos/#failover-ordered-primary-and-backups)을 참고하세요.

### 페일오버: 순서가 있는 기본값과 예비값

`failover`는 설정 순서에서 가장 먼저 적합한 대상을 선택합니다. 대상이 적합하려면 해당 공급자가 존재하고, 활성화되어 있고, 쿨다운 중이 아니며, 요청에 붙은 특수 조건을 처리할 수 있어야 합니다. 이 전략에서는 가중치와 `stickyLimit`이 영향을 주지 않습니다.

다음 순서가 있다고 하겠습니다.

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

각 요청은 Anthropic에서 시작합니다. Anthropic에서 재시도 가능한 실패가 나면 그 요청은 OpenAI로 넘어갑니다. OpenAI에서도 재시도 가능한 실패가 나면 Google로 넘어갈 수 있습니다. 종결 오류가 나면 남은 대상은 더 시도하지 않고 즉시 멈춥니다.

제공자의 HTTP 400 응답도 대상별 오류일 수 있습니다. OpenRouter의 불투명 제공자 래퍼(숫자 `code: 400`, `type` 없음, `metadata.raw: "ERROR"`를 포함하는 `Provider returned error`)는 대상 로컬로 처리되어 실패한 대상을 쿨다운하지 않고 콤보가 다음 대상을 시도할 수 있도록 합니다. 타입이 지정된 비코드 400, 알려진 잘못된 형식의 `response_format` 스키마 오류, 그리고 루트가 자체 종결 코드를 명시하는 봉투는 계속 종결 오류로 유지됩니다. 루트가 자체 홉 신호(`model_not_found`, `insufficient_quota`, `usage_limit_exceeded`, `free_rate_limited`, `input_admission_refused` 또는 `unsupported_input_modality`)를 명시하더라도 새로운 판정이 추가되지 않으며, 빈 코드는 코드가 없는 것으로 처리됩니다. 이 가이드의 뒷부분에 설명된 인식된 대상 비호환성은 계속 진행됩니다.

### 라운드 로빈: 부드러운 가중 배치

`round-robin`은 smooth weighted round-robin을 사용합니다. 대상 가중치가 클수록 시간에 따라 더 큰 비중을 가져가지만, 그 몫이 한꺼번에 긴 덩어리로 몰리지는 않습니다. `stickyLimit`은 선택된 대상에 몇 번의 성공 요청을 붙여 둘지 정합니다.

성공 요청 두 번씩 묶는 2:1 콤보를 만듭니다.

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

대상을 **A**(가중치 2)와 **B**(가중치 1)라고 하면, 처음 여섯 번의 가중 선택은 `A, B, A, A, B, A`입니다. `stickyLimit`이 2이므로 각 선택은 성공 요청 두 번 동안 유지됩니다.

| 성공 요청 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 대상 | A | A | B | B | A | A | A | A | B | B | A | A |

장기 비율은 여전히 2:1입니다. 재시도 가능한 실패가 나면 현재 sticky 배치를 끝내고, 그 대상을 쿨다운 상태로 보낸 뒤, 같은 요청에 대해 다른 적합한 대상을 선택합니다.

:::caution
가중치는 비율이며 퍼센트가 아닙니다. `2,1`과 `200,100`은 같은 비율을 뜻합니다. 의도를 분명히 보여 주는 작은 값을 쓰는 편이 좋습니다.
:::

### `random`: 요청마다 가중 추첨

`random`은 요청마다 적합한 대상 하나를 `weight`에 비례한 확률로 추첨합니다. 각 요청은 독립적으로 추첨되므로 `round-robin`의 결정적 패턴이나 고정성 없이 트래픽이 대상 전체에 분산됩니다. `stickyLimit`은 이 전략에 영향을 주지 않습니다.

### `least-used`: 성공 횟수가 가장 적은 대상 우선

`least-used`는 이 opencodex 프로세스가 기록한 성공 요청 수가 가장 적은 적합한 대상으로 각 요청을 라우팅합니다. 재시작하면 횟수는 0부터 시작하며, 동률이면 설정 순서를 유지합니다. `weight`와 `stickyLimit`은 이 전략에 영향을 주지 않습니다.

### `reset-window`: 가장 가까운 할당량 재설정 따르기

`reset-window`는 캐시된 공급자 할당량 스냅샷에서 가장 가까운 다음 기간 재설정(5시간, 주간, 월간 또는 사용자 지정)이 표시되는 적합한 대상으로 각 요청을 라우팅합니다. 이렇게 하면 가장 먼저 새로 충전되는 공급자를 사용합니다. 최신 할당량 데이터가 없는 대상과 동률인 대상은 설정 순서를 유지합니다. `weight`와 `stickyLimit`은 이 전략에 영향을 주지 않습니다.

이 순위 결정과 전송 전 공급자 제외에는 현재 단일 API 키의 전체 모델 추론에 적용되는 최신 한도 정보가 필요합니다. OAuth·현재 계정 요약, 호출자 인증을 전달하는 경로, 여러 키, 인증 정보나 목적지가 달라진 스냅샷은 이 사전 판단에서 표시 용도로만 사용합니다. `Authorization`, `x-api-key`, `x-goog-api-key` 헤더로 인증을 덮어쓰는 경우도 같으며, 검색 전용·MCP 전용 기간은 제외합니다. 적격 대상 중 적용 가능한 초기화 정보가 없으면 설정 순서를 따릅니다. 실제 계정 선택과 재시도에는 기존 제한이 계속 적용됩니다.

## 대상 실패 시 동작

콤보 실패는 **홉** 실패와 **종결** 실패로 나뉩니다.

| 결과 | 동작 |
| --- | --- |
| HTTP 401, 403, 404, 408, 429, 또는 모든 5xx | 대상을 쿨다운으로 보내고 다음 적합한 대상으로 넘어갑니다. |
| 모델 수명 종료, retired, deprecated, sunset, decommissioned, 또는 더 이상 사용할 수 없다는 신호가 명시된 HTTP 410 | 해당 대상만 쿨다운으로 보내고 다음 대상으로 넘어갑니다. 관련 없는 410은 종결 오류로 유지합니다. |
| 인증, 구독, 쿼터, 속도 제한, 과부하, 또는 상위 서버 오류로 분류됨 | 상태 코드만으로는 충분하지 않더라도 대상을 쿨다운으로 보내고 넘어갑니다. |
| 제공자나 게이트웨이의 HTTP 400 또는 422 moderation 판정(구조화된 `moderation_refusal` 또는 `content_filter` 코드. 코드 없이 moderation 문구만 있으면 계속 멈춥니다) | 이 대상을 쿨다운하지 않고 다음 대상을 시도합니다. 다른 제공자의 필터는 프롬프트를 받아들일 수 있습니다. 같은 본문에 종결 거부(cyber 또는 bio 정책, `invalid_prompt`, `content_policy_violation`, 안전 시스템 문구)가 함께 있으면 계속 멈춥니다. |
| 클라이언트 취소(499), `origin_rejected`, cyber-policy refusal, 또는 기타 invalid request | 멈추고 오류를 반환합니다. 다른 대상을 써도 요청이 유효해지지 않기 때문입니다. |
| 출력 전 확인된 컨텍스트 초과 오류(HTTP 400 포함) | 쿨다운 없이 다음 미시도 적격 대상을 시도합니다. 모두 실패하면 처음 확인된 HTTP 400 컨텍스트 오류를 반환합니다(다른 상태 코드의 컨텍스트 거부도 다음 대상으로 넘어가지만 보관되지 않습니다). |
| ChatGPT 계정으로 Codex를 사용할 때 해당 모델을 지원하지 않는다는 정확한 HTTP 400 거부 | 출력이 시작되기 전에 다음 설정 대상으로 넘어갑니다. 거부 문장 전체가 `detail`, `error.message` 또는 일반 텍스트에 있어야 하며, `detail`과 `error`가 충돌하면 중단합니다. 이 사유만으로 계정을 재인증 상태로 바꾸거나 공급자의 모든 모델에 쿨다운을 걸지는 않습니다. |
| `user`를 명시적으로 거부하거나, `reasoning.effort`/`reasoning_effort`의 지원되지 않는 값, 모델별 이미지 입력 거부(`param: input`) 또는 경로가 읽을 수 없는 입력 미디어 거부(`unsupported_input_modality`)를 나타내는 구조화된 HTTP 400 | 추론 노력 거부의 경우 전송 예산이 허용하는 동안 동일한 대상에서 다음으로 낮은 게시된 단계를 시도합니다. 작동하는 단계가 없으면 거부가 인지된 호환성 형태와 일치할 경우 출력 확정 전에 쿨다운 없이 다음 대상으로 넘어가며, 그렇지 않으면 종료됩니다. 기타 나열된 불일치는 쿨다운 없이 넘어갑니다. 선택적 매개변수 호환성을 참조하세요. |
| 인프로세스 어댑터(`runTurn`)가 실행하는 Responses 턴에서 현재 요청이 선언하지 않은 첫 도구 호출(출력이나 재전송 불가 부작용 이전) | 대상을 쿨다운하고 같은 도구 카탈로그로 다음 대상으로 넘어갑니다. 출력이 보였거나 재전송 불가 부작용이 생긴 뒤에는 거부가 그대로 확정됩니다. Chat Completions와 Anthropic Messages 요청은 바뀌지 않습니다. |
| 그 밖의 분류되지 않은 오류 | 멈추고 오류를 반환합니다. |

공유 요청 전송 예산이 첫 대상을 거부하면 공급자에 요청하지 않고 로컬 429
`request_send_budget_exhausted`를 반환합니다. 이후 대상을 거부하면 그 대상에 보내지 않고
마지막 실제 업스트림 실패를 반환합니다.

`cooldownMs`가 설정되지 않으면 홉된 대상은 업스트림 폴백을 사용합니다. 업스트림 코드 `1302` 또는 `1305`인 요청 속도 제한 429는 5초, 계정 사용량 창을 소진한 경우는 10분, 그 외에는 60초입니다. 사용량 창 소진은 업스트림 코드(`usage_limit_exceeded`, `usage_limit_reached`, `1308`)나 `usage limit reached` 문구로 인식하며 HTTP 상태와 무관합니다. ChatGPT Codex 백엔드가 소진된 창을 문서화된 429가 아니라 502로 보고하기 때문입니다. 공급자 전체를 이미 차단하는 자격 증명·결제 실패(`invalid_api_key`, `insufficient_quota`, `payment_required` 등)도 같은 10분 쿨다운을 받습니다. 설정하면 사용 가능한 업스트림 `Retry-After` 또는 Codex 재설정 신호가 없을 때, 해당 요청 속도 제한 429를 포함해 `cooldownMs`가 적용됩니다. 숫자로 된 `Retry-After` 초와 HTTP-date 값을 허용합니다. 명시적 서버 지연은 최대 24시간, 재설정 신호·설정값·폴백 쿨다운은 최대 10분으로 제한됩니다. 우선순위는 강한 순서대로 명시적 `Retry-After` → Codex 재설정 헤더(`x-codex-primary-reset-at`, `x-codex-secondary-reset-at`, 또는 `x-codex-tertiary-reset-at`) → 콤보의 `cooldownMs`(설정된 경우) → 소진된 사용량 창이나 자격 증명·결제 실패에 대한 10분 쿨다운 → 업스트림 속도 제한 코드 `1302`/`1305`의 5초 요청 속도 제한 폴백 → 60초 기본값입니다. 사용량 창을 먼저 확인하므로, 요청 속도 제한 코드와 사용 한도 문구를 함께 가진 실패는 5초가 아니라 10분 동안 쿨다운됩니다. 유효한 즉시 지시인 `Retry-After: 0`은 설정된 쿨다운으로 대체하지 않고 업스트림의 즉시 지시로 유지합니다.

현재 요청은 이미 시도한 대상을 다시 시도하지 않습니다. 단 한 가지 예외가 있습니다. `waitForCooldownMs`를 설정한 단일 대상 콤보는 대체할 다른 대상이 없으므로, 같은 요청 안에서 그 대상의 쿨다운이 끝나면 유일한 대상을 다시 시도할 수 있습니다. 요청 로컬 호환성 거부는 여전히 재시도 없이 반환됩니다. 이후 요청은 쿨다운이 끝날 때까지 해당 대상을 건너뜁니다. 이미 지난 시각을 가리키는 `Retry-After` HTTP-date도 `Retry-After: 0`과 마찬가지로 업스트림의 즉시 지시로 유지됩니다. `waitForCooldownMs`를 설정하면 이후 요청은 가장 먼저 적합해지는 대상의 쿨다운을 선택 시도마다 이 한도까지 기다린 뒤 새로 한 번 선택합니다. 따라서 여러 failover 홉을 거치는 요청은 총 `hops × waitForCooldownMs`까지 기다릴 수 있습니다. 기본값은 `0`입니다. 모든 적합한 대상이 쿨다운 중이고 대기 한도가 0이거나 가장 이른 만료 시각이 대기 한도를 넘으면 요청은 즉시 HTTP 503으로 종료됩니다. 이 `combo_unavailable` 503에는 가장 이른 잔여 쿨다운과 같은 `Retry-After` 헤더가 포함되며, 값은 올림해 정수 초로 표시되고 최소 1초입니다. 대기에 지터를 적용하지 않으므로 동시에 깨어날 수 있습니다. 요청이 중단되면 이 대기가 취소되고 정상 `client_cancelled` 응답이 반환됩니다. 취소 후 백업 대상을 디스패치하지 않습니다. 콤보 대상 쿨다운은 콤보별 상태이며, 네이티브 계정 라우팅에서 사용하는 계정 수준 Codex 쿼터 쿨다운과는 별개입니다. 절대 만료 시각과 함께 opencodex 홈의 `combo-cooldowns.json`에 저장되므로 재시작해도 그 시각까지 유지됩니다. 같은 홈을 쓰는 프록시끼리 서로의 쿨다운을 줄이지 않습니다. 콤보를 저장하거나 이름을 바꾸거나 삭제하면 해당 쿨다운이 지워집니다.

위 HTTP 503 규칙은 아직 대상을 시도하지 않았을 때 적용됩니다. 확인된 HTTP 400 컨텍스트 거부 후 적격 대상이나 전송 예산을 소진하면 첫 거부를 `context_length_exceeded`로 반환하며, 쿼터 오류를 포함한 이후의 재시도 가능한 오류보다 우선합니다. 남은 대상이 추론을 재생할 수 없거나 과금 동의가 없는 경우도 같습니다. 취소, 이후의 치명적 거부, 명시적인 폴백 정책 거부는 즉시 중단합니다. 동의 없는 과금 대상으로 요청을 보내지 않습니다.

공급자 오류에 공백이 길게 이어져도 기존 컨텍스트 초과·부정 표현 판정 규칙을 유지합니다. 부정 표현의 삽입구 주변 공백은 한 번만 처리하여 같은 공백 구간을 반복해서 검사하지 않습니다.

:::note
페일오버는 의도적으로 범위를 제한합니다. 대상별 가용성, 인증, 쿼터, 과부하 실패에는 도움이 되지만, 호출자 오류나 정책 거부를 숨기지는 않습니다.
콤보가 아닌 Responses 요청에서는 allowlist에 오른 xAI 정책 403이 Codex가 전송 실패로 재시도하기 전에 HTTP 200 `incomplete/content_filter`로 바뀝니다. [xAI policy refusals](/reference/proxy-formats/#xai-policy-refusals)를 보세요. 콤보 홉은 원래 HTTP 403을 홉으로 분류합니다.
:::

스트리밍 요청에서는 상위 HTTP 상태만으로 최종 결정을 내리지 않습니다. OpenCodex는 선택한 하위 대상의 Responses SSE를 출력 시작 전의 제한된 구간까지만 버퍼링합니다. 텍스트, 추론, 도구 호출 또는 그 밖의 출력 이벤트가 시작되기 전에 재시도 가능한 `response.failed` 종결 이벤트가 오면 해당 시도를 실패로 기록하고 다음 적합한 대상을 시도할 수 있습니다. 출력이 시작되거나 버퍼 상한에 도달하면 현재 대상에 커밋하며, 이후의 스트림 실패를 다른 공급자에서 다시 실행하지 않습니다. 따라서 텍스트와 도구 실행이 중복되지 않습니다.

## 기본 reasoning effort

`defaultEffort`는 콤보 기본값이 null이 아니고, 선택한 대상의 지원 목록이 알려져 있으며 비어 있지 않을 때 생략된 `reasoning.effort`를 채웁니다. 설정값을 지원하면 그대로 사용합니다. 그렇지 않으면 설정값 이하의 가장 높은 지원 단계를 사용하고, 그런 단계가 없으면 가장 낮은 지원 단계를 사용합니다. 지원 목록이 없거나 비어 있으면 기본값을 생략합니다.

기본값 주입은 기존 effort와 다른 reasoning 필드를 보존합니다. 아래의 capability 정규화는 별도로 지원되지 않는 effort·thinking 제어를 제거할 수 있습니다. 기본값은 `low`, `medium`, `high`, `xhigh`, `max`, `ultra`이며, 필드를 생략하거나 `null`로 설정하면 주입하지 않습니다.


## 서로 다른 reasoning capability

`reasoningEffortMode`의 기본값은 `"strict"`입니다. 모든 대상의 effort 목록을 교집합으로 계산하므로 명시적 빈 목록도 반영합니다. `"adaptive"`는 빈 목록을 교집합에서 제외해 혼합 콤보에서도 선택기를 유지합니다. 알 수 없는 목록은 두 모드 모두 카탈로그 교집합을 제한하지 않습니다.

전송 시 명시적 빈 목록은 두 모드 모두에서 effort·thinking 제어를 제거하고, 알 수 없는 목록은 adaptive에서만 제거합니다. `reasoning.summary`와 다른 비-effort 필드는 보존하며, 알려진 비어 있지 않은 대상은 기존 방식으로 effort를 결정합니다. strict의 unknown 대상과 일반 native Chat의 unknown 선언은 그대로 유지됩니다. 기본값 주입은 기존 effort를 덮어쓰지 않지만, 이 capability 정규화는 지원되지 않는 제어를 제거할 수 있습니다.

## 암호화된 v2 서브에이전트 작업

Codex v2 서브에이전트에는 중요한 제한이 하나 있습니다([issue #92](https://github.com/lidge-jun/opencodex/issues/92)). 네이티브 부모 프로세스는 새로 생성된 작업자에게 보낼 작업을 네이티브 ChatGPT 백엔드용으로 생성한 암호문으로만 전달할 수 있습니다. 외부 공급자는 그 페이로드를 읽을 수 없습니다.

이런 요청에서 콤보는 재시도 가능한 실패가 나더라도 정식 네이티브 ChatGPT 경로만 적합 대상으로 남깁니다. 콤보에 복호화 가능한 대상이 하나도 없으면 opencodex는 전송 전에 멈추고 HTTP 400을 반환합니다.

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

이렇게 하면 읽을 수 없는 지시문이 들어 있는 요청이 해당 공급자에게 가지 않습니다. 읽을 수 있는 평문 작업은 일반 콤보 전략을 사용합니다.

복구 방법은 네 가지입니다.

1. 자식에게 네이티브 ChatGPT 모델을 선택합니다.
2. 콤보에 정식 네이티브 ChatGPT 대상을 추가합니다.
3. 서로 다른 공급자 사이의 위임에는 v1 경로를 사용합니다.
4. 호출자를 직접 제어할 수 있다면 작업을 평문 v2 `agent_message` content로 다시 보냅니다.

v1/base/v2 모드와 암호화된 작업의 전체 흐름은 [Sub-agent Surface](/guides/sub-agent-surface/)를 보십시오.

<a id="operator-model-profiles-and-cost-tiers-for-jev"></a>

## JEV 운영자 모델 프로필과 비용 등급

각 JEV 대상은 선택적 `modelProfile` 노트(최대 512자)와 선택적 상대 비용 등급 `costTier`(`"low"`, `"medium"`, `"high"`)를 가질 수 있습니다. 기본적으로 내장 프로필이 없는 대상은 기능 미지정으로 설명됩니다. TypeSafe, System One, 모델 결정은 노트를 `state.operator_notes` 증거로 받고, Decisions 선택 설명은 원본 노트를 덧붙입니다. JEV 콤보에 `decisionTrustModelProfiles: true`를 설정하면 백엔드별 신뢰 프로필 계약을 적용합니다.

- TypeSafe 및 System One: 내장 프로필이 없을 때 정리된 노트가 해당 대상의 `instructions.model_profiles` 항목을 채웁니다. 내장 프로필이 계속 우선하며 운영자 노트는 대체하지 않고 보완합니다.
- Decisions 엔드포인트: 원본 노트 대신 해석된 프로필(내장 프로필, 없으면 운영자 노트)을 각 선택 설명에 사용합니다.
- opencodex 모델: 이 스위치가 활성일 때만 각 옵션 설명에 해석된 프로필을 포함합니다. 확장된 모델 페이로드 또는 직렬화된 호출 봉투(선택적 reasoning 필드 포함)가 64 KiB를 넘으면 백엔드가 원래 할당량 포함 행에서 신뢰 프로필 확장 없이 다시 시도합니다. 재구성된 요청은 64 KiB 안에 들어갈 때만 모델에 전달되며, 그렇지 않으면 모델을 호출하지 않고 `invalid` 대체 결과를 반환합니다.

스위치가 없거나 `false`이면 신뢰 프로필 확장이 추가되지 않습니다. 비용 등급도 생략하면 결정 페이로드가 그대로입니다.

`costTier`는 운영자가 지정하는 선택적 상대 리소스 비용 등급(`"low"`, `"medium"`, `"high"`)입니다. 설정 시 구조화 기준에 `cost_tier`를 추가하고 설명 기준, Decisions 선택 설명, 모델 백엔드 옵션 설명에 상대 비용 조항을 추가합니다. 적격성, fallback 순서, effort 허용 목록, 공급자 청구 및 할당량 정책을 변경하지 않습니다. `decisionTrustModelProfiles`가 없거나 `false`이고 `costTier`를 생략하면 결정 페이로드가 그대로이며, `null`은 API 또는 `--targets-file`에서 `costTier`를 지웁니다. 모두 JEV 전용 opt-in입니다.

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

이 명령은 기존 JEV 콤보에 실행하세요.

## 콤보 관리

### 대시보드

로컬 대시보드를 열고 **Models → Combos**를 선택합니다. 워크스페이스에서 콤보를 만들고, 편집하고, 이름을 바꾸고, 제거할 수 있습니다. 모델 선택기에는 숨겨진 모델도 포함됩니다. 표시 설정은 외부 모델 목록에만 적용되며 콤보 내부 선택에는 영향을 주지 않습니다. 숨겨진 모델을 선택해도 외부에 표시되지 않습니다. 대상 선택기에서는 비활성 공급자, 중첩 콤보, 결정 서비스 전용 JEV 공급자를 계속 제외합니다.

각 대상에는 **사용 가능**, **할당량 소진**, **할당량 알 수 없음** 실시간 배지도 표시됩니다. 편집기는 사용 가능한 모든 대상에 대해 설정된 인증 정보의 추론 한도가 소진되었다는 서버 확인이 현재 유효할 때만 할당량을 이유로 저장과 만들기를 차단합니다. 표시 전용 계정·모델·검색·MCP 할당량이나 누락되거나 만료된 라우팅 근거 정보는 이 차단을 일으키지 않습니다. 차단은 해당 한도의 초기화 시점이나 데이터 유효기간이 끝나면 해제되며 페이지가 활성화되거나 표시될 때 다시 확인됩니다. 새로 고침은 콤보 데이터와 할당량을 모두 다시 불러옵니다. 대시보드 편집기에서는 아직 `cooldownMs`나 `waitForCooldownMs`를 설정할 수 없습니다. 후속 UI 작업이 완료될 때까지 구성 파일이나 관리 API를 사용하세요.

### CLI

주요 명령은 다음과 같습니다.

```bash
ocx combo list
ocx combo show <id>
ocx combo set <id> --targets provider/model[:weight],...
ocx combo remove <id> --yes
```

`set`은 `--strategy`, `--sticky`, `--effort`, `--alias`, `--native-alias`, `--display-name`, `--description`,
`--rename-from`도 받습니다. `--native-alias`에는 현재 지원되는 bare native alias와 비어 있지 않은 display name이 필요합니다. `--effort`, `--alias`,
`--display-name`, `--description`에 `-`를 지정하면 해당 값을 지울 수 있습니다. `create`와 `update`는 `set`의
별칭이고 `delete`는 `remove`의 별칭입니다. 모든 combo 하위 명령은 `ocx route combo ...`에서도 사용할 수 있습니다.

### Management API

헤드리스 클라이언트는 `/api/combos`에 `GET`, `PUT`, `DELETE`를 사용합니다. `GET`은 정규화된 콤보 정의를 나열하고, `PUT`은 새 항목을 만들거나 교체하며(이름 바꾸기도 가능), `DELETE`는 id 쿼리 파라미터를 사용합니다. 인증과 요청/응답 세부 내용은 [Management API reference](/reference/management-api/)에 있습니다. `PUT` 본문에서 `cooldownMs` 또는 `waitForCooldownMs`를 생략하면 해당 콤보에 이미 저장된 값이 유지됩니다. 변경하려면 값을 명시적으로 보내세요. 명시적 `cooldownMs`(`60000` 포함)는 요청 속도 제한 폴백을 덮어쓰므로 보낸 값 그대로 저장됩니다. 저장된 `cooldownMs`는 구성 파일을 편집할 때만 삭제할 수 있습니다. `waitForCooldownMs`는 `PUT`에서 `0`을 명시적으로 보내면 기본값으로 돌아갑니다. 희소 직렬화기가 이 기본값을 생략하기 때문입니다. 생략한 값은 유지되고, 대시보드에서는 아직 두 값을 설정할 수 없습니다. 마찬가지로 `defaultEffortMode`, `reasoningEffortMode`, `imageInput`, `cooldownWaitPolicy`를 생략해도 저장된 값이 유지되며, `lastResort` 없이 다시 보낸 대상은 해당 대상의 플래그를 유지합니다(공급자와 모델로 대조). 대시보드는 항상 `imageInput`과 `reasoningEffortMode`를 보내므로, 대시보드에서 `auto`나 `strict`로 되돌려도 저장된 값은 그대로 교체됩니다.

전체 지속 설정은 [Configuration](/reference/configuration/)을 보십시오.

## 구성 참조

콤보는 최상위 `combos` 객체에 저장되며, 콤보 ID로 키를 잡습니다.

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| 필드 | 필수 | 기본값 | 규칙 |
| --- | --- | --- | --- |
| `targets` | 예 | — | 설정된 `{ provider, model, weight? }` 대상의 비어 있지 않은 순서가 있는 배열이어야 합니다. 중복된 provider/model 쌍은 거부됩니다. |
| `targets[].weight` | 아니요 | `1` | 1에서 10,000 사이의 정수입니다. `round-robin`과 `random`에서 사용되며, `failover`, `least-used`, `reset-window`에서는 무시됩니다. |
| `targets[].lastResort` | 아니요 | `false` | 비상용 대상임을 표시합니다. `cooldownWaitPolicy`를 설정하지 않으면 아무 효과가 없습니다. 대상을 영구히 제외하지는 않습니다. 일반 대상에 도달할 수 없으면 평소대로 디스패치됩니다. |
| `strategy` | 아니요 | `"failover"` | 허용되는 값은 `"failover"`, `"round-robin"`, `"random"`, `"least-used"`, `"reset-window"`, `"jev"`입니다. JEV는 첫 번째 적격 대상과 effort만 결정하며, 이후 시도는 일반 Combo fallback이 처리합니다. |
| `stickyLimit` | 아니요 | `1` | 한 번의 `round-robin` 선택에 유지되는 성공 요청 수로, 1에서 100 사이의 정수입니다. `round-robin`에만 적용됩니다. |
| `cooldownMs` | 아니요 | 미설정 → 업스트림 폴백(요청 속도 제한 429 코드 `1302`/`1305`는 5초, 소진된 사용량 창이나 자격 증명·결제 실패는 10분, 그 외는 60초) | 1에서 600000 사이의 정수입니다. 설정하면 사용 가능한 업스트림 `Retry-After` 또는 Codex 재설정 신호가 없을 때 요청 속도 제한 429를 포함한 대상별 쿨다운으로 적용됩니다. 설정하지 않으면 업스트림 폴백을 사용합니다. |
| `waitForCooldownMs` | 아니요 | `0` | 0에서 600000 사이의 정수입니다. `combo_unavailable`을 반환하기 전에 가장 먼저 적합해지는 쿨다운 중인 대상을 기다리는 최대 시간입니다. 중단하면 대기가 취소됩니다. |
| `cooldownWaitPolicy` | 아니요 | 미설정 | `"before-last-resort"`는 일반 대상이 쿨다운 중이고 그 잔여 시간이 `waitForCooldownMs` 안에 들어올 때 `lastResort` 대상을 뒤로 미룹니다. `lastResort`로 표시된 대상은 사용할 수 있는 일반 대상이 하나도 없을 때만 사용됩니다. 이 문자열만 적용됩니다. 미루는 대기와 일반 대기는 선택 시도마다 같은 `waitForCooldownMs` 한도를 함께 씁니다. |
| `defaultEffort` | 아니요 | `null` | `low`, `medium`, `high`, `xhigh`, `max`, 또는 `ultra`입니다. 호출자가 effort를 생략하고 대상이 지원을 광고할 때만 적용됩니다. |
| `reasoningEffortMode` | 아니요 | `"strict"` | `strict` 또는 `adaptive`; 혼합 capability의 교집합과 대상별 제어 정규화를 선택합니다. |
| `alias` | 아니요 | 없음 | 선택적으로 앞뒤 공백을 제거한 공개 모델 ID입니다. 위의 alias 규칙을 따릅니다. 빈 값은 alias 없음으로 저장됩니다. |
| `nativeAlias` | 아니요 | `false` | 현재 지원되는 bare native alias가 routing/catalog 우선권을 갖도록 명시적으로 허용합니다. |
| `displayName` | 아니요 | 없음 | catalog 표시 전용 label입니다. `nativeAlias`가 true이면 필수입니다. |
| `description` | 아니요 | 없음 | catalog 행에 표시되는 설명입니다. `displayName`과 같은 제한이 적용됩니다. 설정하지 않으면 생성된 `Routed via opencodex → combo (combo).` 문구가 유지됩니다. |

## 문제 해결

### `combo/<id>`가 404를 반환하는 이유는 무엇인가요?

combo id를 찾을 수 없기 때문입니다. 응답은 HTTP 404와 `invalid_request_error` 유형을 반환합니다.
`ocx combo list`를 실행하고, 철자와 대소문자를 확인하고, 관리 명령이 모델 요청을 받는 것과 동일한
opencodex 인스턴스에 기록했는지 확인하세요.

### `combo_unavailable`이 발생하는 이유는 무엇인가요?

모든 대상이 현재 부적격 상태입니다. 예를 들어 프로바이더가 비활성화되었거나, cooldown 중이거나,
이 요청에서 이미 시도되었거나, 암호화된 v2 작업 때문에 제외되었을 수 있습니다. 대상 프로바이더 상태와
최근 업스트림 오류를 확인하세요. 쿨다운에서는 먼저 응답의 `Retry-After` 값을 따르세요. Codex 재설정 헤더도 `cooldownMs`보다 우선합니다. 두 업스트림 신호를 모두 사용할 수 없을 때 설정된 `cooldownMs`를 적용하고, 미설정이면 업스트림 폴백(요청 속도 제한 코드 `1302`/`1305`는 5초, 소진된 사용량 창이나 자격 증명·결제 실패는 10분, 그 외는 60초)을 적용합니다. 명시적 `Retry-After` 지연은 최대 24시간, 나머지 쿨다운은 최대 10분입니다.

### alias가 거부된 이유는 무엇인가요?

먼저 alias 문법과 예약 이름을 확인하세요. 중복 alias나 잘못된 형식은 HTTP 400으로 거부됩니다.
첫 세그먼트가 설정된 Codex 계정 네임스페이스인 slash 포함 alias는 HTTP 409로 거부되므로 다른 alias
네임스페이스를 선택하세요. CLI와 대시보드는 서버의 정확한 검증 메시지를 표시합니다.

### 첫 번째 오류 뒤에 failover가 멈춘 이유는 무엇인가요?

대상별 오류가 아니라 종결 오류였기 때문입니다. 잘못된 입력을 수정하고,
정책 거부를 처리하거나, 거부된 요청 origin을 바로잡으세요. combo는 이런 경우 다음 대상으로 넘어가지
않습니다.

## 선택적 매개변수 호환성

일반적인 400 오류는 종료되지만, OpenRouter의 불투명 제공자 래퍼(숫자 `code: 400`, `type` 없음, `metadata.raw: "ERROR"`를 포함하는 `Provider returned error`) 또는 `user`를 명시적으로 거부하거나 `reasoning.effort`/`reasoning_effort`의 지원되지 않는 값, 모델별 이미지 입력 거부(`param: input`) 또는 경로가 읽을 수 없는 입력 미디어 거부(`unsupported_input_modality`)를 나타내는 구조화된 오류 및 정확한 벤더 엔벨로프 `{"code":"invalid-argument","error":"Invalid reasoning effort."}`의 경우 출력 확정 전에 다음 적격 대상으로 넘어갈 수 있습니다. 콤보 대상이 요청된 추론 노력을 거부하면, 콤보는 먼저 해당 대상에 대해 공유 전송 예산 내에서 거부당 한 단계씩 다음으로 낮은 게시된 노력 단계로 재시도합니다. 이는 인식된 모든 노력 거부에 적용됩니다. 더 낮은 단계가 모두 성공하지 못하면 위의 형태 중 하나에 해당하는 거부는 거부된 대상을 냉각하지 않고 다른 대상으로 넘어가며, 다음 단계에 남은 전송이 없을 때 해당 대상의 원래 400을 유지합니다. 기타 노력 거부는 종료 상태로 유지됩니다. `unsupported_input_modality` 코드로 요청의 미디어를 거부하는 경로도 동일하게 진행됩니다. 이는 이 요청에 대한 불일치일 뿐 대상이 비정상이라는 증거가 아닙니다. 직접 요청은 단일 노력 다운그레이드 복구를 유지합니다. 호환성 복구는 `none`을 다른 노력으로 자동으로 변경하거나 임의의 잘못된 요청으로 콤보 홉을 넓히지 않습니다. 보안 정책 거부, 취소 및 이미 시작된 출력은 재실행하지 않습니다. 단일 대상 요청은 여전히 해결되지 않은 업스트림 거부를 반환합니다.

[Canonical compatibility details](/guides/combos/#request-local-target-compatibility).

## 쿨다운 복구 예약

`cooldownReprobe: { enabled: true }`로 활성화한 복구 시도는 이를 예약한 요청에만 속하며, 다른 요청에는 저장된 쿨다운이 계속 적용됩니다. 예약은 쿨다운 대기와 JEV 선택을 거쳐 유지됩니다. 대기 중 다시 사용 가능해진 대상은 기존 쿨다운이 바뀌지 않았다면 재시도할 수 있지만, 새 쿨다운 기록은 그 대상의 예약을 무효화합니다. 성공하면 응답한 대상의 변경되지 않은 쿨다운만 해제하며, 시도하지 않은 대상과 새로운 실패의 쿨다운은 유지합니다. 공급자 비활성화, 할당량, 요청 적격성 및 취소 검사는 계속 적용됩니다. [설정과 제한](/guides/combos/#retry-all-cooled-targets-opt-in)을 참고하세요.

## 추천 콤보

콤보 화면에서 여러 공급자가 제공하는 모델의 장애 조치 초안을 만들거나 기존 콤보에 빠진 대상을 추가할 수 있습니다. 닫은 카드는 이 브라우저에서 숨겨집니다. 제외한 공급자는 `config.json`의 `comboSuggestionExcludedProviders`에 저장됩니다. 기존 구성원은 유지되며, 종량제 대상에는 사용 동의 규칙이 적용됩니다.
