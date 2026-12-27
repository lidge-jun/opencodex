import Foundation
import MenuBarCore

/// OpenAI (Codex login) shows what is left on every menu bar surface (#10204).
enum QuotaDisplaySuite {
    private static func quotas(_ json: String) -> [QuotaReport] {
        try! JSONDecoder().decode([QuotaReport].self, from: Data(json.utf8))
    }

    private static func title(_ settings: CompanionSettings, _ json: String) -> String? {
        MenuBarTitle.render(settings: settings, today: nil, quotas: quotas(json).map { $0.normalized() })
    }

    static func run(_ t: TestRunner) {
        t.test("quota display: only OpenAI (Codex login) shows what is left") {
            t.equal(QuotaDisplay(provider: "openai"), .remaining)
            for provider in ["openai-apikey", "anthropic", "kimi", ""] {
                t.equal(QuotaDisplay(provider: provider), .used, provider)
            }
        }
        t.test("quota display: remaining starts full, shrinks with use and ends empty") {
            let cases: [(used: Double, text: String, fill: Double, severity: QuotaDisplay.Severity)] = [
                (0, "100% left", 1, .normal),
                (69.9, "31% left", 0.31, .normal),
                (70, "30% left", 0.3, .warn),
                (89.9, "11% left", 0.11, .warn),
                (90, "10% left", 0.1, .critical),
                (99.4, "1% left", 0.01, .critical),
                (99.5, "0% left", 0, .critical),
                (100, "0% left", 0, .critical),
                (125, "0% left", 0, .critical),
            ]
            for item in cases {
                t.equal(QuotaDisplay.remaining.text(used: item.used), item.text, "\(item.used) text")
                t.equal(QuotaDisplay.remaining.fill(used: item.used), item.fill, "\(item.used) fill")
                t.equal(QuotaDisplay.remaining.severity(used: item.used), item.severity, "\(item.used) severity")
            }
        }
        t.test("quota display: a missing or invalid reading is never 100% left") {
            for used in [nil, -1, Double.nan, Double.infinity] as [Double?] {
                t.equal(QuotaDisplay.remaining.text(used: used), "—")
                t.equal(QuotaDisplay.remaining.fill(used: used), 0)
                t.equal(QuotaDisplay.remaining.severity(used: used), .normal)
            }
        }
        t.test("quota display: the consumed display is unchanged") {
            t.equal(QuotaDisplay.used.text(used: 90), "90%")
            t.equal(QuotaDisplay.used.fill(used: 90), 0.9)
            t.equal(QuotaDisplay.used.fill(used: 125), 1)
            t.equal(QuotaDisplay.used.severity(used: 80), .normal)
            t.equal(QuotaDisplay.used.severity(used: 81), .warn)
        }
        t.test("menu title: the quota metric shows what is left when Codex is limiting") {
            let quota = CompanionSettings(menuBarMetric: .quota)
            t.equal(title(quota, #"[{"provider":"openai","quota":{"fiveHourPercent":0,"weeklyPercent":0}}]"#), "100% left")
            t.equal(title(quota, #"[{"provider":"openai","quota":{"fiveHourPercent":0,"weeklyPercent":90}}]"#), "10% left")
            t.equal(title(quota, #"[{"provider":"openai","quota":{"weeklyPercent":100}}]"#), "0% left")
            t.equal(title(quota, #"[{"provider":"openai","quota":{"weeklyResetAt":1900000000}}]"#), "—")
            t.equal(title(quota, #"[{"provider":"openai","quota":{"weeklyPercent":90}},{"provider":"kimi","quota":{"weeklyPercent":95}}]"#), "95%")
            t.equal(title(quota, #"[{"provider":"openai","quota":{"weeklyPercent":90}},{"provider":"kimi","quota":{"weeklyPercent":90}}]"#), "10% left", "tie")
            t.equal(title(CompanionSettings(menuBarTemplate: "{quotaPercent} used"), #"[{"provider":"openai","quota":{"weeklyPercent":90}}]"#), "90% used")
        }
        t.test("widget: rows keep the consumed percentage and carry the display") {
            let reports = quotas(#"[{"provider":"openai","quota":{"weeklyPercent":90,"weeklyResetAt":1900000000}},{"provider":"kimi","quota":{"weeklyPercent":90}}]"#)
            let rows = WidgetSnapshot.make(from: ProxySnapshot(endpoint: .default, quotas: reports)).quotas
            t.equal(rows.map(\.percent), [90, 90])
            t.equal(rows.map(\.quotaDisplay), ["remaining", nil])
            t.equal(rows.map { $0.display.text(used: $0.percent) }, ["10% left", "90%"])
            t.equal(rows.map { $0.display.fill(used: $0.percent) }, [0.1, 0.9])
            t.equal(rows.first?.resetAt, 1_900_000_000)
        }
        t.test("widget: rows without a display, or with an unknown one, read as consumed") {
            for extra in ["", #","quotaDisplay":"later""#] {
                let json = #"{"providerLabel":"OpenAI","windowLabel":"week","percent":10,"resetAt":1\#(extra)}"#
                let row = try JSONDecoder().decode(WidgetSnapshot.Quota.self, from: Data(json.utf8))
                t.equal(row.display, .used)
            }
        }
    }
}
