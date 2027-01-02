export type RecoveryLocale =
  | "en"
  | "de"
  | "fr"
  | "ko"
  | "zh"
  | "zh-TW"
  | "ru"
  | "ja"
  | "tr"
  | "vi"
  | "pt"
  | "es";

export interface RecoveryCopy {
  readonly title: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly statusHeading: string;
  readonly versionLabel: string;
  readonly modeLabel: string;
  readonly modeSafe: string;
  readonly modeNormal: string;
  readonly cliHeading: string;
  readonly cliLead: string;
  readonly authNotice: string;
  readonly unlockHeading: string;
  readonly unlockLead: string;
  readonly unlockSessionButton: string;
  readonly unlockTokenLabel: string;
  readonly unlockTokenButton: string;
  readonly actionsHeading: string;
  readonly rollbackHeading: string;
  readonly rollbackLead: string;
  readonly rollbackStoresLabel: string;
  readonly rollbackExcludedLabel: string;
  readonly rollbackCredentialsWarning: string;
  readonly confirmLabel: string;
  readonly previewButton: string;
  readonly clientRestoreHeading: string;
  readonly clientRestoreLead: string;
  readonly clientRestoreGuiSessionNotice: string;
  readonly loadClientsButton: string;
  readonly restorePreviewButton: string;
  readonly restoreApplyButton: string;
  readonly noRestorableClients: string;
  readonly restartHeading: string;
  readonly restartLead: string;
  readonly restartButton: string;
  readonly confirmRequired: string;
  readonly statusLoading: string;
  readonly statusFailed: string;
  readonly restartAccepted: string;
  readonly restoreCompleted: string;
  readonly noJsNotice: string;
}

export const RECOVERY_CLI_COMMANDS: readonly string[] = [
  "ocx status",
  "ocx doctor",
  "ocx service repair",
  "ocx restart",
  "ocx integration client history",
  "ocx integration client restore --op <op-id>",
];

export const RECOVERY_ROLLBACK_SCOPE = {
  restorableStores: [
    "link/client-link.json", "link/child-initiated.json", "link/home-codex-settings.json",
    "link/home-route-intent.json", "link/file-intent-originals.json", "link/native-intent-originals.json",
    "child/state.json", "child/codex-journal.json", "child/codex-routing.json",
    "child/attach-rollback.json", "child/attach-rollback-routing.json", "child/attach-rollback-plan.json",
    "child/last-catalog.json", ".ocx-child-owner.json",
  ],
  excludedCredentials: [
    "auth.json", "codex-accounts.json", "admin-api-token",
    "service-api-token", "dashboard-sessions.json", "child/link-key",
  ],
} as const;

