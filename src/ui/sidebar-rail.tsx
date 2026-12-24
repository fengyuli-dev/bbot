import { forwardRef, type ComponentPropsWithoutRef } from "react";
import * as Context from "@radix-ui/react-context-menu";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  type ExperimentalBadge,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import { usePortalScopeProps } from "../../lib/portal-scope";
import { cn } from "../../lib/utils";
import { badgeValue, railItems } from "./rail-items";

const menu = "z-50 max-h-[var(--radix-popper-available-height)] overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md";
const row = "flex cursor-default items-center gap-2 rounded-sm px-2 py-[5px] text-xs outline-none data-[highlighted]:bg-state-hover data-[disabled]:opacity-50 [&_[data-icon-root]]:size-4 max-md:pointer-coarse:min-h-9";
const separator = "-mx-1 my-1 h-px bg-muted";

function Badge({ badge, inMenu = false }: { badge: ExperimentalBadge; inMenu?: boolean }) {
  const value = badgeValue(badge, inMenu);
  const color = {
    critical: "bg-destructive text-destructive-foreground",
    warning: "bg-attention text-attention-foreground",
    neutral: "bg-muted-foreground text-background",
  }[badge.tone ?? "neutral"];
  return (
    <span aria-hidden="true" className={cn("pointer-events-none flex shrink-0 rounded-full",
      inMenu ? "ml-auto" : "absolute top-0 right-0 bg-surface-recessed p-[1.5px]")}>
      <span className={cn("flex items-center justify-center rounded-full text-2xs leading-none font-semibold tabular-nums",
        color, value ? (inMenu ? "h-4 min-w-4 px-1.5" : "h-3.5 min-w-3.5 px-1") : "size-2")}>{value}</span>
    </span>
  );
}

const RailButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<typeof Button> & { label: string }>(
  function RailButton({ label, ...props }, ref) {
    const scope = usePortalScopeProps();
    return (
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <Button ref={ref} type="button" variant="ghost" size="icon" aria-label={label}
            className="relative size-[36px] shrink-0 p-0 text-muted-foreground hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring aria-[current=page]:bg-state-active aria-[current=page]:text-sidebar-foreground aria-busy:opacity-60 [&_[data-icon-root]]:size-[calc(var(--bb-sidebar-control-icon-size)+2px)]"
            {...props} />
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content {...scope} side="right" sideOffset={4}
            className="z-50 max-w-80 rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground">
            {label}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    );
  },
);

function modified(event: { ctrlKey: boolean; metaKey: boolean }) {
  return event.ctrlKey || event.metaKey;
}

function itemProps(item: Item) {
  const name = item.badge ? `${item.label}, ${item.badge.label}` : item.label;
  return {
    "aria-label": item.shortcut ? `${name} (${item.shortcut.label})` : name,
    "aria-keyshortcuts": item.shortcut?.ariaKeyShortcuts,
    "aria-busy": item.isLoading || undefined,
    disabled: item.isDisabled,
  };
}

