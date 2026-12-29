import type { ComponentType } from "react";

export interface SiteDashboardTab {
  value: string;
  label: string;
  Component: ComponentType;
}

export const SITE_DASHBOARD_TABS: readonly SiteDashboardTab[] = [];

export function preloadSiteTabs(_rpc: unknown) {}