export const RECOVERY_COPY: Readonly<Record<RecoveryLocale, RecoveryCopy>> = {
  en: {
    title: "OpenCodex Recovery", heading: "OpenCodex Recovery",
    subtitle: "Standalone recovery surface independent of the dashboard bundle and config file.",
    statusHeading: "Runtime Status", versionLabel: "Version", modeLabel: "Mode",
    modeSafe: "Safe mode active", modeNormal: "Normal mode",
    cliHeading: "CLI Recovery Commands", cliLead: "Run these commands in a local terminal to inspect, repair, or restart the proxy.",
    authNotice: "Interactive recovery actions require an authenticated same-machine loopback session.",
    unlockHeading: "Unlock Local Recovery", unlockLead: "Authenticate on this machine to preview rollback scope and run recovery actions.",
    unlockSessionButton: "Unlock Local Session", unlockTokenLabel: "Admin token", unlockTokenButton: "Unlock with Admin Token",
    actionsHeading: "Recovery Actions", rollbackHeading: "Rollback Scope Preview",
    rollbackLead: "Review which state files are covered by rollback before applying changes.",
    rollbackStoresLabel: "Restorable state stores", rollbackExcludedLabel: "Never rolled back (credentials and login files)",
    rollbackCredentialsWarning: "Credentials and login files are NOT rolled back.",
    confirmLabel: "I understand that credentials and login files are not rolled back and want to proceed.",
    previewButton: "Refresh Rollback Preview", clientRestoreHeading: "Client Integration Restore",
    clientRestoreLead: "Inspect recent client configuration snapshots and restore a selected operation.",
    clientRestoreGuiSessionNotice: "Client integration restore requires a local loopback browser session or CLI (ocx integration client history).",
    loadClientsButton: "Load Integration History", restorePreviewButton: "Preview Restore", restoreApplyButton: "Restore Selected Snapshot",
    noRestorableClients: "No undoable client integration snapshots were found.",
    restartHeading: "Normal-Mode Restart", restartLead: "Drain active requests and restart the proxy into normal mode.",
    restartButton: "Restart in Normal Mode", confirmRequired: "Explicit confirmation is required before running recovery actions.",
    statusLoading: "Running request...", statusFailed: "Request failed.",
    restartAccepted: "Restart accepted. Waiting for the proxy to return.", restoreCompleted: "Client integration snapshot restored.",
    noJsNotice: "JavaScript is disabled. Status and CLI recovery commands remain available above.",
  },
  de: {
    title: "OpenCodex Wiederherstellung", heading: "OpenCodex Wiederherstellung",
    subtitle: "Eigenstaendige Wiederherstellungsseite ohne Dashboard-Bundle und Konfigurationsdatei.",
    statusHeading: "Laufzeitstatus", versionLabel: "Version", modeLabel: "Modus",
    modeSafe: "Abgesicherter Modus aktiv", modeNormal: "Normalmodus",
    cliHeading: "CLI-Wiederherstellungsbefehle", cliLead: "Fuehren Sie diese Befehle lokal aus, um den Proxy zu pruefen, zu reparieren oder neu zu starten.",
    authNotice: "Interaktive Wiederherstellungsaktionen erfordern eine authentifizierte lokale Loopback-Sitzung.",
    unlockHeading: "Lokale Wiederherstellung freischalten", unlockLead: "Authentifizieren Sie sich lokal, um die Rollback-Vorschau und Wiederherstellungsaktionen zu nutzen.",
    unlockSessionButton: "Lokale Sitzung freischalten", unlockTokenLabel: "Admin-Token", unlockTokenButton: "Mit Admin-Token freischalten",
    actionsHeading: "Wiederherstellungsaktionen", rollbackHeading: "Rollback-Vorschau",
    rollbackLead: "Pruefen Sie den Umfang des Rollbacks, bevor Aenderungen ausgefuehrt werden.",
    rollbackStoresLabel: "Wiederherstellbare Zustandsdateien", rollbackExcludedLabel: "Nie zurueckgesetzt (Anmeldedaten und Zugangsdateien)",
    rollbackCredentialsWarning: "Anmeldedaten und Login-Dateien werden NICHT zurueckgesetzt.",
    confirmLabel: "Ich verstehe, dass Anmeldedaten und Login-Dateien nicht zurueckgesetzt werden, und moechte fortfahren.",
    previewButton: "Rollback-Vorschau aktualisieren", clientRestoreHeading: "Client-Integration wiederherstellen",
    clientRestoreLead: "Pruefen Sie aktuelle Client-Konfigurationssnapshots und stellen Sie einen Eintrag wieder her.",
    clientRestoreGuiSessionNotice: "Die Wiederherstellung von Client-Integrationen erfordert eine lokale Loopback-Browsersitzung oder die CLI.",
    loadClientsButton: "Integrationsverlauf laden", restorePreviewButton: "Wiederherstellung pruefen", restoreApplyButton: "Ausgewaehlten Snapshot wiederherstellen",
    noRestorableClients: "Keine wiederherstellbaren Client-Integrationssnapshots gefunden.",
    restartHeading: "Neustart im Normalmodus", restartLead: "Laufende Anfragen beenden und den Proxy im Normalmodus neu starten.",
    restartButton: "Im Normalmodus neu starten", confirmRequired: "Vor dem Ausfuehren ist eine ausdrueckliche Bestaetigung erforderlich.",
    statusLoading: "Anfrage wird ausgefuehrt...", statusFailed: "Anfrage fehlgeschlagen.",
    restartAccepted: "Neustart angenommen. Der Proxy startet neu.", restoreCompleted: "Client-Integrationssnapshot wiederhergestellt.",
    noJsNotice: "JavaScript ist deaktiviert. Status und CLI-Befehle bleiben oben verfuegbar.",
  },
  fr: {
    title: "Recuperation OpenCodex", heading: "Recuperation OpenCodex",
    subtitle: "Page autonome de recuperation independante du bundle du tableau de bord et du fichier de configuration.",
    statusHeading: "Etat d'execution", versionLabel: "Version", modeLabel: "Mode",
    modeSafe: "Mode sans echec actif", modeNormal: "Mode normal",
    cliHeading: "Commandes CLI de recuperation", cliLead: "Executez ces commandes dans un terminal local pour diagnostiquer, reparer ou redemarrer le proxy.",
    authNotice: "Les actions interactives exigent une session locale loopback authentifiee.",
    unlockHeading: "Deverrouiller la recuperation locale", unlockLead: "Authentifiez-vous localement pour previsualiser le retour arriere et executer les actions.",
    unlockSessionButton: "Deverrouiller la session locale", unlockTokenLabel: "Jeton administrateur", unlockTokenButton: "Deverrouiller avec le jeton",
    actionsHeading: "Actions de recuperation", rollbackHeading: "Apercu du retour arriere",
    rollbackLead: "Verifiez la portee du retour arriere avant d'appliquer des modifications.",
    rollbackStoresLabel: "Fichiers d'etat restaurables", rollbackExcludedLabel: "Jamais restaures (identifiants et fichiers de connexion)",
    rollbackCredentialsWarning: "Les identifiants et fichiers de connexion ne sont PAS restaures.",
    confirmLabel: "Je comprends que les identifiants et fichiers de connexion ne sont pas restaures et je confirme.",
    previewButton: "Actualiser l'apercu", clientRestoreHeading: "Restauration d'integration client",
    clientRestoreLead: "Consultez l'historique des instantanes client et restaurez une operation.",
    clientRestoreGuiSessionNotice: "La restauration d'integration client requiert une session locale loopback du navigateur ou la CLI.",
    loadClientsButton: "Charger l'historique", restorePreviewButton: "Previsualiser la restauration", restoreApplyButton: "Restaurer l'instantane",
    noRestorableClients: "Aucun instantane client restaurable n'a ete trouve.",
    restartHeading: "Redemarrage en mode normal", restartLead: "Drainer les requetes en cours et redemarrer le proxy en mode normal.",
    restartButton: "Redemarrer en mode normal", confirmRequired: "Une confirmation explicite est requise avant d'executer une action.",
    statusLoading: "Execution de la requete...", statusFailed: "Echec de la requete.",
    restartAccepted: "Redemarrage accepte.", restoreCompleted: "Instantane d'integration client restaure.",
    noJsNotice: "JavaScript est desactive. L'etat et les commandes CLI restent affiches ci-dessus.",
  },
  ko: {
    title: "OpenCodex 복구", heading: "OpenCodex 복구",
    subtitle: "대시보드 번들 및 설정 파일과 독립적으로 동작하는 단독 복구 페이지입니다.",
    statusHeading: "런타임 상태", versionLabel: "버전", modeLabel: "모드",
    modeSafe: "안전 모드 활성", modeNormal: "일반 모드",
    cliHeading: "CLI 복구 명령", cliLead: "로컬 터미널에서 아래 명령을 실행하여 프록시를 점검, 복구 또는 재시작하십시오.",
    authNotice: "대화형 복구 작업은 인증된 동일 머신 루프백 세션이 필요합니다.",
    unlockHeading: "로컬 복구 잠금 해제", unlockLead: "이 머신에서 인증하여 롤백 범위를 미리 보고 복구 작업을 실행하십시오.",
    unlockSessionButton: "로컬 세션 잠금 해제", unlockTokenLabel: "관리자 토큰", unlockTokenButton: "관리자 토큰으로 잠금 해제",
    actionsHeading: "복구 작업", rollbackHeading: "롤백 범위 미리보기",
    rollbackLead: "변경 사항을 적용하기 전에 롤백 대상 상태 파일을 확인하십시오.",
    rollbackStoresLabel: "복원 가능한 상태 저장소", rollbackExcludedLabel: "롤백 제외 대상 (자격 증명 및 로그인 파일)",
    rollbackCredentialsWarning: "자격 증명 및 로그인 파일은 롤백되지 않습니다.",
    confirmLabel: "자격 증명 및 로그인 파일이 롤백되지 않음을 이해했으며 계속 진행합니다.",
    previewButton: "롤백 미리보기 새로고침", clientRestoreHeading: "클라이언트 통합 복원",
    clientRestoreLead: "최근 클라이언트 설정 스냅샷을 조회하고 선택한 작업을 복원합니다.",
    clientRestoreGuiSessionNotice: "클라이언트 통합 복원은 로컬 루프백 브라우저 세션 또는 CLI가 필요합니다.",
    loadClientsButton: "통합 기록 불러오기", restorePreviewButton: "복원 미리보기", restoreApplyButton: "선택한 스냅샷 복원",
    noRestorableClients: "복원 가능한 클라이언트 통합 스냅샷이 없습니다.",
    restartHeading: "일반 모드 재시작", restartLead: "진행 중인 요청을 정리한 뒤 일반 모드로 프록시를 재시작합니다.",
    restartButton: "일반 모드로 재시작", confirmRequired: "복구 작업을 실행하기 전에 명시적 확인이 필요합니다.",
    statusLoading: "요청 처리 중...", statusFailed: "요청이 실패했습니다.",
    restartAccepted: "재시작이 수락되었습니다.", restoreCompleted: "클라이언트 통합 스냅샷이 복원되었습니다.",
    noJsNotice: "JavaScript가 비활성화되어 있습니다. 상태 정보와 CLI 복구 명령은 위에서 확인할 수 있습니다.",
  },
  zh: {
    title: "OpenCodex 恢复", heading: "OpenCodex 恢复",
    subtitle: "独立于控制台构建产物和配置文件的自包含恢复页面。",
    statusHeading: "运行状态", versionLabel: "版本", modeLabel: "模式",
    modeSafe: "安全模式已启用", modeNormal: "正常模式",
    cliHeading: "CLI 恢复命令", cliLead: "请在本地终端运行以下命令以检查、修复或重启代理。",
    authNotice: "交互式恢复操作需要经过身份验证的本机回环会话。",
    unlockHeading: "解锁本地恢复", unlockLead: "在本机完成身份验证以预览回滚范围并执行恢复操作。",
    unlockSessionButton: "解锁本地会话", unlockTokenLabel: "管理员令牌", unlockTokenButton: "使用管理员令牌解锁",
    actionsHeading: "恢复操作", rollbackHeading: "回滚范围预览",
    rollbackLead: "在执行操作前查看回滚涉及的状态文件范围。",
    rollbackStoresLabel: "可恢复的状态存储", rollbackExcludedLabel: "永不回滚（凭据和登录文件）",
    rollbackCredentialsWarning: "凭据和登录文件不会被回滚。",
    confirmLabel: "我已知晓凭据和登录文件不会被回滚，并确认继续。",
    previewButton: "刷新回滚预览", clientRestoreHeading: "客户端集成恢复",
    clientRestoreLead: "查看最近的客户端配置快照并恢复所选操作。",
    clientRestoreGuiSessionNotice: "客户端集成恢复需要本机回环浏览器会话或 CLI 命令。",
    loadClientsButton: "加载集成历史", restorePreviewButton: "预览恢复", restoreApplyButton: "恢复所选快照",
    noRestorableClients: "未找到可撤销的客户端集成快照。",
    restartHeading: "正常模式重启", restartLead: "排空当前请求并以正常模式重启代理。",
    restartButton: "以正常模式重启", confirmRequired: "执行恢复操作前必须进行明确确认。",
    statusLoading: "正在处理请求...", statusFailed: "请求失败。",
    restartAccepted: "已接受重启请求。", restoreCompleted: "客户端集成快照已恢复。",
    noJsNotice: "已禁用 JavaScript。上方仍完整显示状态与 CLI 恢复命令。",
  },
  "zh-TW": {
    title: "OpenCodex 復原", heading: "OpenCodex 復原",
    subtitle: "獨立於儀表板建置檔與設定檔的自包含復原頁面。",
    statusHeading: "執行狀態", versionLabel: "版本", modeLabel: "模式",
    modeSafe: "安全模式啟用中", modeNormal: "一般模式",
    cliHeading: "CLI 復原指令", cliLead: "請在本機終端機執行下列指令以檢查、修復或重新啟動代理。",
    authNotice: "互動式復原操作需要經過驗證的本機迴路工作階段。",
    unlockHeading: "解鎖本機復原", unlockLead: "在本機完成驗證以預覽回滾範圍並執行復原操作。",
    unlockSessionButton: "解鎖本機工作階段", unlockTokenLabel: "管理員權杖", unlockTokenButton: "使用管理員權杖解鎖",
    actionsHeading: "復原操作", rollbackHeading: "回滾範圍預覽",
    rollbackLead: "在套用變更前檢視回滾涵蓋的狀態檔案。",
    rollbackStoresLabel: "可復原的狀態儲存區", rollbackExcludedLabel: "永不回滾（憑證與登入檔案）",
    rollbackCredentialsWarning: "憑證與登入檔案不會被回滾。",
    confirmLabel: "我了解憑證與登入檔案不會被回滾，並確認繼續。",
    previewButton: "重新整理回滾預覽", clientRestoreHeading: "用戶端整合復原",
    clientRestoreLead: "檢視最近的用戶端設定快照並復原所選操作。",
    clientRestoreGuiSessionNotice: "用戶端整合復原需要本機迴路瀏覽器工作階段或 CLI 指令。",
    loadClientsButton: "載入整合紀錄", restorePreviewButton: "預覽復原", restoreApplyButton: "復原所選快照",
    noRestorableClients: "找不到可復原的用戶端整合快照。",
    restartHeading: "一般模式重新啟動", restartLead: "排空進行中的請求並以一般模式重新啟動代理。",
    restartButton: "以一般模式重新啟動", confirmRequired: "執行復原操作前必須明確確認。",
    statusLoading: "正在處理請求...", statusFailed: "請求失敗。",
    restartAccepted: "已接受重新啟動請求。", restoreCompleted: "已復原用戶端整合快照。",
    noJsNotice: "已停用 JavaScript。上方仍提供狀態資訊與 CLI 復原指令。",
  },
  ru: {
    title: "Восстановление OpenCodex", heading: "Восстановление OpenCodex",
    subtitle: "Автономная страница восстановления без зависимости от сборки панели и файла конфигурации.",
    statusHeading: "Состояние среды", versionLabel: "Версия", modeLabel: "Режим",
    modeSafe: "Активен безопасный режим", modeNormal: "Обычный режим",
    cliHeading: "Команды восстановления CLI", cliLead: "Выполните эти команды в локальном терминале для проверки, ремонта или перезапуска прокси.",
    authNotice: "Интерактивные действия восстановления требуют локальной аутентифицированной loopback-сессии.",
    unlockHeading: "Разблокировать локальное восстановление", unlockLead: "Пройдите локальную проверку для предпросмотра отката и запуска восстановления.",
    unlockSessionButton: "Открыть локальную сессию", unlockTokenLabel: "Токен администратора", unlockTokenButton: "Разблокировать токеном",
    actionsHeading: "Действия восстановления", rollbackHeading: "Предпросмотр отката",
    rollbackLead: "Проверьте список файлов состояния, затрагиваемых откатом, перед применением.",
    rollbackStoresLabel: "Восстанавливаемые файлы состояния", rollbackExcludedLabel: "Никогда не откатываются (учетные данные и файлы входа)",
    rollbackCredentialsWarning: "Учетные данные и файлы входа НЕ откатываются.",
    confirmLabel: "Я понимаю, что учетные данные и файлы входа не откатываются, и подтверждаю действие.",
    previewButton: "Обновить предпросмотр", clientRestoreHeading: "Восстановление клиентских интеграций",
    clientRestoreLead: "Просмотрите последние снимки конфигурации клиентов и восстановите выбранную операцию.",
    clientRestoreGuiSessionNotice: "Восстановление клиентских интеграций требует локальной браузерной loopback-сессии или CLI.",
    loadClientsButton: "Загрузить журнал интеграций", restorePreviewButton: "Предпросмотр восстановления", restoreApplyButton: "Восстановить выбранный снимок",
    noRestorableClients: "Восстанавливаемые снимки клиентских интеграций не найдены.",
    restartHeading: "Перезапуск в обычном режиме", restartLead: "Завершить активные запросы и перезапустить прокси в обычном режиме.",
    restartButton: "Перезапустить в обычном режиме", confirmRequired: "Перед выполнением действия требуется явное подтверждение.",
    statusLoading: "Выполнение запроса...", statusFailed: "Запрос завершился ошибкой.",
    restartAccepted: "Запрос на перезапуск принят.", restoreCompleted: "Снимок клиентской интеграции восстановлен.",
    noJsNotice: "JavaScript отключен. Статус и команды CLI доступны выше.",
  },
  ja: {
    title: "OpenCodex リカバリ", heading: "OpenCodex リカバリ",
    subtitle: "ダッシュボード配信物や設定ファイルに依存しない単体リカバリページです。",
    statusHeading: "ランタイム状態", versionLabel: "バージョン", modeLabel: "モード",
    modeSafe: "セーフモード稼働中", modeNormal: "通常モード",
    cliHeading: "CLI リカバリコマンド", cliLead: "ローカル端末で以下のコマンドを実行し、プロキシの診断、修復、再起動を行ってください。",
    authNotice: "対話型リカバリ操作には認証済みの同一マシン・ループバックセッションが必要です。",
    unlockHeading: "ローカルリカバリのロック解除", unlockLead: "このマシンで認証してロールバック範囲の確認とリカバリ操作を有効にします。",
    unlockSessionButton: "ローカルセッションを解除", unlockTokenLabel: "管理トークン", unlockTokenButton: "管理トークンで解除",
    actionsHeading: "リカバリ操作", rollbackHeading: "ロールバック範囲プレビュー",
    rollbackLead: "変更を適用する前にロールバック対象の状態ファイルを確認してください。",
    rollbackStoresLabel: "復元対象の状態ストア", rollbackExcludedLabel: "ロールバック対象外（認証情報・ログインファイル）",
    rollbackCredentialsWarning: "認証情報およびログインファイルはロールバックされません。",
    confirmLabel: "認証情報およびログインファイルがロールバックされないことを確認し、続行します。",
    previewButton: "ロールバックプレビューを更新", clientRestoreHeading: "クライアント統合の復元",
    clientRestoreLead: "最近のクライアント設定スナップショットを確認し、選択した操作を復元します。",
    clientRestoreGuiSessionNotice: "クライアント統合の復元にはローカルループバックのブラウザセッションまたは CLI が必要です。",
    loadClientsButton: "統合履歴を読み込む", restorePreviewButton: "復元をプレビュー", restoreApplyButton: "選択したスナップショットを復元",
    noRestorableClients: "復元可能なクライアント統合スナップショットは見つかりませんでした。",
    restartHeading: "通常モードでの再起動", restartLead: "処理中のリクエストを完了させて通常モードでプロキシを再起動します。",
    restartButton: "通常モードで再起動", confirmRequired: "リカバリ操作を実行する前に明示的な確認が必要です。",
    statusLoading: "リクエストを実行中...", statusFailed: "リクエストに失敗しました。",
    restartAccepted: "再起動を受け付けました。", restoreCompleted: "クライアント統合スナップショットを復元しました。",
    noJsNotice: "JavaScript が無効です。状態と CLI リカバリコマンドは上記から利用できます。",
  },
  tr: {
    title: "OpenCodex Kurtarma", heading: "OpenCodex Kurtarma",
    subtitle: "Pano paketinden ve yapilandirma dosyasindan bagimsiz tek basina kurtarma sayfasi.",
    statusHeading: "Calisma Zamani Durumu", versionLabel: "Surum", modeLabel: "Mod",
    modeSafe: "Guvenli mod etkin", modeNormal: "Normal mod",
    cliHeading: "CLI Kurtarma Komutlari", cliLead: "Proxy durumunu incelemek, onarmak veya yeniden baslatmak icin yerel terminalde bu komutlari calistirin.",
    authNotice: "Etkilesimli kurtarma islemleri kimligi dogrulanmis yerel loopback oturumu gerektirir.",
    unlockHeading: "Yerel Kurtarmayi Ac", unlockLead: "Geri alma kapsamini gormek ve kurtarma islemlerini calistirmak icin yerel olarak dogrulayin.",
    unlockSessionButton: "Yerel Oturumu Ac", unlockTokenLabel: "Yonetici belirteci", unlockTokenButton: "Yonetici Belirteci ile Ac",
    actionsHeading: "Kurtarma Islemleri", rollbackHeading: "Geri Alma Kapsami Onizlemesi",
    rollbackLead: "Degisiklikleri uygulamadan once geri alma kapsamina giren durum dosyalarini inceleyin.",
    rollbackStoresLabel: "Geri yuklenebilir durum depolari", rollbackExcludedLabel: "Asla geri alinmaz (kimlik bilgileri ve giris dosyalari)",
    rollbackCredentialsWarning: "Kimlik bilgileri ve giris dosyalari geri ALINMAZ.",
    confirmLabel: "Kimlik bilgilerinin ve giris dosyalarinin geri alinmayacagini anliyorum ve devam etmek istiyorum.",
    previewButton: "Geri Alma Onizlemesini Yenile", clientRestoreHeading: "Istemci Entegrasyonu Geri Yukleme",
    clientRestoreLead: "Son istemci yapilandirma anlik goruntulerini inceleyin ve secilen islemi geri yukleyin.",
    clientRestoreGuiSessionNotice: "Istemci entegrasyonu geri yukleme icin yerel loopback tarayici oturumu veya CLI gerekir.",
    loadClientsButton: "Entegrasyon Gecmisini Yukle", restorePreviewButton: "Geri Yuklemeyi Onizle", restoreApplyButton: "Secili Anlik Goruntuyu Geri Yukle",
    noRestorableClients: "Geri alinabilir istemci entegrasyonu anlik goruntusu bulunamadi.",
    restartHeading: "Normal Modda Yeniden Baslatma", restartLead: "Etkin istekleri tamamlayip proxy surecini normal modda yeniden baslatin.",
    restartButton: "Normal Modda Yeniden Baslat", confirmRequired: "Kurtarma islemlerini calistirmadan once acik onay gereklidir.",
    statusLoading: "Istek calistiriliyor...", statusFailed: "Istek basarisiz oldu.",
    restartAccepted: "Yeniden baslatma kabul edildi.", restoreCompleted: "Istemci entegrasyonu anlik goruntusu geri yuklendi.",
    noJsNotice: "JavaScript devre disi. Durum ve CLI kurtarma komutlari yukarida goruntulenir.",
  },
  vi: {
    title: "Khoi phuc OpenCodex", heading: "Khoi phuc OpenCodex",
    subtitle: "Trang khoi phuc doc lap khong phu thuoc vao goi bang dieu khien va tep cau hinh.",
    statusHeading: "Trang thai chay", versionLabel: "Phien ban", modeLabel: "Che do",
    modeSafe: "Che do an toan dang bat", modeNormal: "Che do thuong",
    cliHeading: "Lenh khoi phuc CLI", cliLead: "Chay cac lenh sau trong terminal cuc bo de kiem tra, sua chua hoac khoi dong lai proxy.",
    authNotice: "Thao tac khoi phuc tuong tac yeu cau phien loopback cung may da xac thuc.",
    unlockHeading: "Mo khoa khoi phuc cuc bo", unlockLead: "Xac thuc tren may nay de xem truoc pham vi hoan tac va thuc hien khoi phuc.",
    unlockSessionButton: "Mo khoa phien cuc bo", unlockTokenLabel: "Ma quan tri", unlockTokenButton: "Mo khoa bang ma quan tri",
    actionsHeading: "Thao tac khoi phuc", rollbackHeading: "Xem truoc pham vi hoan tac",
    rollbackLead: "Kiem tra cac tep trang thai thuoc pham vi hoan tac truoc khi ap dung.",
    rollbackStoresLabel: "Kho trang thai co the khoi phuc", rollbackExcludedLabel: "Khong bao gio hoan tac (thong tin xac thuc va tep dang nhap)",
    rollbackCredentialsWarning: "Thong tin xac thuc va tep dang nhap KHONG bi hoan tac.",
    confirmLabel: "Toi hieu rang thong tin xac thuc va tep dang nhap khong bi hoan tac va muon tiep tuc.",
    previewButton: "Lam moi ban xem truoc", clientRestoreHeading: "Khoi phuc tich hop ung dung khach",
    clientRestoreLead: "Xem cac ban chup cau hinh gan day va khoi phuc thao tac da chon.",
    clientRestoreGuiSessionNotice: "Khoi phuc tich hop ung dung khach can phien trinh duyet loopback cuc bo hoac CLI.",
    loadClientsButton: "Tai lich su tich hop", restorePreviewButton: "Xem truoc khoi phuc", restoreApplyButton: "Khoi phuc ban chup da chon",
    noRestorableClients: "Khong tim thay ban chup tich hop ung dung khach nao co the hoan tac.",
    restartHeading: "Khoi dong lai che do thuong", restartLead: "Hoan tat cac yeu cau dang chay va khoi dong lai proxy o che do thuong.",
    restartButton: "Khoi dong lai o che do thuong", confirmRequired: "Can xac nhan ro rang truoc khi chay thao tac khoi phuc.",
    statusLoading: "Dang xu ly yeu cau...", statusFailed: "Yeu cau that bai.",
    restartAccepted: "Da chap nhan yeu cau khoi dong lai.", restoreCompleted: "Da khoi phuc ban chup tich hop ung dung khach.",
    noJsNotice: "JavaScript dang tat. Trang thai va lenh khoi phuc CLI van hien thi o tren.",
  },
  pt: {
    title: "Recuperacao OpenCodex", heading: "Recuperacao OpenCodex",
    subtitle: "Pagina autonoma de recuperacao independente do pacote do painel e do arquivo de configuracao.",
    statusHeading: "Estado da execucao", versionLabel: "Versao", modeLabel: "Modo",
    modeSafe: "Modo de seguranca ativo", modeNormal: "Modo normal",
    cliHeading: "Comandos CLI de recuperacao", cliLead: "Execute estes comandos em um terminal local para inspecionar, reparar ou reiniciar o proxy.",
    authNotice: "Acoes interativas de recuperacao exigem uma sessao local de loopback autenticada.",
    unlockHeading: "Desbloquear recuperacao local", unlockLead: "Autentique-se nesta maquina para visualizar a reversao e executar acoes de recuperacao.",
    unlockSessionButton: "Desbloquear sessao local", unlockTokenLabel: "Token administrativo", unlockTokenButton: "Desbloquear com token",
    actionsHeading: "Acoes de recuperacao", rollbackHeading: "Previa do escopo de reversao",
    rollbackLead: "Revise quais arquivos de estado sao cobertos pela reversao antes de prosseguir.",
    rollbackStoresLabel: "Arquivos de estado restauraveis", rollbackExcludedLabel: "Nunca revertidos (credenciais e arquivos de login)",
    rollbackCredentialsWarning: "Credenciais e arquivos de login NAO sao revertidos.",
    confirmLabel: "Entendo que credenciais e arquivos de login nao sao revertidos e desejo continuar.",
    previewButton: "Atualizar previa de reversao", clientRestoreHeading: "Restauracao de integracao de cliente",
    clientRestoreLead: "Inspecione snapshots recentes de clientes e restaure uma operacao selecionada.",
    clientRestoreGuiSessionNotice: "A restauracao de integracoes de cliente requer uma sessao local de loopback no navegador ou CLI.",
    loadClientsButton: "Carregar historico de integracoes", restorePreviewButton: "Pre-visualizar restauracao", restoreApplyButton: "Restaurar snapshot selecionado",
    noRestorableClients: "Nenhum snapshot restauravel de integracao de cliente foi encontrado.",
    restartHeading: "Reinicio em modo normal", restartLead: "Drenar requisicoes ativas e reiniciar o proxy em modo normal.",
    restartButton: "Reiniciar em modo normal", confirmRequired: "Confirmacao explicita obrigatoria antes de executar acoes de recuperacao.",
    statusLoading: "Executando requisicao...", statusFailed: "A requisicao falhou.",
    restartAccepted: "Reinicio aceito.", restoreCompleted: "Snapshot de integracao de cliente restaurado.",
    noJsNotice: "JavaScript desativado. O estado e os comandos CLI de recuperacao permanecem visiveis acima.",
  },
  es: {
    title: "Recuperacion de OpenCodex", heading: "Recuperacion de OpenCodex",
    subtitle: "Pagina autonoma de recuperacion independiente del paquete del panel y del archivo de configuracion.",
    statusHeading: "Estado de ejecucion", versionLabel: "Version", modeLabel: "Modo",
    modeSafe: "Modo seguro activo", modeNormal: "Modo normal",
    cliHeading: "Comandos CLI de recuperacion", cliLead: "Ejecute estos comandos en una terminal local para inspeccionar, reparar o reiniciar el proxy.",
    authNotice: "Las acciones interactivas requieren una sesion local loopback autenticada.",
    unlockHeading: "Desbloquear recuperacion local", unlockLead: "Autentiquese en esta maquina para revisar el alcance de reversion y ejecutar acciones.",
    unlockSessionButton: "Desbloquear sesion local", unlockTokenLabel: "Token de administracion", unlockTokenButton: "Desbloquear con token",
    actionsHeading: "Acciones de recuperacion", rollbackHeading: "Vista previa del alcance de reversion",
    rollbackLead: "Revise que archivos de estado cubre la reversion antes de aplicar cambios.",
    rollbackStoresLabel: "Almacenes de estado restaurables", rollbackExcludedLabel: "Nunca revertidos (credenciales y archivos de inicio de sesion)",
    rollbackCredentialsWarning: "Las credenciales y los archivos de inicio de sesion NO se revierten.",
    confirmLabel: "Comprendo que las credenciales y los archivos de inicio de sesion no se revierten y deseo continuar.",
    previewButton: "Actualizar vista previa", clientRestoreHeading: "Restauracion de integracion de clientes",
    clientRestoreLead: "Revise las instantaneas recientes de configuracion de clientes y restaure una operacion.",
    clientRestoreGuiSessionNotice: "La restauracion de integraciones de clientes requiere una sesion local loopback del navegador o la CLI.",
    loadClientsButton: "Cargar historial de integraciones", restorePreviewButton: "Previsualizar restauracion", restoreApplyButton: "Restaurar instantanea seleccionada",
    noRestorableClients: "No se encontraron instantaneas restaurables de integracion de clientes.",
    restartHeading: "Reinicio en modo normal", restartLead: "Drenar las solicitudes activas y reiniciar el proxy en modo normal.",
    restartButton: "Reiniciar en modo normal", confirmRequired: "Se requiere confirmacion explicita antes de ejecutar acciones de recuperacion.",
    statusLoading: "Ejecutando solicitud...", statusFailed: "La solicitud fallo.",
    restartAccepted: "Reinicio aceptado.", restoreCompleted: "Instantanea de integracion de cliente restaurada.",
    noJsNotice: "JavaScript esta desactivado. El estado y los comandos CLI siguen disponibles arriba.",
  },
};

