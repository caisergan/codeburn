import SwiftUI

enum AntigravityAccountMenuFormat {
    static func menuItemTitle(for option: AppStore.AntigravityAccountMenuOption) -> String {
        let status = option.isLegacy
            ? L("Archive")
            : (option.isActive ? L("Active") : L("Cached"))
        var parts = [option.displayName, status]
        if let plan = option.plan, !plan.isEmpty {
            parts.append(plan)
        }
        return parts.joined(separator: " · ")
    }
}

/// Boxed `ACCOUNT` dropdown row rendered at the top of Antigravity › Plan's
/// Sessions | Weeks section (immediately above `QUOTA GROUP`). Purely read-only
/// inspection inside CodeBurn — never modifies Antigravity's sign-in.
struct AntigravityAccountDropdownRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.colorScheme) private var colorScheme

    private var options: [AppStore.AntigravityAccountMenuOption] {
        store.antigravityAccountMenuOptions
    }

    private var nonLegacyOptions: [AppStore.AntigravityAccountMenuOption] {
        options.filter { !$0.isLegacy }
    }

    private var legacyOption: AppStore.AntigravityAccountMenuOption? {
        options.first(where: \.isLegacy)
    }

    private var selectedOption: AppStore.AntigravityAccountMenuOption? {
        if let viewed = store.effectiveAntigravityPlanAccountId,
           let match = options.first(where: { $0.id == viewed }) {
            return match
        }
        return options.first
    }

    private var isInactive: Bool {
        guard let selectedOption else { return store.isViewingInactiveAntigravityAccount }
        return !selectedOption.isActive
    }

    private var dotColor: Color {
        guard let selectedOption else { return Color.secondary }
        if selectedOption.isActive { return Theme.semanticSuccess }
        if selectedOption.isLegacy { return Color.secondary }
        return Theme.semanticWarning
    }

    private var warningForeground: Color {
        let scheme: QuotaWarningPalette.Scheme = colorScheme == .dark ? .dark : .light
        let rgb = QuotaWarningPalette.foreground(.warning, scheme)
        return Color(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue)
    }

    private var statusBadge: (text: String, foreground: Color, fill: Color)? {
        guard let selectedOption else { return nil }
        if selectedOption.isActive {
            return (L("Active"), Theme.semanticSuccess, Theme.semanticSuccess.opacity(0.16))
        }
        if selectedOption.isLegacy {
            return (L("Archive"), Color.secondary, Color.secondary.opacity(0.14))
        }
        return (L("Past"), warningForeground, Theme.semanticWarning.opacity(0.18))
    }

    var body: some View {
        if !options.isEmpty {
            let selectedId = selectedOption?.id
            HStack(alignment: .center, spacing: 6) {
                Text(caps(L("Account")))
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(.tertiary)
                    .fixedSize()
                Spacer(minLength: 6)
                Menu {
                    Section(L("Accounts (view only)")) {
                        ForEach(nonLegacyOptions) { option in
                            Button {
                                store.switchTo(antigravityAccountId: option.id)
                            } label: {
                                HStack {
                                    if option.id == selectedId {
                                        Image(systemName: "checkmark")
                                    }
                                    Text(AntigravityAccountMenuFormat.menuItemTitle(for: option))
                                }
                            }
                        }
                    }
                    if let legacy = legacyOption {
                        Divider()
                        Button {
                            store.switchTo(antigravityAccountId: legacy.id)
                        } label: {
                            HStack {
                                if legacy.id == selectedId {
                                    Image(systemName: "checkmark")
                                }
                                Text(AntigravityAccountMenuFormat.menuItemTitle(for: legacy))
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 6, height: 6)
                        Text(selectedOption?.displayName ?? L("Antigravity"))
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let badge = statusBadge {
                            Text(badge.text)
                                .font(.system(size: 9, weight: .semibold))
                                .fixedSize()
                                .foregroundStyle(badge.foreground)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(
                                    Capsule()
                                        .fill(badge.fill)
                                )
                        }
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(isInactive ? Theme.semanticWarning.opacity(0.10) : Color.secondary.opacity(0.08))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(
                                isInactive ? Theme.semanticWarning.opacity(0.40) : Color.primary.opacity(0.12),
                                lineWidth: 0.5
                            )
                    )
                    .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .accessibilityLabel(L("Antigravity account"))
            }
        }
    }
}

/// Antigravity › Plan: the Sessions | Weeks section Claude has, for one quota
/// group at a time. The models of a group share a 5-hour and a weekly limit, so
/// each group has its own sessions and weeks; a switch picks the group when
/// more than one has been used.
struct AntigravitySessionsPlanSection: View {
    @Environment(AppStore.self) private var store
    let report: AntigravityLimitsReport?
    /// Each group's 7-day "on pace" projection in percent, keyed by group id.
    var weekPaces: [String: Double] = [:]
    /// The group picked by hand; nil follows the one in use.
    @State private var picked: String?

    private struct GroupOption: Hashable {
        let id: String
        let shortName: String
    }

    var body: some View {
        let hasAccounts = !store.antigravityAccountMenuOptions.isEmpty
        if hasAccounts || report != nil || store.isAntigravityLimitsLoading {
            VStack(alignment: .leading, spacing: 8) {
                if hasAccounts {
                    AntigravityAccountDropdownRow()
                }
                if let report {
                    let groups = report.shownGroups
                    let selectedID = picked.flatMap { id in groups.contains { $0.id == id } ? id : nil }
                        ?? report.defaultGroupID
                        ?? groups.first?.id
                    if let group = groups.first(where: { $0.id == selectedID }) {
                        if groups.count > 1 {
                            HStack(alignment: .center, spacing: 6) {
                                Text(caps(L("Quota group")))
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(.tertiary)
                                Spacer(minLength: 6)
                                ClaudeSegmented(
                                    options: groups.map { GroupOption(id: $0.id, shortName: $0.shortName) },
                                    label: \.shortName,
                                    selection: Binding(
                                        get: { GroupOption(id: group.id, shortName: group.shortName) },
                                        set: { picked = $0.id }
                                    ),
                                    mini: true
                                )
                            }
                        } else {
                            Text(caps(group.name))
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundStyle(.tertiary)
                        }
                        ClaudeSessionsPlanSection(report: group.report, weekPace: weekPaces[group.id])
                            .environment(\.limitsProvider, .antigravity)
                            // A fresh list per account and group: an open row belongs to one.
                            .id("\(store.effectiveAntigravityPlanAccountId ?? "")|\(group.id)")
                    } else {
                        Text(L("No Antigravity sessions in the last seven days"))
                            .font(.system(size: 10.5))
                            .foregroundStyle(.tertiary)
                            .padding(.vertical, 6)
                    }
                } else if store.isAntigravityLimitsLoading {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                            .scaleEffect(0.75)
                        Text(L("Loading sessions…"))
                            .font(.system(size: 10.5))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 6)
                }
            }
        }
    }
}
