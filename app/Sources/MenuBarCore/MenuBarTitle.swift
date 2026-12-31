import Foundation

public enum MenuBarTitle {
    public static func render(
        settings: CompanionSettings,
        today: UsageReport?,
        quotas: [NormalizedQuota]
    ) -> String? {
        let summary = today?.filteredSummary(settings)
        let quotas = quotas.filter { !settings.hiddenProviders.contains($0.provider) }
        // The most-used provider, in report order on a tie, as desktop/src-tauri/src/tray.rs picks it.
        let limiting = quotas.reduce(nil as NormalizedQuota?) { best, quota in
            guard let percent = quota.percent else { return best }
            return percent > (best?.percent ?? -.infinity) ? quota : best
        }
        let values: [String: String] = [
            "requests": Format.count(summary?.requests),
            "totalTokens": Format.tokens(summary?.totalTokens),
            "inputTokens": Format.tokens(summary?.inputTokens),
            "outputTokens": Format.tokens(summary?.outputTokens),
            "costUsd": Format.cost(summary?.estimatedCostUsd),
            // A template writes its own words around this number, so it stays the consumed share.
            "quotaPercent": Format.percent(limiting?.percent),
        ]
        let rendered: String
        if let template = settings.menuBarTemplate?.trimmingCharacters(in: .whitespacesAndNewlines),
           !template.isEmpty {
            rendered = values.reduce(template) { text, item in
                text.replacingOccurrences(of: "{\(item.key)}", with: item.value)
            }
        } else {
            switch settings.menuBarMetric {
            case .requests: rendered = Format.count(summary?.requests)
            case .tokens: rendered = Format.tokens(summary?.totalTokens)
            case .cost: rendered = Format.cost(summary?.estimatedCostUsd)
            case .quota: rendered = limiting?.display.text(used: limiting?.percent) ?? Format.unknown
            case .none: return nil
            }
        }
        let text = rendered.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if text.count <= 24 { return text }
        return String(text.prefix(23)) + "…"
    }
}