export const RECOVERY_CSS = [
  ":root{color-scheme:light dark;--bg:#0f172a;--fg:#e2e8f0;--card:#1e293b;--border:#334155;--muted:#94a3b8;--accent:#38bdf8;--warn:#f59e0b;--ok:#22c55e;--code:#020617}",
  "@media(prefers-color-scheme:light){:root{--bg:#f8fafc;--fg:#0f172a;--card:#ffffff;--border:#cbd5e1;--muted:#475569;--accent:#0284c7;--warn:#b45309;--ok:#15803d;--code:#f1f5f9}}",
  "*{box-sizing:border-box}body{margin:0;padding:24px;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}",
  "main{max-width:780px;margin:0 auto;display:grid;gap:16px}header,section{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px 20px}",
  "h1{margin:0 0 6px;font-size:20px}h2{margin:0 0 10px;font-size:16px}h3{margin:12px 0 6px;font-size:14px}p{margin:0 0 10px;color:var(--muted)}",
  "dl{display:grid;grid-template-columns:140px 1fr;gap:6px 12px;margin:0}dt{color:var(--muted);font-weight:600}dd{margin:0}",
  ".badge{display:inline-block;padding:2px 8px;border-radius:999px;font-weight:600;font-size:12px;border:1px solid var(--border)}",
  ".badge-safe{color:var(--warn);border-color:var(--warn)}.badge-normal{color:var(--ok);border-color:var(--ok)}",
  "pre,code{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;padding:12px;border-radius:8px;background:var(--code);overflow-x:auto}",
  ".warn-box{padding:10px 12px;border-radius:8px;border:1px solid var(--warn);color:var(--warn);font-weight:600;margin:10px 0}",
  ".row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}",
  "button,select,input[type=password]{font:inherit;padding:7px 12px;border-radius:6px;border:1px solid var(--border);background:var(--code);color:var(--fg)}",
  "button{cursor:pointer}button[disabled]{opacity:.55;cursor:not-allowed}",
  ".confirm{display:flex;gap:8px;align-items:flex-start;margin:12px 0;color:var(--fg)}ul{margin:6px 0 10px;padding-left:20px}li{margin:2px 0}",
  "#recovery-output{margin-top:10px;white-space:pre-wrap;min-height:1.5em}",
].join("");

