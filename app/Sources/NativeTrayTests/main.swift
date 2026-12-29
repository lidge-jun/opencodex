import AppKit
import Foundation
import NativeTray

var assertions = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    assertions += 1
    if !condition() { fatalError(message) }
}

let settings: [String: Any] = [
    "showToday": true, "show30Days": true, "showChart": true,
    "showModels": true, "showAccounts": true, "showCost": true, "chartStyle": "line",
]
func decode(_ changes: [String: Any] = [:]) throws -> NativeTraySnapshot {
    var value: [String: Any] = [
        "schemaVersion": 1, "refreshing": false, "errors": [], "settings": settings,
        "models": [], "providers": [],
    ]
    value.merge(changes) { _, new in new }
    return try NativeTraySnapshot.decode(JSONSerialization.data(withJSONObject: value))
}

let empty = try decode()
check(empty.today == nil && empty.month == nil, "Missing totals must remain unknown")
check(NativeTrayFormat.tokens(nil) == "—", "Missing must not render zero")
check(NativeTrayFormat.tokens(0) == "0", "Measured zero must render zero")
check(NativeTrayFormat.tokens(10_000_000) == "10M", "Whole-number trailing zeros must survive")
check(NativeTrayFormat.number(-1) == nil, "Negative measurements rejected")
check(NativeTrayFormat.number(.infinity) == nil, "Infinite measurements rejected")
check(NativeTrayFormat.number(.nan) == nil, "NaN measurements rejected")

let unmeasured = try decode(["today": [
    "requests": 3, "measuredRequests": 0, "pricedRequests": 0,
    "totalTokens": 0, "inputTokens": 0, "outputTokens": 0, "estimatedCostUsd": 0,
]])
check(unmeasured.today?.tokens == nil, "Unmeasured nonempty requests are not zero tokens")
check(unmeasured.today?.input == nil && unmeasured.today?.output == nil, "Unmeasured input/output stay unknown")
check(unmeasured.today?.cost == nil, "Unpriced nonempty requests are not free")
check(unmeasured.today?.coverage == 0, "Coverage remains an honest zero")
check(unmeasured.today?.costIncomplete == true, "Unpriced requests carry partial-cost disclosure")
let measured = try decode(["today": [
    "requests": 4, "measuredRequests": 3, "pricedRequests": 4,
    "totalTokens": 120, "inputTokens": 100, "outputTokens": 20,
    "cachedInputTokens": 75, "estimatedCostUsd": 0,
]])
check(measured.today?.tokens == 120 && measured.today?.cost == 0, "Measured/free data retained")
check(measured.today?.coverage == 75 && measured.today?.cachedPercent == 75, "Coverage and cache ratio calculated")

let account: [String: Any] = ["id": "account-a", "label": "한글 계정", "active": true,
    "unavailable": false, "windows": [["id": "weekly", "label": "Weekly", "percent": 125, "resetAt": 1_900_000_000_000]]]
let quotasOnly = try decode(["errors": ["Usage unavailable"], "providers": [
    ["id": "provider-a", "label": "Provider A", "unavailable": false, "accounts": [account]],
]])
let window = quotasOnly.providers[0].accounts[0].windows[0]
check(quotasOnly.today == nil && quotasOnly.providers.count == 1, "Usage failure cannot hide successful quotas")
check(quotasOnly.providers[0].accounts[0].label == "한글 계정", "Unicode label survives the wire")
check(window.value == 125 && window.fill() == 1, "Clamp fill, preserve displayed over-limit percent")
check(window.resetDate == Date(timeIntervalSince1970: 1_900_000_000), "Millisecond reset normalized")
check(NativeTrayFormat.date(1_900_000_000) == window.resetDate, "Second and millisecond reset agree")
check(NativeTrayFormat.date(0) == nil && NativeTrayFormat.date(1e300) == nil, "Invalid reset times are unavailable")
let now = Date(timeIntervalSince1970: 1_900_000_000)
check(NativeTrayFormat.reset(1_900_000_061, now: now) == "2m", "Reset duration rounds up")
check(NativeTrayFormat.reset(1_899_999_999, now: now) == "—", "Expired reset is not a future promise")

do { _ = try decode(["schemaVersion": 2]); fatalError("Unknown schema was accepted") }
catch NativeTrayDecodeError.unsupportedSchema { assertions += 1 }
do { _ = try decode(["providers": "bad"]); fatalError("Malformed roster was accepted") }
catch is DecodingError { assertions += 1 }

let many = try decode(["providers": (0..<80).map { index in
    ["id": "provider-\(index)", "label": "Provider \(index)", "unavailable": false, "accounts": [account]] as [String: Any]
}])
check(many.providers.count == 80, "Long roster must not be truncated to fit the popup")
check(Set(many.providers.map(\.id)).count == 80, "Provider identities disambiguate equal account ids")

