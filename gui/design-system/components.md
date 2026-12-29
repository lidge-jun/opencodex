# Components

## App shell and navigation

- 데스크톱은 232px sidebar와 main content의 2열 구조이며, 접힘 시 56px icon rail(`.app--nav-collapsed`)로 축소된다.
- 접힌 56px rail에서는 상단에 중앙 로고 마크(macOS는 네이티브 신호등 옆 토글 유지)와 검색 버튼을 두고, 일상 메뉴 8개는 중앙 정렬 아이콘과 왼쪽 3.5px `--ocx-highlight` 활성 인디케이터로 표시한다. `Fine-tuning`은 슬라이더 아이콘 + 오른쪽 삼각 캐럿(`▸`)으로 표시하며 클릭 시 부유 flyout 메뉴로 3개 세부 항목을 연다. 하단 footer는 프록시 상태 팝오버, 환경설정·GitHub·업데이트 팝오버, 펼치기 버튼(non-macOS)으로 압축한다.
- sidebar는 Dashboard, Connect, Codex, Providers, Models, Subagents, Usage & Logs, Remote Link 순서의 8개 행이다. Codex는 기존 Codex Set의 이름이며 `#codex-set`을 유지하고, Startup(`#startup`)은 sidebar 밖에 둔다.
- Connect는 제목이 Connect인 Integrations 페이지를 열며 자체 tab strip에서 Codex, Claude, Claude Desktop, Grok Build 순서로 탭을 둔다. Claude에는 하위 탭이 없고 Claude Code 설정을 안쪽 사이드바 없이 한 페이지로 보여 준다. 섹션은 1P 스위치, 시작하기, 일반, 백그라운드 보조 모델, 모델 가로채기, 사용 가능한 모델 순서이고, 즉시 반영되는 Claude 연결 스위치가 맨 아래, 그 아래에 하단 고정 저장 바(변경 상태, 되돌리기, 저장)가 온다. Claude Desktop은 기본 모델과 빠른 작업 모델 카드, 모델 목록을 먼저 보여 주고 Opus/Fable/Sonnet/Haiku 등급 배치는 접힌 고급 영역에 둔다. 화면이 하나뿐일 때는 탭 줄을 두지 않는다. `#claude/code`는 유지하고 예전 `#claude/settings`는 Code로 리디렉션하며, Claude Desktop은 `#claude/desktop`의 독립 Connect 탭이다. 계정 관리는 Providers > Anthropic > Accounts에서만 제공하며 기존 `#claude/account`는 `#providers?provider=anthropic&tab=accounts`로 리디렉션한다. Connect에는 section switcher가 없다. 마지막 행인 Remote Link는 Remote Link(`#remote`)와 사용 가능한 경우 Remote Workspace(`#remote-workspace`)를 묶는다. Usage & Logs는 Usage(첫 페이지), Logs & Debug, Storage를 묶으며 모든 기존 URL과 hash를 유지한다.
- 그룹 페이지 위의 section switcher는 Remote Link와 Usage & Logs에서 사용하며, 밑줄형 `.page-tabs`와 구분되는 pill 탐색이다. 이름 있는 `<nav>`와 `aria-current="page"` 버튼을 쓰고 Left/Right/Home/End로 포커스를 이동한다. 페이지를 바꿔도 활성화한 버튼의 포커스가 유지되도록 페이지마다 다시 마운트되는 error boundary 밖에 렌더링하며 모바일 터치 영역은 44px 이상이다. 스타일은 `gui/src/styles/section-switcher.css`에 둔다.
- 760px 이하에서는 sidebar가 off-canvas drawer로 전환된다.
- macOS 데스크톱에서는 네이티브 신호등과 겹치지 않도록 축소 줌에서 sidebar 폭과 모바일 상단 여백이 커진다.
- `.nav-item`은 아이콘 17px, control text, 4px 세로 간격을 사용한다.
- hover와 active는 같은 surface family를 쓰되 active는 semibold로 구분한다.
- 메뉴마다 margin을 직접 추가하지 않고 `.sidebar nav`의 `gap`을 사용한다.
- 데스크톱 레이아웃에서 `.sidebar nav`는 스크롤 영역이고 footer(언어, 테마, 줌, 프록시)는 항상 보인다. 창이 낮거나 페이지 줌으로 CSS 뷰포트가 줄어도 footer 컨트롤에 닿을 수 있어야 한다. 테마는 해·달·모니터 세 아이콘을 담은 알약(`.theme-switch`)으로 고르고, 현재 모드는 채운 칸으로 표시한다. macOS·Linux 데스크톱 셸에서는 이 알약과 줌 스테퍼(`.zoom-control`)가 한 행(`.sidebar-display-row`)을 나눠 쓴다. 첫 테마 아이콘은 위 언어 아이콘과 같은 세로선에, 오른쪽 끝은 프록시 행 orb와 같은 10px 선에 맞춘다. 줌이 없는 Windows와 브라우저에서는 프록시 행과 같은 형태로 `테마` 라벨 뒤에 알약을 둔다.