const BASE_LOCALE_MAP: Readonly<Record<string, RecoveryLocale>> = {
  en: "en", de: "de", fr: "fr", ko: "ko", zh: "zh", ru: "ru", ja: "ja", tr: "tr", vi: "vi", pt: "pt", es: "es",
};

function matchRecoveryTag(rawTag: string): RecoveryLocale | null {
  const tag = rawTag.trim().toLowerCase().replaceAll("_", "-");
  if (!tag || tag === "*") return null;
  const parts = tag.split("-");
  const primary = parts[0];
  if (!primary) return null;
  if (primary === "zh") {
    return parts.includes("hant") || parts.includes("tw") || parts.includes("hk") || parts.includes("mo")
      ? "zh-TW"
      : "zh";
  }
  return BASE_LOCALE_MAP[primary] ?? null;
}

export function resolveRecoveryLocale(acceptLanguage: string | null | undefined): RecoveryLocale {
  if (!acceptLanguage || typeof acceptLanguage !== "string") return "en";
  const candidates: Array<{ locale: RecoveryLocale; q: number; index: number }> = [];
  const tokens = acceptLanguage.split(",");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]?.trim();
    if (!token) continue;
    const segments = token.split(";");
    const tag = segments[0]?.trim() ?? "";
    let q = 1;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const part = segments[i]?.trim().toLowerCase() ?? "";
      if (!part.startsWith("q=")) continue;
      const parsed = Number(part.slice(2));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        valid = false;
        break;
      }
      q = parsed;
    }
    if (!valid || q <= 0) continue;
    const locale = matchRecoveryTag(tag);
    if (locale) candidates.push({ locale, q, index });
  }
  candidates.sort((a, b) => (b.q - a.q) || (a.index - b.index));
  return candidates[0]?.locale ?? "en";
}
