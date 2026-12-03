import type { ComponentPropsWithoutRef } from "react";

type ButtonProps = Omit<ComponentPropsWithoutRef<"button">, "className" | "style"> & {
  variant?: "primary" | "secondary" | "danger";
};

export function Button({ type = "button", variant = "secondary", ...props }: ButtonProps) {
  return <button {...props} type={type} className="m365-button" data-variant={variant} />;
}

// Inline the scoped CSS in both UI slots because Paperclip loads a single JS entry.
export const actionStyles = `
.m365-ui .m365-button, .m365-ui .m365-file-input::file-selector-button {
  box-sizing: border-box;
  min-height: 44px;
  max-width: 100%;
  padding: 8px 14px;
  border: 1px solid color-mix(in srgb, currentColor 50%, transparent);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 600;
  line-height: 1.25;
  overflow-wrap: anywhere;
  cursor: pointer;
  touch-action: manipulation;
}
.m365-ui .m365-button[data-variant="primary"] { background: #2456d2; border-color: #2456d2; color: #fff; }
.m365-ui .m365-button[data-variant="primary"]:hover:not(:disabled) { background: #1d46b2; border-color: #1d46b2; }
.m365-ui .m365-button[data-variant="danger"] { border-color: currentColor; color: light-dark(#9f1d2b, #f9a0a9); }
.m365-ui .m365-button:not([data-variant="primary"]):hover:not(:disabled),
.m365-ui .m365-file-input:hover::file-selector-button { background: color-mix(in srgb, currentColor 10%, transparent); }
.m365-ui .m365-button:disabled { opacity: .5; cursor: not-allowed; }
.m365-ui :is(.m365-button, .m365-file-input, summary):focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
.m365-ui .m365-button[data-variant="primary"]:focus-visible { outline-color: var(--foreground, CanvasText); }
.m365-ui .m365-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.m365-ui .m365-mail-actions .m365-button[data-variant="primary"] { flex: 1 1 12rem; }
.m365-ui .m365-file-input { display: block; max-width: 100%; font: inherit; }
.m365-ui .m365-file-input::file-selector-button { margin-inline-end: 8px; }
.m365-ui summary { display: list-item; box-sizing: border-box; min-height: 44px; padding-block: 10px; cursor: pointer; touch-action: manipulation; }
`;