## Buttons

| 변형 | 클래스 | 용도 |
|---|---|---|
| Primary | `.btn.btn-primary` | 저장, 로그인, 확정 |
| Ghost | `.btn.btn-ghost` | 보조 액션, 취소 |
| Danger | `.btn.btn-danger` | 삭제, 중단 |
| Small | `.btn.btn-sm` | 필터, 행 내부 액션 |
| Icon | `.btn-icon` | 닫기, 도움말, 제거 |

버튼은 기본적으로 control text와 medium weight를 사용한다. 액션 중요도는 크기가 아니라
색상 변형으로 표현한다. 아이콘 전용 버튼에는 반드시 접근 가능한 label/title을 제공한다.

## Inputs and selects

- `.input`, `.select-trigger`, `.select-option`, `.field-label`을 재사용한다.
- 라벨은 label text, 입력값은 control text를 사용한다.
- placeholder는 `--faint`, 값은 `--text`, 오류는 `--red`를 사용한다.
- focus는 border와 `--accent-soft` ring을 함께 사용한다.
- 네이티브 select를 새로 만들기보다 `ui.tsx`의 `Select`를 우선한다.
- 값이 비어 있고 맞는 옵션도 없으면 `Select`는 빈 버튼 대신 `—`를 표시한다.

## Cards and panels

- `.card`: 경계와 배경만 제공한다. 내부 padding은 문맥이 소유한다.
- `.panel`: 기본 18px padding이 포함된 독립 구획이다.
- `.panel-accent`: 선택되거나 강조된 구획이다.
- 카드 중첩은 최대 한 단계로 제한한다. 정보를 나누기 위해 무조건 카드부터 추가하지 않는다.

## Tables and rows

- `.tbl`/`.tbl-wrap`은 데이터 표의 기본 조합이다.
- 본문은 control text, 헤더는 label text + medium weight다.
- 숫자 열은 `.num` 또는 `.mono`로 tabular 숫자를 사용한다.
- 작은 화면에서는 열을 억지로 접지 않고 `.tbl-wrap`에서 가로 스크롤한다.

## Version mismatch banner

- 대시보드와 실행 중인 opencodex의 버전이 다를 때 `RuntimeCompatibilityBanner`(`.runtime-banner`)를 본문 위에 한 번만 표시한다. 색은 중립 표면을 쓰고 경고는 아이콘과 글로 전달한다.
- 데스크톱에서는 상단에 고정한다. 760px 이하에서는 페이지와 함께 스크롤되고, 변경이 거부된 뒤에만 고정된다.
- 누르는 순간(pointerdown) 배너 높이가 바뀌면 페이지가 밀려 클릭이 빗나간다. 입력 상태에 따라 줄을 추가하지 않는다.
- 버전 표시는 두 버전을 모두 보여 준다. 사이드바에서는 GitHub 행 아래 별도 줄(`.sidebar-version-pair`)을 쓴다.

## Badges and status

- `.badge-green`: 성공, 연결됨, 활성
- `.badge-amber`: 경고, 다음 적용, 주의 필요
- `.badge-muted`: 중립 메타데이터
- `.notice-ok/.notice-err/.notice-warn`: 한 줄 이상의 상태 메시지

배지는 핵심 본문을 대신하지 않는다. 매우 작은 `.text-micro`는 짧은 상태 문자열에만 허용한다.

## Toggle and switch

두 마크업 형태가 있지만 동일한 토큰을 사용한다.

- 버튼형: `ui.tsx`의 `Switch`, `.switch`, `.knob`
- label/input형: `.toggle`, `.slider`

`.switch` 마크업을 페이지에서 직접 다시 그리지 않고 `Switch`를 쓴다(`tests/switch-rule.test.ts`). 저장 중에도 포커스를 유지해야 하면 `disabled` 대신 `busy`를 넘긴다.

`Switch`의 이진 상태는 `role="switch"`와 `aria-checked`로 제공한다. 일부만 선택된 상태를 표현할 수 있는 일괄 제어는 세 상태 모두 토글 버튼의 `aria-pressed`를 유지한다.

켜짐은 `--toggle-on-bg`, 꺼짐은 `--toggle-off-bg`, 핸들은 `--toggle-dot-color`를 사용한다.
다크 모드 활성 상태는 녹색 트랙과 짙은 핸들로 분리한다. 화면별 토글 색상 override는 금지한다.

## Icons

