import Foundation

/// Which share of a quota window a menu bar surface shows.
///
/// OpenAI (Codex login) shows what is left, as Codex itself does: 0% used is a full bar reading
/// "100% left", and 90% used is a one-tenth bar reading "10% left". Every other provider shows the
/// consumed share. Reports keep carrying consumed percentages, and both the limiting window and
/// its severity are always judged on those, so the display never changes which window is shown.
public enum QuotaDisplay: String, Equatable, Sendable {
    case used, remaining

    public enum Severity: Equatable, Sendable { case normal, warn, critical }

    public init(provider: String) {
        self = provider == "openai" ? .remaining : .used
    }

    /// Display-only exhaustion cutoff shared with the dashboard, which reads 99.5% as used up.
    static let exhaustedPercent = 99.5

    private static func measured(_ used: Double?) -> Double? {
        guard let used, used.isFinite, used >= 0 else { return nil }
        return used
    }

    /// Whole percent left, or nil for an absent reading: a missing value is never "100% left".
    /// The consumed share is floored first, so the number stays on the same side of a warning
    /// threshold as the color.
    public static func percentLeft(used: Double?) -> Int? {
        guard let used = measured(used) else { return nil }
        return used >= exhaustedPercent ? 0 : 100 - Int(used.rounded(.down))
    }

    /// Bar fill from 0 to 1.
    public func fill(used: Double?) -> Double {
        switch self {
        case .used: return min(100, Self.measured(used) ?? 0) / 100
        case .remaining: return Double(Self.percentLeft(used: used) ?? 0) / 100
        }
    }

    /// "10% left" in the remaining display, the bare consumed percentage otherwise.
    public func text(used: Double?) -> String {
        switch self {
        case .used: return Format.percent(used)
        case .remaining: return Self.percentLeft(used: used).map { "\($0)% left" } ?? Format.unknown
        }
    }

    /// The remaining display uses the dashboard's cutoffs (70% and 90% used); the consumed display
    /// keeps the widget's single step above 80%.
    public func severity(used: Double?) -> Severity {
        guard let used = Self.measured(used) else { return .normal }
        switch self {
        case .used: return used > 80 ? .warn : .normal
        case .remaining: return used >= 90 ? .critical : used >= 70 ? .warn : .normal
        }
    }
}
