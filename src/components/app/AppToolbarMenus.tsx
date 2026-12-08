import React from "react";
import { Check } from "lucide-react";
import MenuSurface, {
  type MenuSurfacePosition,
} from "../ui/overlays/MenuSurface";
import MenuSubmenu from "../ui/overlays/MenuSubmenu";

/** One entry of a top-bar context menu. */
export interface ToolbarMenuItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  /** Renders a check mark: the entry is a toggle that is currently on. */
  checked?: boolean;
  danger?: boolean;
}

/** A named group of entries, shown as one submenu. */
export interface ToolbarMenuCategory {
  id: string;
  label: string;
  icon: React.ReactNode;
  items: ToolbarMenuItem[];
}

/** A row of a flat menu: an entry, a submenu, or a divider. */
export type ToolbarMenuRow =
  | { kind: "item"; item: ToolbarMenuItem }
  | { kind: "category"; category: ToolbarMenuCategory }
  | { kind: "divider"; id: string };

const MenuEntry: React.FC<{
  item: ToolbarMenuItem;
  onClose: () => void;
}> = ({ item, onClose }) => (
  <button
    type="button"
    role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
    aria-checked={item.checked}
    disabled={item.disabled}
    data-testid={`toolbar-menu-${item.id}`}
    onClick={() => {
      item.onSelect();
      onClose();
    }}
    className={`sor-menu-item ${item.danger ? "sor-menu-item-danger" : ""} ${item.disabled ? "opacity-40 pointer-events-none" : ""}`}
  >
    <span className="mr-2 inline-flex w-[14px] justify-center">
      {item.icon}
    </span>
    <span className="flex-1">{item.label}</span>
    {item.checked && <Check size={12} className="ml-3 text-primary" />}
  </button>
);

interface ToolbarContextMenuProps {
  position: MenuSurfacePosition | null;
  onClose: () => void;
  rows: ToolbarMenuRow[];
  ariaLabel: string;
  dataTestId: string;
}

/**
 * Context menu for the top bars. Rows render in order; a category becomes a
 * submenu, and a category with no entries is left out.
 */
export const ToolbarContextMenu: React.FC<ToolbarContextMenuProps> = ({
  position,
  onClose,
  rows,
  ariaLabel,
  dataTestId,
}) => (
  <MenuSurface
    isOpen={position !== null}
    onClose={onClose}
    position={position}
    className="min-w-[200px]"
    dataTestId={dataTestId}
    ariaLabel={ariaLabel}
  >
    {rows.map((row) => {
      if (row.kind === "divider") {
        return <div key={row.id} className="sor-menu-divider" />;
      }
      if (row.kind === "item") {
        return (
          <MenuEntry key={row.item.id} item={row.item} onClose={onClose} />
        );
      }
      if (row.category.items.length === 0) return null;
      return (
        <MenuSubmenu
          key={row.category.id}
          label={row.category.label}
          icon={
            <span className="mr-2 inline-flex w-[14px] justify-center">
              {row.category.icon}
            </span>
          }
        >
          {row.category.items.map((item) => (
            <MenuEntry key={item.id} item={item} onClose={onClose} />
          ))}
        </MenuSubmenu>
      );
    })}
  </MenuSurface>
);
