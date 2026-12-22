---
title: 라우팅 설정
description: 기본 provider 선택, model 해석 순서, combo 별칭, 대상 순서, effort 기본값입니다.
---

라우팅은 클라이언트가 보낸 model id를 하나의 실제 provider와 upstream model로 바꿉니다.

## 최상위 라우팅 필드

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `defaultProvider` | `string` | `"openai"` | 앞선 모델 규칙이 하나도 맞지 않을 때 쓰는 최종 provider입니다. 활성화되어 있고 설정된 provider 이름이어야 합니다. |
| `combos?` | `Record<string, OcxComboConfig>` | `{}` | 순서가 정해진 provider/model 대상들로 구성한 가상 `combo/<id>` 모델입니다. |

## 모델 해석 순서

opencodex는 요청된 model을 다음 순서로 해석합니다:

1. 설정된 `policy/<id>` 또는 routing-profile 별칭입니다. policy evaluator를 실행해 선택된 후보로 routing합니다. 해석되지 않은 `policy/<id>`는 후속 규칙으로 넘어갑니다.
2. 설정된 `<account-selector>/<native-openai-model>` 네임스페이스입니다. 매핑된 저장 Codex 계정으로만 routing하며, exact target이 잘못되었거나 사용할 수 없으면 fail closed합니다.
3. 정규화된 `combo/<id>` 또는 설정된 combo 별칭입니다. 정규화된 id가 별칭보다 먼저 적용됩니다.
4. 접두사가 설정된 provider를 가리키는 명시적 `<provider>/<model>` 네임스페이스입니다.
5. `gpt-*`, `o1-*`, `o3-*`, `o4-*` 같은 bare native OpenAI 계열 id입니다. 이 경우 정규화된 활성 `openai` provider를 통해 라우팅합니다.
6. provider의 `defaultModel`과 정확히 일치합니다.
7. 알려진 provider-family model prefix입니다.
8. provider의 설정된 `models` 목록 안의 정확한 model입니다.
9. `defaultProvider`이며, 요청한 model id를 그대로 유지합니다.

비활성화된 provider는 제외합니다. 비활성화된 provider의 명시적 네임스페이스는 다음 규칙으로 넘어가지 않고 실패합니다. 여러 provider에 걸쳐 일치할 수 있는 규칙은 JSON에 적힌 삽입 순서대로 provider 항목을 검사하므로, bare model이 애매할 수 있으면 명시적 네임스페이스를 사용하십시오.

### 차단된 모델 리디렉션

`blockedModelRedirects`는 기본적으로 설정되지 않는 정확히 일치하는 대체 표입니다. 베어 모델 키는 공급자, 계정, 별칭을 해석한 뒤 적용됩니다. 다른 설정된 공급자를 명시하지 않은 대상은 `/`가 포함되어도 선택된 공급자와 계정에서 업스트림 모델 ID만 한 번 바꿉니다. 다른 설정된 공급자를 명시한 대상만 해당 공급자로 이동하며, 이 경우 `<원본 공급자>/<해석된 모델>` 키가 베어 키보다 우선합니다. 연쇄 리디렉션은 최대 5홉이고 순환을 감지합니다. 고정 계정 선택자는 다른 공급자로 이동할 수 없습니다. 대상은 자체 인증 정보와 할당량을 사용하며 사유는 `blocked-model-redirect`입니다.

```json
{
  "blockedModelRedirects": { "gpt-5.6-terra": "gpt-5.6-luna" }
}
```

## 명시적 Codex 계정 selector

`codexAccountNamespaces`는 `side` 같은 공개 selector를 저장된 Codex 계정 하나에 매핑합니다.
`side/gpt-5.6-sol` 요청은 canonical `openai` provider가 Direct mode여도 그 계정만 사용하고,
upstream에는 bare `gpt-5.6-sol` model id를 보냅니다. selector 뒤에는 bare native OpenAI-family
id만 사용할 수 있습니다.

