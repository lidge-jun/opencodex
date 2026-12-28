---
title: opencode
description: opencode에서 라우팅된 어떤 모델이든 사용하세요. opencodex가 런타임 provider 블록을 주입하고, 사용자의 opencode 설정은 그대로 둡니다.
---

opencode는 환경 변수 대신 병합된 JSON 구성 레이어에서 provider를 읽으므로,
`ANTHROPIC_BASE_URL`처럼 끼워 넣을 자리가 없습니다. `ocx opencode`는 그 간극을
메웁니다. 프록시가 실행 중인지 확인하고, 표시된 카탈로그에서 provider 블록을
만들고, OpenCode의 인라인 런타임 레이어(`OPENCODE_CONFIG_CONTENT`)를 통해
주입합니다.

## 빠른 시작

```bash
ocx opencode
```

이 명령은 프록시가 실행 중임을 보장하고, 그 프로세스에는 생성된
`provider.opencodex`와 `providers.opencodex` 블록을 주입한 채 opencode를 실행합니다. 추가 인자는 그대로
전달됩니다: `ocx opencode run "hello"`.

라우팅된 모델은 선택기에서 `opencodex` 공급자 아래에 나타납니다:

```text
opencodex/kiro/glm-5
opencodex/gpt-5.6-sol      # native slugs stay unprefixed
```

접두사가 없는 네이티브 OpenAI `gpt-*` 행은 정규 `openai` provider가 활성화되어 있고 Codex Direct 모드가 아닐 때만 나타납니다. Codex Direct 모드가 켜져 있어도 사용 가능한 계정 한정 `<namespace>/gpt-*` 행은 내보내기에 유지됩니다. Direct 모드에서는 각 호출자의 OpenAI 자격 증명을 전달하지만 opencode는 프록시의 키를 보냅니다. 또한 `openai` provider가 비활성화되면 프록시는 접두사가 없는 모든 `gpt-*` 선택자를 거부합니다. 두 상태 모두에서 런처, 관리형 통합 및 `ocx export`는 실행할 수 없는 모델을 제공하는 대신 접두사가 없는 `gpt-*` 행을 생략합니다.

## 사용자 구성은 절대 수정되지 않습니다

런처는 `~/.config/opencode/opencode.json`, 프로젝트의 `opencode.json` /
`opencode.jsonc`, 그리고 그 밖의 어떤 디스크상의 구성 레이어도 복사하거나 다시
쓰지 않습니다. 전역 또는 프로젝트 구성을 읽어 `provider.opencodex` 또는 `providers.opencodex` 재정의가 있는지만
확인할 수 있으며, 기존의 공급자, 에이전트, 키 바인딩, MCP 항목, 그리고 상대 경로
`{file:…}` 참조는 계속 원래 파일을 기준으로 해석됩니다.

JSONC를 읽을 때 일부 Windows 편집기가 파일 맨 앞에 붙이는 UTF-8 BOM 하나를 허용합니다. 문자열 안의 BOM 문자는 그대로 유지합니다.

이번 실행에서만 opencodex는 생성된 `provider.opencodex`와 `providers.opencodex` 블록을 OpenCode의 인라인
런타임 레이어를 통해 추가합니다. 이 레이어는 전역/사용자 지정/프로젝트 구성 뒤에
병합되며, 자식 프로세스에서는 충돌하는 키만 덮어씁니다.

| 레이어 | `ocx opencode`에서의 동작 |
| --- | --- |
| 전역 / 사용자 지정 / 프로젝트 구성 | 사용자가 쓴 그대로 디스크에 남습니다 |
| 인라인 런타임 (`OPENCODE_CONFIG_CONTENT`) | 생성된 `provider.opencodex`와 `providers.opencodex` 블록을 받습니다(상속된 인라인 config에 병합됨) |
| 상대 `{file:…}` 경로 | 원래 정의된 구성 파일을 기준으로 계속 해석됩니다 |

