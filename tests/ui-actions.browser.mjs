import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { startUiPreview } from "../scripts/preview-ui.mjs";

const operation = "33333333-3333-4333-8333-333333333333";
const { server, origin } = await startUiPreview(0);
let browser;
const cardOf = page => page.locator(".m365-mail-card");
const panelOf = page => page.getByRole("region", { name: "Microsoft 365 · E-Mail-Versand" });

async function checkControls(container, expected) {
  const controls = await container.locator('button:visible, input[type="file"]:visible, summary:visible').evaluateAll(elements => elements.map(control => {
    const file = control.matches('input[type="file"]');
    const style = getComputedStyle(control, file ? "::file-selector-button" : null);
    const box = control.getBoundingClientRect();
    return { label: control.textContent.trim() || control.labels?.[0]?.textContent.trim(),
      kind: file ? "file" : control.tagName, variant: control.dataset.variant, height: file ? parseFloat(style.minHeight) : box.height,
      bordered: parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle === "solid" && style.borderTopColor !== "rgba(0, 0, 0, 0)",
      filled: style.backgroundColor !== "rgba(0, 0, 0, 0)", disabled: control.matches(":disabled"), opacity: style.opacity };
  }));
  // Paperclip uses 36px buttons on wide screens. Touch layouts keep the larger target.
  const minimum = await container.evaluate(() => innerWidth < 640) ? 44 : 36;
  for (const label of expected) assert(controls.some(control => control.label === label), `Missing visible control: ${label}`);
  for (const control of controls) {
    assert(control.label, "An action is missing a visible label");
    assert(control.height >= minimum, `${control.label}: touch target is only ${control.height}px`);
    if (control.kind === "SUMMARY") continue;
    if (control.variant !== "ghost") assert(control.bordered || control.filled, `${control.label}: missing visible button styling`);
    if (control.variant === "primary") assert(control.filled, `${control.label}: missing primary fill`);
    if (control.kind === "BUTTON" && control.disabled) {
      assert(Number(control.opacity) < 1, `${control.label}: disabled button looks enabled`);
    }
  }
}

async function checkMail(page) {
  const dialog = page.getByRole("dialog", { name: "E-Mail prüfen" });
  const send = dialog.getByRole("button", { name: "Geprüfte Mail jetzt senden" });
  await send.waitFor();
  await checkControls(dialog, ["Geprüfte Mail jetzt senden", "Ablehnen", "Schließen", "Anhänge übernehmen"]);
  const regression = await page.addStyleTag({ content: "dialog .m365-button[data-variant=primary]:not(:disabled) { border: 0 !important; background: transparent !important; }" });
  try {
    await assert.rejects(checkControls(dialog, []), /Geprüfte Mail jetzt senden: missing visible button styling/);
  } finally {
    await regression.evaluate(style => style.remove());
  }
  const text = await dialog.innerText();
  assert(text.indexOf("test@example.test") >= 0 && text.indexOf("test@example.test") < text.indexOf("Synthetische Freigabe") &&
    text.indexOf("Synthetische Freigabe") < text.indexOf("Nur Testdaten."), "The email must read as recipient, subject and text");
  assert.doesNotMatch(text, /synthetic-tenant/, "Technical IDs must stay collapsed");
  await dialog.getByText("Technische Angaben (vollständig)").last().click();
  assert.match(await dialog.innerText(), /synthetic-tenant/);
  const before = await send.boundingBox();
  const preview = dialog.locator('div[tabindex="0"]');
  await preview.press("End");
  await page.waitForFunction(() => document.querySelector('dialog[open] div[tabindex="0"]').scrollTop > 0);
  const after = await send.boundingBox();
  assert(Math.abs(before.y - after.y) < 1 && after.y + after.height <= page.viewportSize().height, "Send moved off screen while scrolling the preview");
  const reject = await dialog.getByRole("button", { name: "Ablehnen" }).boundingBox();
  assert(Math.max(reject.x - after.x - after.width, after.x - reject.x - reject.width, reject.y - after.y - after.height) >= 8, "Send and reject are not separated");
  await dialog.getByRole("checkbox", { name: "synthetic.bin aus der Mail entfernen" }).check();
  assert(await send.isDisabled(), "Send must be disabled during unapplied attachment edits");
  await checkControls(dialog, ["Auswahl verwerfen"]);
  await dialog.locator('input[type="file"]').setInputFiles({ name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("fixture") });
  await checkControls(dialog, ["fixture.txt aus der Auswahl entfernen"]);
  await dialog.getByRole("button", { name: "Auswahl verwerfen" }).click();
  assert(await send.isEnabled(), "Send did not recover after discarding attachment edits");
  await page.keyboard.press("Tab");
  await send.focus();
  const focus = await send.evaluate(button => getComputedStyle(button).outlineStyle);
  assert.equal(focus, "solid", "Keyboard focus is missing on Send");
  await dialog.getByRole("button", { name: "Schließen" }).click();
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible(), "Opening the preview executed an action");
  const panel = panelOf(page);
  await panel.getByText("Frühere Anfragen (2)").click();
  await panel.getByText(/Aufgabe abgeschlossen oder abgebrochen/).waitFor();
  assert.equal(await panel.getByRole("button", { name: "E-Mail prüfen" }).count(), 0);
  assert.equal(await cardOf(page).getByRole("button", { name: "E-Mail prüfen" }).count(), 1);
  await panel.getByRole("button", { name: "Gesendete Elemente erneut prüfen" }).click();
  await panel.getByText(/Versand in Gesendete Elemente bestätigt/).waitFor();
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible(), "Reconciliation must never dispatch a message");
}

