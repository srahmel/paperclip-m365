// Match Paperclip's own request cards and dialogs through its theme tokens.
export const mailStyles = `
:has(> .m365-empty) { display: none; }
.m365-ui.m365-mail-card { box-sizing: border-box; max-height: 45dvh; overflow-y: auto; padding: 14px 18px; border: 1px solid var(--border, #808080); border-radius: 12px;
  background: var(--card, Canvas); color: var(--card-foreground, CanvasText); box-shadow: 0 1px 3px rgb(0 0 0 / .1); font-size: 14px; line-height: 20px; }
.m365-ui .m365-mail-head, .m365-ui .m365-mail-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.m365-ui .m365-mail-head { flex-wrap: wrap; column-gap: 12px; row-gap: 0; }
.m365-ui .m365-mail-row { margin-top: 12px; }
.m365-ui .m365-mail-row + .m365-mail-row { padding-top: 12px; border-top: 1px solid var(--border, #808080); }
.m365-ui .m365-mail-text { flex: 1; min-width: 0; }
.m365-ui .m365-mail-text p { margin: 0; overflow-wrap: anywhere; }
.m365-ui .m365-mail-text .m365-mail-subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.m365-ui .m365-muted { color: var(--muted-foreground, inherit); font-size: 12px; line-height: 18px; }
.m365-ui a.m365-muted, .m365-ui .m365-link { text-decoration: underline; text-underline-offset: 2px; }
.m365-ui .m365-mail-page { display: grid; gap: 16px; max-width: 56rem; font-size: 14px; line-height: 20px; }
.m365-ui .m365-mail-page h1 { margin: 0; font-size: 20px; font-weight: 700; line-height: 28px; }
.m365-ui .m365-mail-list { border: 1px solid var(--border, #808080); border-radius: 12px; background: var(--card, Canvas); color: var(--card-foreground, CanvasText); padding: 0 18px; }
.m365-ui .m365-mail-list > .m365-mail-row { margin: 0; padding-block: 14px; }
.m365-ui .m365-mail-search { box-sizing: border-box; width: 100%; min-height: 40px; padding: 8px 12px; border: 1px solid var(--input, #808080); border-radius: 6px; background: transparent; color: inherit; font: inherit; }
.m365-ui .m365-mail-decisions { display: grid; gap: 12px; }
.m365-ui .m365-dialog { position: fixed; inset: 0; box-sizing: border-box; width: min(44rem, calc(100% - 1rem)); max-height: 85dvh; margin: auto; padding: 0; overflow: hidden;
  border: 1px solid var(--border, #808080); border-radius: 8px; background: var(--background, Canvas); color: var(--foreground, CanvasText);
  box-shadow: 0 10px 15px -3px rgb(0 0 0 / .1); font-size: 14px; line-height: 20px; }
.m365-ui .m365-dialog::backdrop { background: rgb(0 0 0 / .5); }
.m365-ui .m365-dialog-frame { display: flex; flex-direction: column; max-height: calc(85dvh - 2px); }
.m365-ui .m365-dialog-frame > header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 16px 8px 24px; }
.m365-ui .m365-dialog-frame > header h2 { margin: 0; font-size: 18px; font-weight: 600; line-height: 1; }
.m365-ui .m365-dialog-body { min-height: 0; padding: 8px 24px 24px; overflow-y: auto; overscroll-behavior: contain; }
.m365-ui .m365-dialog-body dt { margin-top: 10px; }
.m365-ui .m365-dialog-body .m365-muted p { margin: 10px 0 0; }
.m365-ui .m365-dialog-frame > footer { display: flex; justify-content: flex-end; gap: 8px; padding: 16px 24px; border-top: 1px solid var(--border, #808080); }
@media (max-width: 639px) {
  .m365-ui .m365-dialog-frame > footer { flex-direction: column-reverse; }
}
`;
