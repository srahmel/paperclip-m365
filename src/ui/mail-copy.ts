export const mailCopy = {
  de: {
    page: "E-Mails", empty: "Keine E-Mails warten auf deine Freigabe.", search: "Aufgabe, Betreff oder Empfänger suchen", noMatch: "Keine Treffer. Prüfe den Suchbegriff.",
    listError: "Die E-Mails konnten nicht geladen werden.", refresh: "Liste aktualisieren", noSubject: "Ohne Betreff", task: "Aufgabe öffnen", kind: "E-Mail senden",
    note: "Erst „Geprüfte Mail jetzt senden“ in der Vorschau löst den Versand aus.", ownerBlocked: "Wartet auf die Anmeldung des Kontoinhabers", agentBlocked: "Wartet auf den zuständigen Agenten",
    title: "Microsoft 365 · E-Mail-Versand", review: "E-Mail prüfen", send: "Geprüfte Mail jetzt senden", reject: "Ablehnen", close: "Schließen",
    error: "Der aktuelle Versandstatus konnte nicht sicher gelesen oder geändert werden. Aktualisiere die Ansicht.", expires: "Freigabe möglich bis",
    unavailable: "Die verlinkte Versandfreigabe ist abgelaufen oder nicht verfügbar.",
    waiting_for_owner: "Eine E-Mail wartet auf deine Freigabe, kann aber noch nicht geöffnet werden: Für das Microsoft-Konto ist kein Kontoinhaber hinterlegt. Melde dich in den Microsoft-365-Einstellungen für dieses Konto erneut an. Der Agent muss die E-Mail danach neu vorbereiten.",
    ownerLink: "Microsoft-365-Einstellungen öffnen",
    openOne: "1 E-Mail wartet auf deine Freigabe", openMany: "E-Mails warten auf deine Freigabe", to: "An", inbox: "Meine Versandfreigaben",
    waiting_for_agent: "Der zuständige Agent hat einen Fehler gemeldet. Die Anfrage bleibt offen. Sobald der Agent wieder verfügbar ist, kannst du die E-Mail prüfen.",
    closed: "Aufgabe abgeschlossen oder abgebrochen. Kein Versand möglich.",
    assignment: "Die Zuweisung hat sich geändert. Kein Versand möglich.",
    stale: "Die Verbindung oder Berechtigung hat sich geändert. Die bisherige Freigabe ist ungültig.",
    generation_changed: "Die Verbindung wurde erneuert oder getrennt. Für den Versand ist eine neue Prüfung erforderlich.",
    superseded: "Durch eine neuere Fassung ersetzt. Kein Versand möglich.",
    withdrawn: "Die Anfrage wurde ausdrücklich zurückgezogen. Kein Versand möglich.",
    recheck: "Gesendete Elemente erneut prüfen",
    history: "Frühere Anfragen", unmatched: "Kein eindeutiger Versandnachweis gefunden. Es wurde nichts gesendet.",
    pending: "Wartet auf Versandfreigabe", approved: "Freigegeben", executing: "Versand läuft", rejected: "Abgelehnt", expired: "Freigabe abgelaufen", invalidated: "Anfrage ungültig",
    succeeded: "Von Microsoft angenommen. Prüfung in Gesendete Elemente läuft.", failed: "Versand fehlgeschlagen", unknown: "Versandstatus offen. Prüfung in Gesendete Elemente läuft.",
    confirmed: "Versand in Gesendete Elemente bestätigt", unconfirmed: "Versandstatus offen. Ein erneuter Versand könnte eine Doppelmail erzeugen.",
  },
  en: {
    page: "Emails", empty: "No emails are awaiting your approval.", search: "Search tasks, subjects or recipients", noMatch: "No matches. Check your search.",
    listError: "Could not load the emails.", refresh: "Refresh list", noSubject: "No subject", task: "Open task", kind: "Send an email",
    note: "Only “Send reviewed email now” in the preview sends the message.", ownerBlocked: "Waiting for the account owner to sign in", agentBlocked: "Waiting for the assigned agent",
    title: "Microsoft 365 · Email sending", review: "Review email", send: "Send reviewed email now", reject: "Reject", close: "Close",
    error: "The current send status could not be read or changed safely. Refresh this view.", expires: "Review before",
    unavailable: "The linked approval has expired or is unavailable.",
    waiting_for_owner: "An email is awaiting your approval but cannot be opened yet: this Microsoft account has no owner on record. Sign in to this account again in the Microsoft 365 settings. The agent must then prepare the email again.",
    ownerLink: "Open Microsoft 365 settings",
    openOne: "1 email awaiting your approval", openMany: "emails awaiting your approval", to: "To", inbox: "My email approvals",
    waiting_for_agent: "The assigned agent encountered an error. This request is still pending. You can review it once the agent is available again.",
    closed: "Task closed or cancelled. Sending is disabled.",
    assignment: "Assignment changed. Sending is disabled.",
    stale: "The account or permissions changed. The previous request is invalid.",
    generation_changed: "The connection was renewed or disconnected. Sending requires a new review.",
    superseded: "Replaced by a newer version. Sending is disabled.",
    withdrawn: "This request was explicitly withdrawn. Sending is disabled.",
    recheck: "Check Sent Items again",
    history: "Previous requests", unmatched: "No unique receipt found. No email was sent by this check.",
    pending: "Awaiting approval to send", approved: "Approved", executing: "Sending", rejected: "Rejected", expired: "Approval expired", invalidated: "Request invalidated",
    succeeded: "Accepted by Microsoft. Checking Sent Items.", failed: "Sending failed", unknown: "Send status uncertain. Checking Sent Items.",
    confirmed: "Sending confirmed in Sent Items", unconfirmed: "Send status uncertain. Sending again could produce a duplicate.",
  },
};

export function mailText(locale: string) {
  return locale.toLowerCase().startsWith("de") ? mailCopy.de : mailCopy.en;
}
export function documentLocale(): string {
  return typeof document === "undefined" ? "en" : document.documentElement.lang;
}
