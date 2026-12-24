import type { ExperimentalBadge, ExperimentalSidebarNavigationItem as Item } from "@get-bb/plugin-sdk/app";

export function railItems(items: readonly Item[]) {
  const panels = items.filter(item => item.action.kind !== "new-thread");
  const visible = panels.filter(item => item.isVisible);
  const hidden = panels.filter(item => !item.isVisible);
  const labels = hidden.flatMap(item => item.badge ? [`${item.label}: ${item.badge.label}`] : []);
  const tones = hidden.flatMap(item => item.badge ? [item.badge.tone ?? "neutral"] : []);
  const tone = (["critical", "warning", "neutral"] as const).find(value => tones.includes(value));
  return { visible, hidden, more: ["More", ...labels].join(", "), tone };
}

export function badgeValue(badge: ExperimentalBadge, inMenu: boolean) {
  if (badge.count === undefined) return inMenu ? badge.text : undefined;
  const limit = inMenu ? 99 : 9;
  return badge.count > limit ? `${limit}+` : String(badge.count);
}