- 기본 아이콘은 `icons.tsx`의 동일한 outline family를 사용한다.
- 기본 크기는 `--icon-md(16px)`, 조밀한 메타 UI는 `--icon-sm(14px)`, 상단 액션은 `--icon-lg(20px)`다.
- 아이콘만으로 의미가 불명확하면 텍스트를 함께 배치한다.
- active 아이콘은 `--text`, inactive 아이콘은 `--faint`를 사용한다.

## Responsive behavior

- 760px 이하: drawer navigation, 세로형 form row, 44px 터치 대상
- 640px 이하: dashboard stat 2열
- 데이터 표와 heatmap은 정보 손실보다 가로 스크롤을 우선한다.
- 모바일에서 제목/본문 크기를 임의 축소하지 않는다. 같은 역할은 같은 type token을 유지한다.
- `body`는 `overflow-x: clip`이므로 오른쪽으로 넘친 요소는 스크롤해도 볼 수 없고 `document.scrollWidth`에도 나타나지 않는다. 넘침은 요소의 `getBoundingClientRect()`로 확인한다.
- 한 열 grid는 `1fr`이 아니라 `minmax(0, 1fr)`로 적는다. `1fr`은 내용의 최소 폭 아래로 줄지 않는다.
- 좁은 폭에서는 이름을 줄이지 말고 이름 옆의 동작 버튼을 다음 줄로 내린다.

## Provider workspace

- 넓은 화면의 workspace는 일반 페이지의 읽기 폭보다 넓게 쓸 수 있지만, rail은 240–280px 범위로 고정하고 detail은 `minmax(0, 1fr)`로 확장한다. viewport가 아니라 workspace container 폭을 기준으로 overview를 한 열로 바꾸고, rail + detail 최소 폭을 확보할 수 없으면 세로로 쌓는다.
- rail 행 문법은 `원본 브랜드 아이콘 | 두 줄 copy | 상태 trail`이다. 첫 줄에는 표시 이름과 Free/Local 예외 badge만, 둘째 줄에는 모델 수와 충돌 시에만 config id를 둔다. 이름과 메타는 한 줄 ellipsis를 사용하며 전체 값은 title과 접근 가능한 이름으로 보존한다.
- provider SVG는 catalog의 원본 색을 가진 `<img>` 경로를 유지한다. workspace 색으로 mask/recolor하지 않는다. asset이 없는 fallback 아이콘만 현재 text token을 따른다.
- Ready/설정 필요/비활성 텍스트는 그룹 heading과 option의 접근 가능한 이름이 소유한다. 상태 점은 비어 있는 `aria-hidden` 보조 표시이며 내부에 텍스트를 넣지 않는다.
- listbox 자체와 native option button을 동시에 Tab stop으로 만들지 않는다. option button이 focus를 소유하고 ArrowUp/ArrowDown/Home/End 이동은 listbox의 bubbled key event로 처리한다.
- detail tab은 `tablist`/`tab`/`tabpanel`, `aria-controls`/`aria-labelledby`, roving `tabIndex`를 연결하고 ArrowLeft/ArrowRight/Home/End로 선택과 focus를 함께 이동한다. 좁은 폭에서는 tab을 숨기거나 세로 글자로 깨지 말고 가로 스크롤한다.
- 인증 가능한 provider는 Accounts 또는 API keys를 독립 detail tab으로 노출한다. active account는 focus 가능한 상태로 유지하고 text + `aria-current`로 선택을 알린다. loading/error/empty/reauth/switching은 색만으로 표현하지 않는다.
- 계정 행, title, aria-label, 확인창, toast에는 masked email 또는 번역된 순번만 사용한다. 저장소의 opaque account id와 token 원문은 사용자 표면에 노출하지 않는다.

## 분할 필터 (Segmented filters)

- 서로 배타적인 선택지는 네이티브 `button`을 인접한 pill 형태로 묶고, 컨테이너에는 `role="group"`과 번역된 이름을 제공한다.
- 각 버튼은 선택 상태를 `aria-pressed`로 노출하며 모두 일반 Tab 순서에 남긴다. 화살표 키와 roving focus를 구현하지 않는 한 `radio`/`radiogroup` 역할을 사용하지 않는다.
- 버튼의 시각적 라벨과 별개로 번역된 `aria-label`을 명시한다. 좁은 화면에서 브랜드 텍스트를 아이콘으로 접어도 접근 가능한 이름은 유지해야 한다.
- 모바일 버튼은 최소 44px 터치 높이를 보장한다. 공간이 부족하면 선택지를 숨기지 말고 완전한 그룹 단위로 줄바꿈하거나 세로로 쌓는다.
- 여러 segmented filter가 함께 있으면 데이터 차원 순서대로 배치한다. Usage에서는 소스 그룹을 기간 그룹보다 먼저 둔다.
