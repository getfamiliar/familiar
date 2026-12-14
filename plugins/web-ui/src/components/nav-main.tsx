import type { WebMenuEntry, WebMenuSection } from "@getfamiliar/shared";
import { ChevronRightIcon, CircleIcon } from "lucide-react";
import { DynamicIcon, type IconName } from "lucide-react/dynamic";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
    SidebarGroup,
    SidebarGroupLabel,
    SidebarMenu,
    SidebarMenuAction,
    SidebarMenuButton,
    SidebarMenuItem,
    SidebarMenuSub,
    SidebarMenuSubButton,
    SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import { isRouteActive } from "@/lib/menu";

/** The items of one sidebar section, in menu order. */
interface MenuSectionRun {
    readonly section: WebMenuSection;
    readonly items: readonly WebMenuEntry[];
}

/**
 * The plugin-contributed sidebar menu, one headed group per non-empty
 * section: direct links, and collapsible groups whose sub-entries link
 * to routes. A group with its own route links there from its label and
 * toggles from the chevron.
 *
 * @param props.items Menu items from the core, sorted section-first.
 * @param props.assistantName The assistant's name for the "Talk to …"
 *   heading, or null while loading.
 * @param props.pathname Current page path, for the active state.
 * @returns The menu, or nothing for an empty menu.
 */
export function NavMain({
    items,
    assistantName,
    pathname,
}: {
    readonly items: readonly WebMenuEntry[];
    readonly assistantName: string | null;
    readonly pathname: string;
}) {
    return groupBySection(items).map(({ section, items: sectionItems }) => (
        <SidebarGroup key={section}>
            <SidebarGroupLabel>{sectionHeading(section, assistantName)}</SidebarGroupLabel>
            <SidebarMenu>
                {sectionItems.map((item) => (
                    <NavItem
                        key={`${item.pluginId}:${item.label}`}
                        item={item}
                        pathname={pathname}
                    />
                ))}
            </SidebarMenu>
        </SidebarGroup>
    ));
}

/**
 * Split the sorted menu into runs of consecutive items of one section.
 *
 * @param items Menu items, sorted section-first.
 * @returns The non-empty sections in order.
 */
function groupBySection(items: readonly WebMenuEntry[]): MenuSectionRun[] {
    const runs: { section: WebMenuSection; items: WebMenuEntry[] }[] = [];
    for (const item of items) {
        const last = runs.at(-1);
        if (last?.section === item.section) {
            last.items.push(item);
        } else {
            runs.push({ section: item.section, items: [item] });
        }
    }
    return runs;
}

/**
 * The heading of a sidebar section.
 *
 * @param section The section.
 * @param assistantName The assistant's name, or null while loading.
 * @returns The heading text.
 */
function sectionHeading(section: WebMenuSection, assistantName: string | null): string {
    switch (section) {
        case "talk":
            return assistantName === null ? "Talk" : `Talk to ${assistantName}`;
        case "tools":
            return "Tools";
        case "settings":
            return "Settings";
    }
}

/**
 * One top-level menu item.
 *
 * @param props.item The item.
 * @param props.pathname Current page path.
 * @returns A link, or a collapsible group.
 */
function NavItem({ item, pathname }: { readonly item: WebMenuEntry; readonly pathname: string }) {
    const children = item.children ?? [];
    const isActive = isRouteActive(item.route, pathname);
    const icon = <MenuIcon name={item.icon} />;
    if (children.length === 0) {
        return (
            <SidebarMenuItem>
                <SidebarMenuButton asChild tooltip={item.label} isActive={isActive}>
                    <a href={item.route}>
                        {icon}
                        <span>{item.label}</span>
                    </a>
                </SidebarMenuButton>
            </SidebarMenuItem>
        );
    }
    const hasActiveChild = children.some((child) => isRouteActive(child.route, pathname));
    const chevron = (
        <ChevronRightIcon className="transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90" />
    );
    return (
        <Collapsible asChild defaultOpen={isActive || hasActiveChild} className="group/collapsible">
            <SidebarMenuItem>
                {item.route === undefined ? (
                    <CollapsibleTrigger asChild>
                        <SidebarMenuButton tooltip={item.label}>
                            {icon}
                            <span>{item.label}</span>
                            <span className="ml-auto">{chevron}</span>
                        </SidebarMenuButton>
                    </CollapsibleTrigger>
                ) : (
                    <>
                        <SidebarMenuButton asChild tooltip={item.label} isActive={isActive}>
                            <a href={item.route}>
                                {icon}
                                <span>{item.label}</span>
                            </a>
                        </SidebarMenuButton>
                        <CollapsibleTrigger asChild>
                            <SidebarMenuAction>
                                {chevron}
                                <span className="sr-only">Toggle {item.label}</span>
                            </SidebarMenuAction>
                        </CollapsibleTrigger>
                    </>
                )}
                <CollapsibleContent>
                    <SidebarMenuSub>
                        {children.map((child) => (
                            <SidebarMenuSubItem key={`${child.label}:${child.route}`}>
                                <SidebarMenuSubButton
                                    asChild
                                    isActive={isRouteActive(child.route, pathname)}
                                >
                                    <a href={child.route}>
                                        <span>{child.label}</span>
                                    </a>
                                </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                        ))}
                    </SidebarMenuSub>
                </CollapsibleContent>
            </SidebarMenuItem>
        </Collapsible>
    );
}

/**
 * A lucide icon by id, loaded on demand; unknown ids show a neutral dot.
 *
 * @param props.name Lucide icon id (kebab-case).
 * @returns The icon.
 */
function MenuIcon({ name }: { readonly name: string }) {
    return <DynamicIcon name={name as IconName} fallback={() => <CircleIcon />} />;
}
