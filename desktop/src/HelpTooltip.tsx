import { CircleHelp } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function HelpTooltip({ topic, children }: { topic: string; children: ReactNode }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = !dismissed && (hovered || focused);

  useEffect(() => {
    const anchor = trigger.current;
    const bubble = tooltip.current;
    if (!open || !anchor || !bubble) return;

    function position() {
      if (!anchor || !bubble) return;
      const rect = anchor.getBoundingClientRect();
      const width = bubble.offsetWidth;
      const height = bubble.offsetHeight;
      const edge = 8;
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      const left = Math.max(edge, Math.min(rect.left, viewportWidth - width - edge));
      const top = rect.top - height >= edge ? rect.top - height : rect.bottom;
      bubble.style.left = `${left}px`;
      bubble.style.top = `${Math.max(edge, Math.min(top, viewportHeight - height - edge))}px`;
    }

    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setDismissed(true);
    }

    bubble.showPopover();
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    window.addEventListener("keydown", dismiss, true);
    return () => {
      bubble.hidePopover();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("keydown", dismiss, true);
    };
  }, [open]);

  return <span className="help-anchor"
    onPointerEnter={() => { setHovered(true); setDismissed(false); }}
    onPointerLeave={() => setHovered(false)}>
    <button ref={trigger} type="button" aria-label={`${topic} 도움말`} aria-describedby={id}
      onFocus={() => { setFocused(true); setDismissed(false); }}
      onBlur={() => setFocused(false)}>
      <CircleHelp size={16} aria-hidden="true"/>
    </button>
    <span ref={tooltip} id={id} className="help-bubble" role="tooltip" popover="manual">{children}</span>
  </span>;
}