// Provider marks: one representative file per paint mode, decoded by the view's own decoder.
let icons = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("gui/public/provider-icons")
for file in ["openai.svg", "grok.svg", "zai.svg", "nebius.svg"] {
    let svg = try String(contentsOf: icons.appendingPathComponent(file), encoding: .utf8)
    let image = NativeTrayIcon.image(svg: svg)
    check(image != nil && image!.size.width > 0 && image!.size.height > 0, "\(file) must decode to a visible mark")
}
check(NativeTrayIcon.image(svg: "not an image") == nil, "Unreadable mark data is no mark")
let marked = try decode(["providers": [["id": "openai", "label": "OpenAI", "unavailable": false, "accounts": [],
    "iconSvg": "<svg/>", "iconPaint": "mask"]]])
check(marked.providers[0].iconPaint == "mask" && marked.providers[0].iconSvg == "<svg/>", "Mark fields decode")
check(quotasOnly.providers[0].iconSvg == nil, "Providers without a mark still decode")

// Quota bars use the dashboard's severity thresholds and keep a spoken value.
check(NativeTrayFormat.severity(69.9) == .normal && NativeTrayFormat.severity(70) == .warn, "Warn at 70%")
check(NativeTrayFormat.severity(90) == .critical && NativeTrayFormat.severity(125) == .critical, "Critical at 90%")
check(NativeTrayFormat.severity(nil) == .normal, "Unknown is not a severity")
check(NativeTrayFormat.percentDescription(125) == "125 percent", "Over-limit value is spoken as reported")
check(NativeTrayFormat.percentDescription(nil) == "Unavailable", "Missing value is spoken as unavailable")
// Labels floor like the dashboard so the number never crosses a threshold the color has not.
check(NativeTrayFormat.percentText(69.9) == "69%" && NativeTrayFormat.severity(69.9) == .normal, "69.9% reads 69% on green")
check(NativeTrayFormat.percentText(89.9) == "89%" && NativeTrayFormat.severity(89.9) == .warn, "89.9% reads 89% on orange")
check(NativeTrayFormat.percentDescription(89.9) == "89 percent", "Spoken value floors too")
check(NativeTrayFormat.percentText(nil) == "—", "Missing value renders a dash")
check(NativeTrayFormat.percentText(1e20) == "—", "Oversized percent cannot trap visible formatting")
check(NativeTrayFormat.percentDescription(1e20) == "Unavailable", "Oversized percent cannot trap spoken formatting")
let largestSafePercent = Double(Int.max).nextDown
check(NativeTrayFormat.percentText(largestSafePercent) == "\(Int(largestSafePercent))%", "Largest representable percent remains visible")
check(NativeTrayFormat.percentDescription(largestSafePercent) == "\(Int(largestSafePercent)) percent", "Largest representable percent remains spoken")
check(NativeTrayFormat.percentText(Double(Int.max)) == "—", "Rounded Int upper bound is unavailable visibly")
check(NativeTrayFormat.percentDescription(Double(Int.max)) == "Unavailable", "Rounded Int upper bound is unavailable when spoken")

// OpenAI (Codex login) shows what is left: the bar starts full and shrinks, and the color still
// comes from the consumed share.
func codexWindow(_ percent: Any) throws -> (NativeTrayProvider, NativeTrayProvider.Window) {
    let row: [String: Any] = ["id": "a", "label": "a", "active": true, "unavailable": false,
        "windows": [["id": "weekly:0", "label": "Weekly limit", "percent": percent, "resetAt": 1_900_000_000]]]
    let provider = try decode(["providers": [["id": "openai", "label": "OpenAI (Codex login)", "unavailable": false,
        "quotaDisplay": "remaining", "accounts": [row]]]]).providers[0]
    return (provider, provider.accounts[0].windows[0])
}
for (used, text, fill, severity) in [
    (0.0, "100% left", 1.0, NativeTraySeverity.normal), (69.9, "31% left", 0.31, .normal), (70, "30% left", 0.3, .warn),
    (90, "10% left", 0.1, .critical), (99.5, "0% left", 0, .critical), (100, "0% left", 0, .critical), (125, "0% left", 0, .critical),
] {
    let (provider, left) = try codexWindow(used)
    check(provider.display == .remaining, "Codex rows select the remaining display")
    check(NativeTrayFormat.percentText(left.value, display: provider.display) == text, "\(used)% used reads \(text)")
    check(left.fill(provider.display) == fill, "\(used)% used fills \(fill) of the bar")
    check(NativeTrayFormat.severity(left.value) == severity, "\(used)% used keeps its severity on the short bar")
    check(left.resetDate == Date(timeIntervalSince1970: 1_900_000_000), "The reset time stays separate from the bar")
}
check(NativeTrayFormat.percentDescription(90, display: .remaining) == "10 percent left", "Remaining share is spoken as left")
let (absentProvider, absent) = try codexWindow(NSNull())
check(NativeTrayFormat.percentText(absent.value, display: absentProvider.display) == "—" && absent.fill(absentProvider.display) == 0,
      "A missing reading is never 100% left")