명시적 선택은 Pool assignment strategy와 일반 thread affinity를 우회합니다. 매핑된 account가 없거나,
일시 중지되었거나, cooldown 중이거나, 사용할 수 없거나, 재인증이 필요하면 다른 account로 전환하지
않고 fail closed하며 active Pool account도 변경하지 않습니다. 적격 selector가 하나 이상 설정되면
Codex catalog는 bare native picker row를 숨기고 각 selector마다 별도의
`<selector>/<native-openai-model>` row를 표시합니다. bare native model id는 명시적으로 비활성화하지
않는 한 기존 Pool / Direct routing을 유지하고 raw `/v1/models`에도 남습니다. 매핑된 저장 계정이 없는
selector는 표시되지 않습니다. selector 검증, 충돌 규칙, privacy guidance는
[공급자 설정](/reference/configuration/providers/)을 참고하십시오.

Codex Auth 페이지에서 이 picker 동작을 opt-in할 수 있습니다. 비활성화하면 selector-qualified row를
숨기고 일반 GPT row를 복원하지만 mapping과 exact `<selector>/<model>` routing은 유지되므로 다시
활성화할 때 같은 공개 label이 돌아옵니다. mutation은 bounded catalog refresh보다 먼저 저장되며,
`ocx sync` warning은 picker catalog convergence만 보류 중이고 routing 변경은 손실되지 않았음을 뜻합니다.

## Combos (`config.combos`)

각 combo 키는 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`에 맞는 id입니다. 항상 `combo/<id>`로 직접 접근할 수 있고, 추가로 하나의 `alias`를 노출할 수 있습니다. alias는 유일해야 하고 `combo/` 네임스페이스를 차지할 수 없으며, 일반적으로 `gpt-*`, `o1-*`, `o3-*`, `o4-*`, `codex-*` 같은 예약된 bare native family를 사용할 수 없습니다. 명시적 `nativeAlias: true` Desktop 호환 계약만 예외입니다.

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `targets` | `{ provider: string; model: string; weight?: number; modelProfile?: string; costTier?: "low" \| "medium" \| "high" }[]` | required | 순서가 있는 concrete route입니다. `provider`에는 `codexAccountNamespaces`에 설정된 selector를 지정해 대상을 저장된 Codex 계정에 고정할 수 있습니다. 자세한 내용은 [Codex 계정 네임스페이스 대상](/guides/combos/#codex-account-namespace-targets)을 참고하십시오. `weight`는 1–10000이며 기본값은 `1`입니다. 선택적 JEV 메타데이터: `modelProfile`은 최대 512자의 검증된 노트이며 `decisionTrustModelProfiles`가 `true`이고 내장 프로필이 없는 경우 TypeSafe 및 System One의 신뢰할 수 있는 `instructions.model_profiles` 항목이 됩니다. 활성화하면 Decisions는 해석된 프로필을 선택 설명에 사용하고 모델 백엔드는 옵션 설명에 추가합니다. `costTier`는 운영자가 지정한 상대 리소스 비용 등급입니다(API `null`로 지움). `costTier`는 결정 증거로만 사용됩니다. [JEV 운영자 모델 프로필과 비용 등급](/ko/guides/combos/#operator-model-profiles-and-cost-tiers-for-jev)을 참고하세요. |
| `strategy?` | `"failover" \| "round-robin" \| "random" \| "least-used" \| "reset-window" \| "jev"` | `"failover"` | 선택 전략입니다. 대상 순서는 `failover` 우선순위이고, 가중치는 `round-robin`과 `random` 추첨 비율을 결정하며, `least-used`는 기록된 성공 횟수를 따르고, `reset-window`는 가장 가까운 할당량 재설정을 따릅니다. `jev`는 첫 번째 적격 대상과 effort를 한 번의 제한된 결정으로 선택한 뒤 일반적인 순서 기반 fallback을 사용합니다. |
| `stickyLimit?` | `number` | `1` | 한 round-robin 배치에서 유지되는 성공 요청 수입니다. 범위는 1–100입니다. |
| `defaultEffort?` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "ultra" \| null` | unset | `defaultEffort`는 콤보 기본값이 null이 아니고, 선택한 대상의 지원 목록이 알려져 있으며 비어 있지 않을 때 생략된 `reasoning.effort`를 채웁니다. 설정값을 지원하면 그대로 사용합니다. 그렇지 않으면 설정값 이하의 가장 높은 지원 단계를 사용하고, 그런 단계가 없으면 가장 낮은 지원 단계를 사용합니다. 지원 목록이 없거나 비어 있으면 기본값을 생략합니다. |
| `reasoningEffortMode?` | `"strict" \| "adaptive"` | `"strict"` | `"strict"`는 빈 목록을 포함한 알려진 대상 지원 목록의 교집합을 사용하고, `"adaptive"`는 빈 목록을 제외합니다. 알 수 없는 목록은 두 모드 모두 교집합을 제한하지 않습니다. 전송 시 명시적 빈 목록은 두 모드에서 effort·thinking 제어를 제거하고, 알 수 없는 목록은 adaptive에서만 제거합니다. `reasoning.summary`는 보존됩니다. 알려진 비어 있지 않은 대상의 effort 결정과 대상 선택·순서는 그대로입니다. |
| `alias?` | `string` | — | 정규화된 picker slug 대신 쓰는 선택적 공개 model id입니다. |
| `nativeAlias?` | `boolean` | `false` | 현재 지원되는 bare native id가 해당 비수식 id에만 우선하도록 합니다. 계정 또는 프로바이더로 수식된 OpenAI route는 별도로 유지됩니다. |
| `displayName?` | `string` | — | catalog 표시 전용 label이며 native alias에서는 비어 있지 않아야 합니다. |
| `decisionTrustModelProfiles?` | `boolean` | `false` | JEV 전용. `true`이면 내장 프로필이 없을 때 각 대상의 `modelProfile` 노트를 TypeSafe 및 System One의 신뢰할 수 있는 `instructions.model_profiles` 항목으로 사용합니다. 내장 프로필이 계속 우선합니다. 활성화했을 때만 Decisions는 원본 노트 대신 해석된 프로필을 선택 설명에 사용하고 모델 백엔드는 옵션 설명에 추가합니다. 적격성이나 effort 허용 목록을 변경하지 않습니다. 생략하거나 `false`로 두면 신뢰 프로필 확장이 추가되지 않지만 설정된 비용 등급은 계속 페이로드에 영향을 줍니다. |

