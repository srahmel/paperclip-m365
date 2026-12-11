import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { filterSecrets, isSecretId, secretLabel, type SecretOption } from "./app-config.js";

// Searchable combobox for the cache-key secret. Users pick a secret by name or
// key; only its UUID is passed on, because host secret_ref bindings require it.
export function SecretPicker({ label, hint, value, options, loading, loadError, disabled, de, onSelect }: {
  label: string; hint: string; value: string; options: SecretOption[]; loading: boolean; loadError: string; disabled: boolean; de: boolean;
  onSelect: (secretId: string) => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = useMemo(() => filterSecrets(options, query), [options, query]);
  const selected = options.find((option) => option.id === value);
  const selectedText = selected ? secretLabel(selected) : value ? (de ? `Unbekanntes Secret (${value})` : `Unknown secret (${value})`) : "";

  function choose(option: SecretOption) {
    onSelect(option.id); setQuery(""); setOpen(false);
  }
  function show() { setOpen(true); setActive(0); }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") { event.preventDefault(); if (!open) show(); else setActive((index) => Math.min(index + 1, matches.length - 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
    else if (event.key === "Enter" && open) {
      event.preventDefault();
      const option = matches[active];
      if (option) choose(option);
      else if (isSecretId(query.trim())) { onSelect(query.trim()); setQuery(""); setOpen(false); }
    } else if (event.key === "Escape" && open) { event.preventDefault(); setOpen(false); setQuery(""); }
  }

  const activeOption = open ? matches[active] : undefined;
  return <div className="m365-field">
    <label htmlFor={`${id}-input`}>{label}</label>
    <div className="m365-picker-box">
    <input id={`${id}-input`} name="m365-cache-secret" role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId}
      aria-activedescendant={activeOption ? `${id}-${activeOption.id}` : undefined} autoComplete="off" spellCheck={false} disabled={disabled}
      placeholder={loading ? (de ? "Secrets werden geladen…" : "Loading secrets…") : (de ? "Secret suchen…" : "Search secrets…")}
      value={open ? query : selectedText}
      onFocus={show} onClick={() => { if (!open) show(); }}
      onBlur={() => { setOpen(false); setQuery(""); }}
      onChange={(event) => {
        // Typing after a selection edits the shown label; search only the new input.
        const next = event.target.value;
        setQuery(!open && selectedText && next.startsWith(selectedText) ? next.slice(selectedText.length) : next);
        setOpen(true); setActive(0);
      }}
      onKeyDown={onKeyDown} />
    {open ? <ul id={listId} role="listbox" className="m365-picker-list" aria-label="Secrets">
      {matches.map((option, index) => <li key={option.id} id={`${id}-${option.id}`} role="option" aria-selected={option.id === value}
        className={index === active ? "m365-picker-active" : undefined}
        onMouseDown={(event) => { event.preventDefault(); choose(option); }} onMouseEnter={() => setActive(index)}>
        <span className="m365-picker-title">{option.name || option.key || option.id}</span>
        <span className="m365-hint">{[option.key && option.key !== option.name ? option.key : "", option.description].filter(Boolean).join(" · ") || option.id}</span>
      </li>)}
      {!matches.length ? <li role="presentation" className="m365-hint">{loading ? (de ? "Wird geladen…" : "Loading…")
        : isSecretId(query.trim()) ? (de ? "Enter übernimmt diese Secret-ID." : "Press Enter to use this secret ID.")
        : options.length ? (de ? "Kein Secret passt zur Suche." : "No secret matches your search.")
        : (de ? "Diese Firma hat noch keine Secrets. Lege eines unter Einstellungen › Secrets an." : "This company has no secrets yet. Create one under Settings › Secrets.")}</li> : null}
    </ul> : null}
    </div>
    <span className="m365-hint">{hint}</span>
    {loadError ? <span className="m365-hint">{loadError} {de ? "Du kannst die Secret-ID (UUID) direkt eingeben." : "You can enter the secret ID (UUID) directly."}</span> : null}
  </div>;
}