check(NativeTrayFormat.percentDescription(absent.value, display: .remaining) == "Unavailable", "A missing remaining share is spoken as unavailable")
check(quotasOnly.providers[0].display == .used, "Providers without a display keep the consumed share")
let anthropicLeft = try decode(["providers": [["id": "anthropic", "label": "Anthropic Claude", "unavailable": false,
    "quotaDisplay": "remaining", "accounts": [["id": "a", "label": "a", "active": true, "unavailable": false,
        "windows": [["id": "5h:0", "label": "5-hour limit", "percent": 75.9, "resetAt": 1_900_000_000]]]]]]]).providers[0]
check(anthropicLeft.display == .remaining && NativeTrayFormat.percentText(anthropicLeft.accounts[0].windows[0].value, display: anthropicLeft.display) == "25% left",
      "Non-OpenAI providers with remaining display show percent left")
let laterDisplay = try decode(["providers": [["id": "p", "label": "P", "unavailable": false, "accounts": [], "quotaDisplay": "later"]]])
check(laterDisplay.providers[0].display == .used, "An unknown display reads as consumed")

// Account switching: only names cross to the host, and only for rows the runtime would accept.
func switchRow(_ id: String, _ fields: [String: Any]) -> [String: Any] {
    var row: [String: Any] = ["id": "\(id):0", "label": id, "active": false, "unavailable": false, "windows": []]
    row.merge(fields) { _, new in new }
    return row
}
let switching = try decode(["providers": [
    ["id": "openai", "label": "OpenAI", "unavailable": false, "switchable": true, "accounts": [
        switchRow("__main__", ["accountId": "__main__", "switchState": "blocked", "blockedReason": "mainHardLock"]),
        switchRow("pool-a", ["accountId": "pool-a", "switchState": "active", "active": true]),
        switchRow("pool-b", ["accountId": "pool-b", "switchState": "available", "exhausted": true]),
        switchRow("pool-c", ["accountId": "pool-c", "switchState": "blocked", "blockedReason": "paused"]),
    ]],
    ["id": "legacy", "label": "Older host", "unavailable": false, "accounts": [switchRow("k", [:])]],
]])
let openai = switching.providers[0]
check(NativeTraySwitch.request(provider: openai, account: openai.accounts[0]) == nil, "A hard-locked main account is not offered")
check(NativeTraySwitch.request(provider: openai, account: openai.accounts[1]) == nil, "The active account is not offered")
let exhaustedPick = NativeTraySwitch.request(provider: openai, account: openai.accounts[2])
check(exhaustedPick?.provider == "openai" && exhaustedPick?.accountId == "pool-b", "An exhausted pool account stays switchable, by raw id")
check(openai.accounts[2].exhausted == true, "Exhaustion decodes for the warning")
check(NativeTraySwitch.request(provider: openai, account: openai.accounts[3]) == nil, "A paused account is not offered")
let legacy = switching.providers[1]
check(legacy.switchable == nil && NativeTraySwitch.request(provider: legacy, account: legacy.accounts[0]) == nil,
      "Snapshots from older hosts decode and offer no switch")
// A pending switch ends on the host's failure marker or a finished refresh showing the row active.
check(NativeTraySwitch.settles(snapshot: switching, pendingRow: "pool-a:0"), "A finished refresh with the row active settles")
check(!NativeTraySwitch.settles(snapshot: switching, pendingRow: "pool-b:0"), "Another row being active does not settle")
let refreshingSwitch = try decode(["refreshing": true, "providers": [["id": "openai", "label": "OpenAI", "unavailable": false,
    "switchable": true, "accounts": [switchRow("pool-b", ["accountId": "pool-b", "active": true, "switchState": "active"])]]]])
check(!NativeTraySwitch.settles(snapshot: refreshingSwitch, pendingRow: "pool-b:0"), "An in-flight refresh does not settle")
let unrelatedError = try decode(["errors": ["Usage unavailable"], "providers": []])
check(!NativeTraySwitch.settles(snapshot: unrelatedError, pendingRow: "pool-b:0"), "An unrelated error does not settle")
let failedSwitch = try decode(["errors": ["The runtime refused that account right now."], "switchFailed": true, "refreshing": false, "providers": []])
check(NativeTraySwitch.settles(snapshot: failedSwitch, pendingRow: "pool-b:0"), "The host's failure marker settles at once")