전역 또는 프로젝트 구성에도 `provider.opencodex` 또는 `providers.opencodex`가 정의되어 있으면, 런처는 안내
메시지를 출력합니다. `ocx opencode`의 런타임 레이어가 이번 실행에서는 그것을
덮어씁니다.

## 블록을 사용자 구성에 넣기

`ocx opencode`는 provider 블록을 한 번의 실행에만 주입하므로, 평범한 `opencode`는
여전히 프록시를 모릅니다. 일반 `opencode`에서, 혹은 런처를 거치지 않는 편집기
확장에서 라우팅된 모델을 쓰고 싶다면 `ocx export`가 같은 provider 블록을 출력해
주므로 사용자 구성에 병합하면 됩니다:

```bash
ocx export --client opencode
```

프록시는 실행 중이어야 합니다. 이 명령은 구성, 표준 대상 위치
(`~/.config/opencode/opencode.json`, 또는 `XDG_CONFIG_HOME`이 설정되어 있으면 그
아래 경로), 병합 경고, 그리고 env export 줄을 출력합니다. 이 명령은 그 파일을 절대
건드리지 않습니다. 앞 절의 설명은 그대로 유지되며, 블록을 구성에 옮기는 것은
사용자가 직접 하는 일입니다.

:::caution[병합하고, 절대 교체하지 마세요]
기존 구성에 `provider.opencodex`와 `providers.opencodex` 두 블록을 모두 병합하세요. 내보낸 파일로 전체를 바꾸면
기존의 공급자, 에이전트, 키 바인딩, MCP 항목이 모두 사라집니다.
`ocx export --out`이 이미 존재하는 파일을 덮어쓰지 못하게 막는 이유가 바로 이것입니다.
그러니 `--out`은 임시 경로를 가리키게 두고, 블록만 옮겨 담으세요:

```bash
ocx export --client opencode --out ~/opencodex-opencode.json
```
:::

런처의 런타임 블록과 달리, 병합한 블록은 정적인 스냅샷입니다. 카탈로그를 따라가지
않습니다. provider를 추가하거나 모델 노출을 바꾼 뒤에는 `ocx export`를 다시
실행하세요.

병합한 뒤에는 opencode를 실행하기 전에 인증 키를 export하세요. loopback에만 바인딩된
리스너는 키를 검사하지 않지만 OpenCode가 설정되지 않은 키를 거부하므로, 그때는 비어 있지 않은 아무 값이면 됩니다:

```bash
export OPENCODEX_OPENCODE_API_KEY=<your key>
```

## 인증 키는 디스크에 쓰이지 않습니다

프록시가 API 키를 요구할 때, 인라인 런타임 구성에는 비밀값 대신 opencode의
`{env:…}` 참조가 들어갑니다. 루프백 바인드에서는 그 참조를 `apiKey`로 사용하고,
루프백이 아닌 바인드에서는 `x-opencodex-api-key`로만 보내므로 프록시 인증은 상위
`Authorization` 헤더와 분리됩니다.

루프백 예시:

```json
"options": {
  "baseURL": "http://127.0.0.1:10100/v1",
  "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
}
```

루프백이 아닌 예시:

원격 클라이언트에서 수동으로 설정하는 예시입니다. 먼저 TLS 프런트엔드를 구성하고 해당 HTTPS URL을 사용하세요. OpenCodex는 TLS를 종료하지 않으며 `ocx opencode`가 이 URL을 자동으로 찾지도 않습니다. LAN에서도 평문 HTTP는 전송 중 자격 증명을 노출합니다. 대신 프록시를 루프백에 바인딩하고 로컬 SSH 터널을 사용할 수 있습니다. [데이터 리스너 TLS](/ko/guides/remote-hub/#giving-the-data-listener-tls)를 참고하세요.

```json
"options": {
  "baseURL": "https://proxy.example.com/v1",
  "headers": {
    "x-opencodex-api-key": "{env:OPENCODEX_OPENCODE_API_KEY}"
  }
}
```

실제 값은 자식 프로세스 환경으로만 전달됩니다.
`OPENCODEX_API_AUTH_TOKEN`이 가장 우선이고, 그다음 하드닝된 서비스 토큰 파일,
그다음에 구성된 API 키가 옵니다. 루프백이 아닌 바인드에는 바로 이 API 키가
필요합니다.

루프백 바인드(`127.0.0.1`, 기본값)는 데이터 플레인 키를 요구하지 않습니다. 하지만
OpenCode는 비어 있지 않은 `apiKey`가 필요해, 설정되지 않은 `{env:…}` 참조를 요청 전에
`Missing auth credential: apiKey`로 거부합니다. 관리형 통합이나 대시보드 클라이언트 설정이 인증 없는
loopback 리스너를 대상으로 하면 비밀이 아닌 자리표시자 `opencodex-loopback`을 `apiKey`로 기록하므로
따로 export할 필요가 없습니다. `ocx export` 등 다른 경로는 참조를 유지하므로, 키가 필요한 곳에서는
인증 키를, 키를 검사하지 않는 loopback 바인드에서는 비어 있지 않은 아무 값을 `OPENCODEX_OPENCODE_API_KEY`로
export하세요. loopback URL만으로는 키를 검사하지 않는다고 단정할 수 없습니다. `0.0.0.0`에 바인드된 공개 리스너는
`127.0.0.1`로 접근해도 허용된 키를 요구하며, SSH 포워드로 접근하는 인증 리스너도 마찬가지입니다.
대상이 키를 검사하면 인증 키를 export하세요. 예를 들어 `hostname`이 루프백을 벗어나고 클라이언트가 인증 없는
loopback 리스너를 대상으로 하지 않는 경우입니다. [원격 접속](/ko/reference/configuration/server/#remote-access)을
보세요. 이 인증 키는 opencodex 전용이며, [공급자](/guides/providers/) 아래에
설정한 upstream provider 키와는 무관합니다.

## 되돌리기

되돌릴 것은 없습니다. `~/.opencodex` 아래에 생성된 구성 파일은 쓰이지 않습니다.
평소처럼 `opencode`를 실행하면 기존 구성을 그대로 읽습니다.

## 모델 제한

카탈로그가 공식 context window를 보고할 때만 `limit.context`를 씁니다. 그렇지 않으면
`limit` 블록 전체를 생략하고 opencode는 자체 기본값을 유지합니다.

출력 한도는 카탈로그 또는 생성된 메타데이터의 알려진 모델 한도를 사용합니다. 알 수 없는 경우 프로바이더의 `defaultMaxOutputTokens`(최대 context window의 절반)가 `32000`보다 크면 그 값을, 아니면 `32000`을 사용합니다. 출력 한도는 항상 context window 이하로 제한되며, `32000`보다 작은 알려진 한도도 유지됩니다.

`opencodex` provider 블록은 실행할 때마다 다시 생성되므로, 그 안에서 한 모델별
조정은 유지되지 않습니다. 대신 사용자만의 provider 키 아래에 사용자 정의 항목을
두세요.

## 요구 사항

opencode가 설치되어 있고 `PATH`에 있어야 합니다:

```bash
npm install -g opencode-ai
```

런처는 환경 변수 또는 실행 중인 프록시 홈의 관리자 토큰으로 모델 목록을 읽습니다. loopback 관리 리스너에 직접 연결하며 리디렉션은 거부합니다. 외부 주소에만 바인딩한 허브에서는 `hub.managementIngress`가 필요합니다. 관리자 토큰은 OpenCode 자식 프로세스에 전달하지 않습니다. 추론 요청에는 별도 데이터 키를 사용하며, 관리자 토큰이 없으면 데이터 키로 재시도하지 않고 오류를 알립니다.