function Destination({ item }: { item: Item }) {
  const { actions, activeItemId } = useNavigation();
  const split = useSplit(item.id);
  const scope = usePortalScopeProps();
  const plugin = item.pluginId !== null;
  const props = itemProps(item);
  return (
    <Context.Root>
      <Context.Trigger asChild>
        <span className="flex shrink-0" data-nav-rail-item={item.id}>
          <RailButton label={props["aria-label"]} {...props} {...split.splitProps}
            aria-current={activeItemId === item.id ? "page" : undefined}
            onClick={event => actions.activate(item.id, { target: modified(event) ? "split" : "current" })}>
            <NavigationIcon icon={item.icon} />
            {item.badge && <Badge badge={item.badge} />}
          </RailButton>
        </span>
      </Context.Trigger>
      <Context.Portal>
        <Context.Content {...scope} className={menu} aria-label={`${item.label}${plugin ? " panel" : ""} options`}>
          {plugin && <>
            {split.isAvailable && <Context.Item className={row} onSelect={() => actions.activate(item.id, { target: "split" })}>
              <Icon aria-hidden="true" name="Columns2" />Open in split
            </Context.Item>}
            <Context.Item className={row} onSelect={() => actions.openDetails(item.id)}>
              <Icon aria-hidden="true" name="Info" />View details
            </Context.Item>
            <Context.Separator className={separator} />
          </>}
          <Context.Item className={row} onSelect={() => actions.setVisible(item.id, false)}>
            <Icon aria-hidden="true" name="EyeOff" />Hide from rail
          </Context.Item>
          <Context.Item className={row} onSelect={() => actions.openCustomize()}>
            <Icon aria-hidden="true" name="SlidersHorizontal" />Customize navigation
          </Context.Item>
          {plugin && <>
            <Context.Separator className={separator} />
            <Context.Item className={row} onSelect={() => void actions.disablePlugin(item.id).catch(() => {})}>
              <Icon aria-hidden="true" name="Unavailable" />Disable
            </Context.Item>
          </>}
        </Context.Content>
      </Context.Portal>
    </Context.Root>
  );
}

export function SidebarRail() {
  const { items, actions, isHomeActive } = useNavigation();
  const { visible, hidden, more, tone } = railItems(items);
  const scope = usePortalScopeProps();
  return (
    <Tooltip.Provider>
      <div data-testid="app-nav-rail" className="flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto pt-0.5 pb-2 [scrollbar-width:none]">
        <RailButton label="Home" aria-current={isHomeActive ? "page" : undefined}
          onClick={event => actions.goHome({ target: modified(event) ? "tab" : "current" })}>
          <Icon aria-hidden="true" name="Home" />
        </RailButton>
        {visible.map(item => <Destination key={item.id} item={item} />)}
        <Menu.Root>
          <Menu.Trigger asChild>
            <RailButton label={more}>
              <Icon aria-hidden="true" name="MoreHorizontal" />
              {tone && <Badge badge={{ tone, label: more }} />}
            </RailButton>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content {...scope} className={menu} side="right" align="start" sideOffset={6}>
              {hidden.map(item => (
                <Menu.Item key={item.id} className={row} disabled={item.isDisabled}
                  onSelect={() => actions.activate(item.id, { target: "current" })}>
                  <NavigationIcon icon={item.icon} />{item.label}
                  {item.badge && <>
                    <span className="sr-only">, {item.badge.label}</span>
                    <Badge badge={item.badge} inMenu />
                  </>}
                </Menu.Item>
              ))}
              {hidden.length > 0 && <Menu.Separator className={separator} />}
              <Menu.Item className={row} onSelect={() => actions.openCustomize()}>
                <Icon aria-hidden="true" name="SlidersHorizontal" />Customize navigation
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      </div>
    </Tooltip.Provider>
  );
}

// BB delegates the New thread header to the selected rail provider too.
export function RailHeader() {
  const { items, actions, isShortcutModifierHeld } = useNavigation();
  const item = items.find(entry => entry.action.kind === "new-thread");
  const split = useSplit("__bb__/new-thread");
  if (!item) return null;
  return (
    <Button type="button" size="sm" variant="ghost" {...itemProps(item)} {...split.splitProps}
      className="h-[var(--bb-sidebar-row-height)] min-w-0 flex-1 justify-start overflow-hidden pr-0 pl-2 text-sm font-normal text-sidebar-foreground transition-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring max-md:pointer-coarse:h-[var(--bb-sidebar-row-height-coarse)] max-md:pointer-coarse:[&_[data-icon-root]]:size-5"
      onClick={event => actions.activate(item.id, { target: modified(event) ? "split" : "current" })}>
      <NavigationIcon icon={item.icon} />
      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
      {isShortcutModifierHeld && item.shortcut && (
        <kbd aria-hidden="true" className="rounded-sm bg-state-hover px-1.5 py-1 font-sans text-xs leading-none text-subtle-foreground opacity-60">
          {item.shortcut.label}
        </kbd>
      )}
    </Button>
  );
}
