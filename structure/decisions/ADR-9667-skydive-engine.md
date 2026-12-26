# ADR-9667 — Experimental Skydive engine

Contract owner [ChatGPT Desktop](../clients/chatgpt-desktop.md#experimental-skydive-engine)

[Decision Log]
- 목적과 의도: 화면을 이해하는 외부 모델을 OpenCodex의 기존 모델 선택자로 지정한다.
- 기존 구현 및 제약 조건: Live 릴레이가 WebRTC 영상을 디코딩하지 않는다. 배포 앱에서 외부 엔진 입력 화면을 사용할 수 있다는 보장도 없다.
- 검토한 주요 대안: Live 릴레이 확장, Bun 프로세스에 미디어 라이브러리 추가, 독립적인 선택형 클라이언트 운영을 비교했다.
- 선택한 방식: OpenCodex의 Bun CLI가 HTTPS와 모델 선택을 맡는다. 전용 Unix 소켓으로 연결한 Python 워커는 aiortc로 WebRTC를 처리하고 Pillow로 화면 크기를 제한한다. 별도 Mac 클라이언트도 같은 요청 변환기를 사용한다.
- 다른 대안 대신 이 방식을 선택한 이유: 설치된 앱과 기존 음성 경로를 유지하면서 제공자 자격 증명, 모델 별칭 및 요청 변환을 기존 Responses 경로에서 처리할 수 있다.
- 장점, 단점 및 영향: 기본 설치 의존성은 유지된다. CLI를 종료하면 워커도 종료되고 앱에 설정을 남기지 않는다. 별도 환경이 필요하고 화면은 지정한 제공자에게 전달된다. 한 번에 한 프레임을 사용하므로 실시간 음성과 연속적인 제어는 지원하지 않는다. 실제 앱의 이벤트 호환성은 미검증이다.