// Toggle policy and hit testing: ensure status bar icon toggle collapses rather than loops reopen
let testNow = Date()
check(
    NativeTrayTogglePolicy.evaluate(toggle: false, isVisible: true, unconsumedButtonMouseDown: false, lastDismissedAt: nil, now: testNow) == .present,
    "Show action without toggle always presents even when visible"
)
check(
    NativeTrayTogglePolicy.evaluate(toggle: true, isVisible: true, unconsumedButtonMouseDown: false, lastDismissedAt: nil, now: testNow) == .dismiss,
    "Toggle when panel is visible dismisses the panel"
)
check(
    NativeTrayTogglePolicy.evaluate(
        toggle: true,
        isVisible: false,
        unconsumedButtonMouseDown: true,
        lastDismissedAt: testNow.addingTimeInterval(-0.1),
        now: testNow
    ) == .ignoreRecentDismissal,
    "Toggle right after status-button mouse-down dismissal stays dismissed"
)
check(
    NativeTrayTogglePolicy.evaluate(
        toggle: true,
        isVisible: false,
        unconsumedButtonMouseDown: true,
        lastDismissedAt: testNow.addingTimeInterval(-0.5),
        now: testNow
    ) == .present,
    "Toggle after grace period presents the panel"
)
check(
    NativeTrayTogglePolicy.evaluate(
        toggle: true,
        isVisible: false,
        unconsumedButtonMouseDown: false,
        lastDismissedAt: testNow.addingTimeInterval(-0.1),
        now: testNow
    ) == .present,
    "Toggle after dismissal without button mouse-down presents the panel"
)

let buttonRect = NSRect(x: 100, y: 100, width: 30, height: 22)
check(NativeTrayHitTest.isNearButton(buttonFrame: buttonRect, point: NSPoint(x: 110, y: 110)), "Inside button frame hits")
check(NativeTrayHitTest.isNearButton(buttonFrame: buttonRect, point: NSPoint(x: 98, y: 100)), "Within button margin hits")
check(!NativeTrayHitTest.isNearButton(buttonFrame: buttonRect, point: NSPoint(x: 50, y: 50)), "Outside button frame misses")

// A global monitor's press keeps the position it happened at, wherever the pointer is now.
let pressPoint = NSPoint(x: NSEvent.mouseLocation.x + 400, y: NSEvent.mouseLocation.y + 300)
let windowlessPress = NSEvent.mouseEvent(
    with: .leftMouseDown, location: pressPoint, modifierFlags: [], timestamp: 0,
    windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
check(MainActor.assumeIsolated { NativeTrayHitTest.screenLocation(of: windowlessPress) } == pressPoint,
      "A windowless press is hit-tested where it happened, not at the live pointer")

// Button-press sequences, in the order AppKit and Tauri deliver them.
var press = NativeTrayButtonPress()
press.record(at: testNow)
check(press.toggle(isVisible: true, now: testNow.addingTimeInterval(0.05)) == .dismiss,
      "A press on the icon followed by its toggle closes the open panel")
check(press.toggle(isVisible: false, now: testNow.addingTimeInterval(0.1)) == .present,
      "That toggle consumed the press, so the next click on the icon opens the panel")

press = NativeTrayButtonPress()
press.record(at: testNow)
press.clear()
check(press.toggle(isVisible: false, now: testNow.addingTimeInterval(0.1)) == .present,
      "An outside or right click dismissal forgets an earlier press, so a quick click reopens")

press = NativeTrayButtonPress()
press.record(at: testNow)
check(press.toggle(isVisible: false, now: testNow.addingTimeInterval(0.1)) == .ignoreRecentDismissal,
      "A panel hidden between the icon's press and its toggle stays closed")
check(press.toggle(isVisible: false, now: testNow.addingTimeInterval(0.15)) == .present,
      "Only one toggle is absorbed per press")

press = NativeTrayButtonPress()
press.record(at: testNow)
check(press.toggle(isVisible: false, now: testNow.addingTimeInterval(1)) == .present,
      "An expired press does not suppress a later click")

// Usage chart X axis: time labels hang below the zero baseline instead of straddling it,
// so zero-value series and ticks never draw through "10:00 PM".
check(NativeTrayChartAxis.xLabelAnchor == .top && NativeTrayChartAxis.xLabelAnchor.y == 0,
      "X-axis labels anchor at their top edge, below the plot's zero baseline")
check(NativeTrayChartAxis.xTickLength > 0, "X-axis ticks have a positive fixed length")
check(NativeTrayChartAxis.xLabelVerticalSpacing > NativeTrayChartAxis.xTickLength,
      "X-axis labels sit clear of the tick ends")

print("PASS: \(assertions) native tray contract/formatting assertions")