```json
{
  "defaultProvider": "openai",
  "combos": {
    "coding": {
      "targets": [
        { "provider": "anthropic", "model": "claude-sonnet-5" },
        { "provider": "openrouter", "model": "qwen/qwen3-coder-plus" }
      ],
      "strategy": "failover",
      "defaultEffort": "high",
      "alias": "coding-primary"
    }
  }
}
```

전략 동작, 재시도 가능한 실패, cooldown, 암호화된 v2 task limit, 관리 명령은 [Combos](/guides/combos/)를 참고하십시오.

### 카탈로그 적격성

combo는 목록에 오를 수 없더라도 계속 직접 라우팅할 수 있습니다. `ocx sync`, `/v1/models`, 그리고 Codex picker는 다음 조건을 모두 만족할 때만 이를 나열합니다:

- live metadata, registry hint, 또는 provider의 `modelContextWindows` / `contextWindow`에서 얻은 양수 `contextWindow`
- 비어 있지 않은 `inputModalities` 교집합. 생략된 member value는 `["text"]`로 취급합니다.

context metadata가 없는 bare relay id이거나 modalities가 서로 겹치지 않는 target이 있으면 combo가 catalog에서 빠집니다. sync는 summary warning을 내고 dashboard는 이를 **Needs attention**으로 표시합니다. context metadata를 추가하거나, modalities를 맞추거나, 발견 가능한 호환 capability를 가진 model을 대상으로 삼으십시오.

## 라우팅 정책 프로필 (`config.routingProfiles`)

명시적으로 요청된 `policy/<id>`(또는 설정된 별칭)가 고정된 후보 허용 목록에서 하드 능력 요구사항과 결정적·설명 가능한 점수로 선택합니다. 기존 모델 ID가 암시적으로 프로필을 통과하지 않습니다. `candidates`(명시적 허용 목록), 선택적 `alias`, `require`(`minContextWindow`, `minQuotaHeadroom`, `tools`, `imageInput`, `structuredOutput`, `localOnly`, `remoteAllowed`, `encryptedCodexTasks`, `reasoningEffort`, `serviceTier`), `optimize`(latency/health/cost/quota 가중치), `limits.maxEstimatedCostUsd`, `unknownEvidence`(allow/penalize/exclude)를 지원합니다. 알 수 없음은 0이나 무료가 되지 않습니다.