async function checkInbox(page) {
  const inbox = page.getByRole("region", { name: "Meine Versandfreigaben" });
  const search = inbox.getByRole("searchbox");
  await inbox.getByText("Meine Versandfreigaben (2)").waitFor();
  await search.fill("TWO@");
  await inbox.getByText("Meine Versandfreigaben (1 / 2)").waitFor();
  assert.equal(await inbox.getByRole("link").count(), 1);
  await inbox.getByRole("button", { name: /E-Mail prüfen.*Zweite Mail/ }).waitFor();
  await search.fill("No match");
  await inbox.getByText(/Keine Treffer/).waitFor();
  await search.fill("");
  const link = inbox.getByRole("button", { name: /Synthetische Freigabe/ });
  assert.equal(await inbox.getByRole("link", { name: "TST-21 · Synthetische Aufgabe" }).first().getAttribute("href"), "/TST/issues/TST-21");
  assert(await inbox.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.getByRole("button", { name: "Agentenstatus wechseln" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await inbox.getByText(/Wartet auf den zuständigen Agenten/).waitFor();
  assert.equal(await inbox.getByRole("link", { name: "TST-21" }).getAttribute("href"), "/TST/issues/TST-21");
  assert.equal(await inbox.getByRole("button", { name: /E-Mail prüfen/ }).count(), 0);
  assert.doesNotMatch(await inbox.innerText(), /Synthetische Freigabe|test@example.test/);
  await page.getByRole("button", { name: "Agentenstatus wechseln" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await link.waitFor();
  await page.getByRole("button", { name: "Kontoinhaber wechseln" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await inbox.getByText(/Wartet auf die Anmeldung des Kontoinhabers/).waitFor();
  assert.equal(await inbox.getByRole("button", { name: /E-Mail prüfen/ }).count(), 0);
  assert.doesNotMatch(await inbox.innerText(), /Synthetische Freigabe|test@example.test/);
  const panel = cardOf(page);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await panel.getByText(/kein Kontoinhaber hinterlegt/).waitFor();
  assert.equal(await panel.getByRole("button", { name: "E-Mail prüfen" }).count(), 0);
  await panel.getByRole("link", { name: "Microsoft-365-Einstellungen öffnen" }).waitFor();
  await page.getByRole("button", { name: "Kontoinhaber wechseln" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await panel.getByRole("button", { name: "E-Mail prüfen" }).waitFor();
  await link.waitFor();
  await page.getByRole("button", { name: "Zugriff verweigern" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await inbox.getByRole("alert").waitFor();
  assert.equal(await inbox.getByRole("link").count(), 0);
  await page.getByRole("button", { name: "Zugriff erlauben" }).click();
  await inbox.getByRole("button", { name: "Liste aktualisieren" }).click();
  await link.waitFor();
  await link.click();
  const review = page.getByRole("dialog", { name: "E-Mail prüfen" });
  await review.getByRole("button", { name: "Geprüfte Mail jetzt senden" }).waitFor();
  await review.getByRole("button", { name: "Schließen" }).click();
  await cardOf(page).getByRole("link", { name: "Meine Versandfreigaben", exact: true }).click();
  await page.waitForURL("**/TST/emails");
  await link.waitFor();
  await page.getByRole("button", { name: "Unternehmen wechseln" }).click();
  await inbox.getByText("Keine E-Mails warten auf deine Freigabe.").waitFor();
  assert.equal(await inbox.getByRole("link").count(), 0);
  await page.getByRole("button", { name: "Unternehmen wechseln" }).click();
  await link.waitFor();
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible());
}

async function checkCard(page) {
  await page.goto(`${origin}/TST/issues/TST-21`);
  const card = cardOf(page);
  await card.getByText("1 E-Mail wartet auf deine Freigabe").waitFor();
  await card.getByText("Synthetische Freigabe").waitFor();
  await card.getByText(/An test@example\.test/).waitFor();
  await checkControls(card, ["E-Mail prüfen"]);
  // The card belongs directly above the composer and stays there while the thread scrolls.
  const composer = page.getByTestId("task-chat-composer-stack");
  const gap = async () => { const above = await card.boundingBox(), below = await composer.boundingBox(); return below.y - above.y - above.height; };
  assert(await gap() >= 0 && await gap() <= 12, "The card is not directly above the composer");
  await page.getByTestId("task-chat-scroller").evaluate(node => node.scrollTo(0, node.scrollHeight));
  assert(await gap() >= 0 && await gap() <= 12, "The card moved away from the composer");
  assert(await card.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "The card overflows horizontally");
  assert.equal(await card.count(), 1);
  if (process.env.M365_UI_SHOTS) await card.locator("xpath=ancestor::*[@data-testid='task-chat-thread']").screenshot({ path: `${process.env.M365_UI_SHOTS}/card-${page.viewportSize().width}-${await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")}.png` });
  // Without a composer the card falls back to the task's plugin slot.
  const toggle = page.getByRole("button", { name: "Eingabefeld umschalten" });
  await toggle.click();
  await page.getByTestId("slot-frame").locator(".m365-mail-card").waitFor();
  await toggle.click();
  await page.locator('[data-m365-mount] .m365-mail-card').waitFor();
  assert.equal(await card.count(), 1);
  const review = page.getByRole("dialog", { name: "E-Mail prüfen" });
  await card.getByRole("button", { name: "E-Mail prüfen" }).click();
  await review.getByRole("button", { name: "Geprüfte Mail jetzt senden" }).waitFor();
  if (process.env.M365_UI_SHOTS) await page.screenshot({ path: `${process.env.M365_UI_SHOTS}/dialog-${page.viewportSize().width}-${await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")}.png` });
  await review.getByRole("button", { name: "Schließen" }).click();
  // Following the same link again after closing must reopen the review.
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.evaluate(id => { location.hash = "#m365-mail-" + id; }, operation);
    await review.getByRole("button", { name: "Geprüfte Mail jetzt senden" }).waitFor();
    await review.getByRole("button", { name: "Schließen" }).click();
    await review.waitFor({ state: "detached" });
    assert.equal(new URL(page.url()).hash, "");
  }
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible());
  // The outcome of a decision stays in the card. Without requests neither the card nor the slot frame remains.
  await card.getByRole("button", { name: "E-Mail prüfen" }).click();
  await review.getByRole("button", { name: "Ablehnen" }).click();
  await card.getByText("Abgelehnt").waitFor();
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible());
  await page.getByRole("button", { name: "Unternehmen wechseln" }).click();
  await card.waitFor({ state: "detached" });
  await page.getByTestId("slot-frame").waitFor({ state: "hidden" });
}

async function checkShell(page) {
  await page.goto(`${origin}/TST/decisions`);
  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  const entry = nav.getByRole("link", { name: /E-Mails/ });
  await entry.getByLabel("2 E-Mails warten auf deine Freigabe").waitFor();
  assert.deepEqual(await nav.locator("a, button").evaluateAll(items => items.map(item => item.textContent)), ["Tasks", "Inbox", "E-Mails2", "More"]);
  // Open emails appear in the inbox's first folder, between its summary and the host's own cards.
  const inbox = page.getByRole("region", { name: "Inbox", exact: true });
  const cards = inbox.locator(".coordinator-decision-card");
  await cards.first().waitFor();
  assert.equal(await cards.count(), 2);
  assert(await cards.last().evaluate(card => Boolean(document.querySelector("[data-needs-you-summary]").compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) &&
    Boolean(card.compareDocumentPosition(document.querySelector('[data-testid="host-card"]')) & Node.DOCUMENT_POSITION_FOLLOWING)));
  const [upper, lower] = [await cards.first().boundingBox(), await cards.last().boundingBox()];
  assert(lower.y - upper.y - upper.height >= 8, "Inbox cards must not touch each other");
  await inbox.getByRole("button", { name: "waiting" }).click();
  await cards.first().waitFor({ state: "detached" });
  await inbox.getByRole("button", { name: "needs" }).click();
  await cards.first().waitFor();
  assert.equal(await cards.count(), 2);
  // The page lists the same emails and reviews them in place.
  await entry.click();
  await page.waitForURL("**/TST/emails");
  assert.equal(await entry.getAttribute("aria-current"), "page");
  await page.getByRole("heading", { name: "E-Mails" }).waitFor();
  const list = page.getByRole("region", { name: "Meine Versandfreigaben" });
  await list.getByText("Meine Versandfreigaben (2)").waitFor();
  await checkControls(list, ["E-Mail prüfen", "Liste aktualisieren"]);
  assert(await list.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "The list overflows horizontally");
  if (process.env.M365_UI_SHOTS) await page.screenshot({ path: `${process.env.M365_UI_SHOTS}/page-${page.viewportSize().width}-${await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")}.png` });
  const review = page.getByRole("dialog", { name: "E-Mail prüfen" });
  await list.getByRole("button", { name: /Synthetische Freigabe/ }).click();
  await review.getByRole("button", { name: "Geprüfte Mail jetzt senden" }).waitFor();
  await review.getByRole("button", { name: "Schließen" }).click();
  assert(await page.getByText(/simulierte Ausführungen: 0/).isVisible());
  // A decision from the inbox reports its outcome and updates every list at once.
  await nav.getByRole("link", { name: "Inbox" }).click();
  await cards.first().getByRole("button", { name: /E-Mail prüfen/ }).click();
  await review.getByRole("button", { name: "Geprüfte Mail jetzt senden" }).click();
  await inbox.getByText(/Synthetische Freigabe: Von Microsoft angenommen/).waitFor();
  await cards.first().waitFor({ state: "detached" });
  assert.equal(await entry.textContent(), "E-Mails");
  assert(await page.getByText(/simulierte Ausführungen: 1/).isVisible(), "One explicit send must dispatch exactly once");
  await entry.click();
  await page.getByText("Keine E-Mails warten auf deine Freigabe.").waitFor();
  await nav.getByRole("link", { name: "Inbox" }).click();
  await inbox.waitFor();
  assert.equal(await inbox.getByText(/Von Microsoft angenommen/).count(), 0);
}

async function checkSettings(page) {
  await page.goto(`${origin}/`);
  const settings = page.locator(".m365-settings");
  const button = name => settings.getByRole("button", { name, exact: true });
  const reveal = text => settings.locator("summary").filter({ hasText: new RegExp(`^${text}$`) }).click();
  await button("Kontozugriff einrichten").click();
  await checkControls(settings, ["Arbeitskonto einrichten", "Abbrechen"]);
  await button("Abbrechen").click();
  await settings.getByRole("combobox", { name: /Testagent — Testkonto/ }).selectOption("read");
  await checkControls(settings, ["Kontozugriff speichern"]);
  await button("Abbrechen").click();
  await button("Konto öffnen").first().click();
  await reveal("Versandfreigaben");
  await reveal("Microsoft-App einrichten");
  await reveal("Ausgewähltes Konto verwalten");
  await button("Microsoft-Anmeldung prüfen").click();
  await settings.getByText(/Microsoft hat das Lesetoken erneuert/).waitFor();
  await settings.getByText(/Eine erneute Anmeldung macht bisherige Versandfreigaben ungültig/).waitFor();
  await reveal("Trennen");
  await reveal("Technische Details und Betriebsüberwachung");
  await button("Stand laden").click();
  await button("Bearbeitung quittieren").waitFor();
  await checkControls(settings, ["Speichern", "App-Konfiguration speichern", "Anmeldung starten", "Erneut anmelden", "Trennen", "Bearbeitung quittieren"]);

  await reveal("Aktionsfreigaben und Kontoeinrichtung");
  await reveal("Technische Kontokonfiguration");
  await button("Berechtigungen laden").click();
  await button("Anfragen aktualisieren").click();
  await button("Konkrete Aktion prüfen").click();
  await button("Genau diese Aktion freigeben").waitFor();
  await checkControls(settings, ["Genau diese Aktion freigeben", "Genau diese Aktion ablehnen", "Vorschau schließen", "Anfrage dauerhaft ungültig machen"]);
  await button("Genau diese Aktion freigeben").click();
  await button("Freigegebene Aktion jetzt ausführen").waitFor();
  await checkControls(settings, ["Freigegebene Aktion jetzt ausführen"]);
}

try {
  browser = await chromium.launch();
  const checkVariant = async (viewport, colorScheme) => {
    const page = await browser.newPage({ viewport, colorScheme });
    page.setDefaultTimeout(10_000);
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(`${origin}/TST/issues/TST-21#m365-mail-${operation}`);
    await checkMail(page);
    await checkInbox(page);
    await checkSettings(page);
    await checkCard(page);
    await checkShell(page);
    assert.deepEqual(pageErrors, []);
    console.log(`Checked mail and settings actions at ${viewport.width}px in ${colorScheme} mode`);
    await page.close();
  };
  // Every variant has its own isolated page and fixture state.
  await Promise.all([{ width: 390, height: 720 }, { width: 1280, height: 900 }].flatMap(viewport => ["dark", "light"].map(scheme => checkVariant(viewport, scheme))));
  const expiry = await browser.newPage();
  await expiry.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await expiry.clock.install();
  await expiry.goto(`${origin}/TST/issues/TST-21#m365-mail-${operation}`);
  const inbox = expiry.locator("#m365-inbox");
  await inbox.getByText("Meine Versandfreigaben (2)").waitFor({ state: "attached" });
  await expiry.getByRole("dialog").waitFor();
  await expiry.clock.fastForward(901_000);
  await expiry.getByRole("dialog").waitFor({ state: "detached" });
  await inbox.getByText("Keine E-Mails warten auf deine Freigabe.").waitFor();
  assert.equal(await inbox.getByRole("link").count(), 0);
  assert(await expiry.getByText(/simulierte Ausführungen: 0/).isVisible());
  await expiry.close();
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
