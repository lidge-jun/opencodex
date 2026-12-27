/**
 * Self-contained 12-locale copy for Phase 100 UI Wave 1 fixes
 * (Session Inspector confirmations, Companion reset & browser errors,
 * Debug honest error notices, and optional Codex account nickname disclosure).
 *
 * Kept separate from the per-locale catalog files (`en.ts`, `ko.ts`, ...) so
 * parallel lanes do not collide on the giant dictionaries while every supported
 * locale still gets complete, idiomatic copy.
 */
import { useCallback } from "react";
import { interpolate, useI18n, type Locale, type Vars } from "./shared";

const LOCALES_ORDER: readonly Locale[] = [
  "en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es",
];

type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

const ROWS = {
  sessionsDeleteConfirm: [
    "Delete captured session \"{title}\"? This cannot be undone.",
    "캡처된 세션 \"{title}\"을(를) 삭제할까요? 이 작업은 되돌릴 수 없어요.",
    "Aufgezeichnete Sitzung „{title}“ löschen? Dies kann nicht rückgängig gemacht werden.",
    "Supprimer la session capturée « {title} » ? Cette action est irréversible.",
    "确定删除已捕获的会话“{title}”吗？此操作无法撤销。",
    "確定要刪除已擷取的工作階段「{title}」嗎？此操作無法復原。",
    "Удалить записанную сессию «{title}»? Это действие нельзя отменить.",
    "記録されたセッション「{title}」を削除しますか？この操作は元に戻せません。",
    "Yakalanan \"{title}\" oturumu silinsin mi? Bu işlem geri alınamaz.",
    "Xóa phiên đã ghi \"{title}\"? Hành động này không thể hoàn tác.",
    "Excluir a sessão capturada \"{title}\"? Esta ação não pode ser desfeita.",
    "¿Eliminar la sesión capturada \"{title}\"? Esta acción no se puede deshacer.",
  ],
  sessionsClearAllConfirm: [
    "Clear all captured sessions? Saved prompts and timelines will be permanently removed.",
    "캡처된 세션을 모두 삭제할까요? 저장된 프롬프트와 타임라인이 영구적으로 제거돼요.",
    "Alle aufgezeichneten Sitzungen löschen? Gespeicherte Prompts und Zeitachsen werden dauerhaft entfernt.",
    "Effacer toutes les sessions capturées ? Les prompts enregistrés et les chronologies seront définitivement supprimés.",
    "确定清空所有已捕获的会话吗？已保存的提示词和时间线将被永久删除。",
    "確定要清除所有已擷取的工作階段嗎？已儲存的提示詞與時間軸將永久移除。",
    "Очистить все записанные сессии? Сохранённые промпты и хронологии будут удалены безвозвратно.",
    "記録されたすべてのセッションを削除しますか？保存されたプロンプトとタイムラインは完全に削除されます。",
    "Yakalanan tüm oturumlar temizlensin mi? Kaydedilen istemler ve zaman çizelgeleri kalıcı olarak silinir.",
    "Xóa tất cả phiên đã ghi? Các prompt và dòng thời gian đã lưu sẽ bị xóa vĩnh viễn.",
    "Limpar todas as sessões capturadas? Os prompts salvos e as linhas do tempo serão removidos permanentemente.",
    "¿Borrar todas las sesiones capturadas? Los prompts guardados y las líneas de tiempo se eliminarán de forma permanente.",
  ],
  companionResetConfirm: [
    "Reset all menu bar and widget companion settings to their defaults?",
    "메뉴 막대 및 위젯 컴패니언 설정을 모두 기본값으로 되돌릴까요?",
    "Alle Menüleisten- und Widget-Companion-Einstellungen auf die Standardwerte zurücksetzen?",
    "Réinitialiser tous les réglages du compagnon (barre des menus et widget) par défaut ?",
    "确定将所有菜单栏和小组件伴侣设置恢复为默认值吗？",
    "確定要將所有選單列與小工具小幫手設定重設為預設值嗎？",
    "Сбросить все настройки компаньона строки меню и виджета к значениям по умолчанию?",
    "メニューバーとウィジェットのコンパニオン設定をすべて既定値に戻しますか？",
    "Tüm menü çubuğu ve araç takımı eşlikçi ayarları varsayılanlara sıfırlansın mı?",
    "Đặt lại toàn bộ cài đặt ứng dụng thanh menu và tiện ích về mặc định?",
    "Restaurar todas as configurações do app da barra de menus e do widget para os padrões?",
    "¿Restablecer todos los ajustes de la barra de menús y del widget a los valores predeterminados?",
  ],
  companionOpenBrowserFailed: [
    "Couldn’t open the dashboard in your browser: {error}",
    "브라우저에서 대시보드를 열지 못했어요: {error}",
    "Das Dashboard konnte nicht im Browser geöffnet werden: {error}",
    "Impossible d’ouvrir le tableau de bord dans le navigateur : {error}",
    "无法在浏览器中打开控制台：{error}",
    "無法在瀏覽器中開啟控制台：{error}",
    "Не удалось открыть панель в браузере: {error}",
    "ブラウザーでダッシュボードを開けませんでした：{error}",
    "Pano tarayıcıda açılamadı: {error}",
    "Không thể mở bảng điều khiển trong trình duyệt: {error}",
    "Não foi possível abrir o painel no navegador: {error}",
    "No se pudo abrir el panel en el navegador: {error}",
  ],
  debugLogsFailed: [
    "Couldn’t load debug logs: {error}",
    "디버그 로그를 불러오지 못했어요: {error}",
    "Debug-Protokolle konnten nicht geladen werden: {error}",
    "Impossible de charger les journaux de débogage : {error}",
    "无法加载调试日志：{error}",
    "無法載入偵錯記錄：{error}",
    "Не удалось загрузить журналы отладки: {error}",
    "デバッグログを読み込めませんでした：{error}",
    "Hata ayıklama günlükleri yüklenemedi: {error}",
    "Không thể tải nhật ký gỡ lỗi: {error}",
    "Não foi possível carregar os logs de depuração: {error}",
    "No se pudieron cargar los registros de depuración: {error}",
  ],
  debugMutationFailed: [
    "Couldn’t update debug settings: {error}",
    "디버그 설정을 업데이트하지 못했어요: {error}",
    "Debug-Einstellungen konnten nicht aktualisiert werden: {error}",
    "Impossible de mettre à jour les paramètres de débogage : {error}",
    "无法更新调试设置：{error}",
    "無法更新偵錯設定：{error}",
    "Не удалось обновить настройки отладки: {error}",
    "デバッグ設定を更新できませんでした：{error}",
    "Hata ayıklama ayarları güncellenemedi: {error}",
    "Không thể cập nhật cài đặt gỡ lỗi: {error}",
    "Não foi possível atualizar as configurações de depuração: {error}",
    "No se pudieron actualizar los ajustes de depuración: {error}",
  ],
  codexCustomNicknameToggle: [
    "Custom account nickname (optional)",
    "사용자 지정 계정 별칭 (선택 사항)",
    "Benutzerdefinierter Kontoname (optional)",
    "Nom personnalisé du compte (facultatif)",
    "自定义账号别名（可选）",
    "自訂帳號別稱（選填）",
    "Своё имя аккаунта (необязательно)",
    "カスタムアカウント名（任意）",
    "Özel hesap takma adı (isteğe bağlı)",
    "Tên gợi nhớ tài khoản tùy chỉnh (không bắt buộc)",
    "Apelido personalizado da conta (opcional)",
    "Apodo personalizado de la cuenta (opcional)",
  ],
  codexCustomNicknameHint: [
    "Leave blank to name the account automatically from your ChatGPT sign-in.",
    "비워 두면 ChatGPT 로그인 정보로 계정 이름이 자동으로 생성돼요.",
    "Leer lassen, um das Konto automatisch anhand Ihrer ChatGPT-Anmeldung zu benennen.",
    "Laissez vide pour nommer automatiquement le compte à partir de votre connexion ChatGPT.",
    "留空则会根据你的 ChatGPT 登录信息自动命名账号。",
    "留空則會依據你的 ChatGPT 登入資訊自動命名帳號。",
    "Оставьте пустым, чтобы имя аккаунта было создано автоматически по данным входа ChatGPT.",
    "空欄のままにすると、ChatGPT のログイン情報からアカウント名が自動的に設定されます。",
    "Hesabın ChatGPT oturumunuzdan otomatik adlandırılması için boş bırakın.",
    "Để trống để tự động đặt tên tài khoản theo thông tin đăng nhập ChatGPT của bạn.",
    "Deixe em branco para nomear a conta automaticamente a partir do seu login no ChatGPT.",
    "Déjalo vacío para nombrar la cuenta automáticamente a partir de tu inicio de sesión de ChatGPT.",
  ],
} as const satisfies Record<string, Row>;

export type UiShellFixesCopyKey = keyof typeof ROWS;

export const UI_SHELL_FIXES_COPY_KEYS = Object.keys(ROWS) as UiShellFixesCopyKey[];

export function uiShellFixesCopy(locale: Locale, key: UiShellFixesCopyKey, vars?: Vars): string {
  const index = LOCALES_ORDER.indexOf(locale);
  const row = ROWS[key];
  const raw = row[index >= 0 ? index : 0]!;
  return interpolate(raw, vars);
}

export function useUiShellFixesCopy(): (key: UiShellFixesCopyKey, vars?: Vars) => string {
  const { locale } = useI18n();
  return useCallback(
    (key: UiShellFixesCopyKey, vars?: Vars) => uiShellFixesCopy(locale, key, vars),
    [locale],
  );
}