CLI: `ocx route policy list`, `ocx route policy show <id>`, `ocx route policy dry-run <id> --model-context <tokens> --tools`, `ocx route policy evaluate <id>`.

콤보는 선택 가능한 전략(순서가 있는 `failover`, 부드러운 가중 `round-robin` 또는 `random` 분산, `least-used`, `reset-window`)을 사용하는 명시적인 대상 라우팅입니다. 구성된 전략이 대상을 결정하고, 재시도 가능한 실패가 발생하면 목록의 다음 대상으로 넘어갑니다. 정책 프로필은 후보 간 증거 기반 선택입니다.

## 요청 기록 및 라우팅 분석

- `GET /api/request-history` - 파생 인덱스(`routing-history.sqlite`)에서 커서 페이지네이션으로 전체 기록을 조회. 필터: `provider`, `model`, `requestedModel`, `status`, `conversationId`, `surface`, `inboundProtocol`, `apiKeyId`, `profileId`, `fallback`, `from`, `to`.
- `GET /api/request-history/:requestId/route-decision` - 이 경로가 선택된 이유(추적, 후보, 제외, 점수, 프로필+리비전, 실행 시도, 결과).
- `GET /api/routing-analytics` - 성공/실패/취소/폴백 비율, p50/p95/p99 소요 시간 및 TTFT, 불완전 스트림 비율, 쿨다운 실패 수, 성공 요청당 추정 비용, 커버리지, 신뢰도, 잘림 플래그.
- `GET /api/routing-profiles`, `POST /api/routing-profiles/dry-run` - 프로필 조회와 드라이런 평가(업스트림 전송 없음).

반환되는 히스토리와 라우트 결정 페이로드는 마스킹된 요청 메타데이터만 노출합니다(예: 불투명한 `apiKeyId` 라벨). 자격 증명, 원본 프롬프트 본문, 공급자 시크릿은 포함하지 않습니다.

CLI: `ocx logs explain <request-id>`, `ocx logs rebuild-index`, `ocx logs index-status`.

### 인덱스 검사와 복구

기존 기록 인덱스를 처음 열면 읽기 전용 워커에서 무결성을 검사합니다.
기록 조회는 이 초기 검사를 기다리며, 프록시의 요청 처리 스레드를 막지 않습니다.
동기식 라우팅 조회는 검사 중에 busy를 반환하므로 라우팅 프로필의
`unknownEvidence.health` 정책이 적용됩니다. 작은 인덱스를 인라인으로 재구축한 경우에는
성공 직후 사용할 수 있으며, 워커에서 재구축한 인덱스는 게시 전에 검사를 마칩니다.

검사나 재구축에 성공한 뒤 최소 5분이 지나면 다음 조회가 백그라운드 무결성 검사 하나를
시작합니다. 이미 검증된 인덱스는 검사 중에도 조회할 수 있습니다. 일반 갱신은 스키마,
원본 파일 식별자와 바이트 오프셋을 확인하지만 전체 동기식 검사를 반복하지 않으며,
조회가 없는 동안에는 타이머를 실행하지 않습니다. 데이터베이스 잠금이나 워커 실행 실패
같은 일시적인 검사 오류는 인덱스를 삭제하지 않고, 30초가 지난 뒤의 조회에서 다시 시도합니다.
초기 검증을 마치지 못한 인덱스는 그동안 사용할 수 없습니다.

손상이 탐지되면 `usage.jsonl`에서 자동으로 재구축하며, 영향을 받은 비동기 기록·분석
조회는 복구 후 한 번 재시도합니다. 인덱스를 닫거나 재구축할 때에는 이전 검사 결과를
폐기하고 검사 워커가 파일을 해제한 뒤 인덱스를 교체합니다. 검사와 복구는 원본 기록을
다시 쓰지 않습니다. 초기 검사에는 인덱스 크기에 비례하는 시간이 걸리며,
이후 백그라운드 검사는 인덱스를 사용하는 동안에만 실행됩니다.

## 마이그레이션

`routingProfiles`는 선택적 추가 설정입니다. 기존 설정 파일과 이전 `usage.jsonl` 행은 그대로 읽힙니다. 인덱스는 일회용이며 삭제 시 다음 쿼리에서 `usage.jsonl`로 자동 재구축됩니다. 자동 튜닝은 없습니다.
