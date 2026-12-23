import { setIcon, setTooltip } from "obsidian";

/**
 * Renders a subtle info icon next to a ruleset or field label that shows the
 * author's free-text `description` on hover (via Obsidian's native tooltip).
 */
export function renderDescriptionHint(
  parent: HTMLElement,
  description: string | undefined,
  extraCls?: string
): HTMLElement | null {
  const trimmed = description?.trim();
  if (!trimmed) {
    return null;
  }
  const iconEl = parent.createSpan({
    cls: `decisions-desc-icon${extraCls ? ` ${extraCls}` : ""}`,
    attr: {
      role: "img",
      tabindex: "0",
      "aria-label": trimmed,
    },
  });
  setIcon(iconEl, "info");
  setTooltip(iconEl, trimmed, { placement: "top" });
  iconEl.addEventListener("click", (evt) => {
    evt.stopPropagation();
  });
  return iconEl;
}
