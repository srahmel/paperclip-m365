import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MailPage, MailShell, SettingsPage, TaskMailPanel } from "../src/ui/index.js";
import { CompanyPrefix, Fixture, useHostLocation, useHostNavigation } from "./ui-preview-sdk.jsx";
import { browserCanonicalJson } from "../src/ui/operation-preview-model.js";

const companyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const companyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const connectionId = "22222222-2222-4222-8222-222222222222";
const agentId = "11111111-1111-4111-8111-111111111111";
const issueId = "44444444-4444-4444-8444-444444444444";
/** Mirrors the host's sidebar and inbox markup that the plugin attaches to. */
function Sidebar() {
  const navigation = useHostNavigation();
  return <aside className="coordinator-sidebar"><nav aria-label="Workspace navigation"><div className="design-sidebar-primary">
    <a {...navigation.linkProps("/issues")}>Tasks</a><a {...navigation.linkProps("/decisions")}>Inbox</a><button>More</button>
  </div></nav></aside>;
}
function Inbox() {
  const [folder, setFolder] = useState("needs");
  return <section className="coordinator-needs-you" aria-label="Inbox">
    <div role="toolbar">Toolbar</div>
    <div data-inbox-folders><nav aria-label="Inbox views">
      {["needs", "waiting"].map(value => <button key={value} aria-current={folder === value ? "page" : undefined} onClick={() => setFolder(value)}>{value}</button>)}
    </nav></div>
    {folder === "needs" && <p data-needs-you-summary="">1 decision</p>}
    <div data-testid="host-card">Synthetische Host-Karte</div>
  </section>;
}
function App() {
  const { pathname } = useHostLocation();
  const checkedReceipt = useRef(false);
  const [companyId, setCompany] = useState(companyA), [denied, setDenied] = useState(false), [state, setState] = useState("pending"), [executions, setExecutions] = useState(0);
  const [agentError, setAgentError] = useState(false), [ownerMissing, setOwnerMissing] = useState(false);
  const [revision, setRevision] = useState(1), [saved, setSaved] = useState(null);
  const [taskState, setTaskState] = useState("pending"), [receipt, setReceipt] = useState(null);
  const [composer, setComposer] = useState(true);
  const [taskAttachments, setTaskAttachments] = useState(null);
  const [expiresAt] = useState(() => new Date(Date.now() + 900000).toISOString());
  const operation = { id: "33333333-3333-4333-8333-333333333333", companyId, connectionId, agentId, operationType: "mail-send", resource: "mailbox:self", state,
    expiresAt, decisionUserId: state === "pending" ? null : "synthetic-human", decidedAt: state === "pending" ? null : new Date().toISOString(),
    result: state === "succeeded" ? { schemaVersion: 1, code: "accepted", resourceKind: "mail", errorCode: null } : null };
  const policy = { companyId, connectionId, revision, generation: 1, status: "connected", shareable: true, tenantId: "synthetic-tenant", homeAccountId: "synthetic-account",
    bindings: saved?.bindings ?? [{ agentId, rules: [{ operationType: "mail-send", resources: ["mailbox:self"] }] }], approverUserIds: saved?.approverUserIds ?? ["synthetic-human"] };
  const account = { id: connectionId, displayName: "Testkonto", username: "account@example.test", status: "connected", shareable: true, revision,
    bindings: [], envelope: [{ operationType: "mail-list-folders", resources: ["mailbox:self"] }] };
  const newAccount = { ...account, id: "55555555-5555-4555-8555-555555555555", displayName: "Neues Testkonto", envelope: [] };
  const incident = { id: "synthetic-incident", createdAt: expiresAt, code: "synthetic-warning", severity: "warning", deliveryState: "delivered", receipt: true, runbookStep: "inspect" };
  const snapshot = { schemaVersion: 1, companyId, agentId, connectionId, runId: "synthetic-run", projectId: "synthetic-project", operationType: "mail-send", resource: "mailbox:self",
    policyRevision: revision, connectionGeneration: 1, expiresAt, tenantId: "synthetic-tenant", homeAccountId: "synthetic-account",
    payload: { version: 1, message: { subject: "Synthetische Freigabe", body: { contentType: "Text", content: 'Nur Testdaten. <script>alert("untrusted")</script> bleibt sichtbarer Text.' },
      toRecipients: [{ emailAddress: { address: "test@example.test" } }], ccRecipients: [], bccRecipients: [{ emailAddress: { address: "bcc@example.test" } }],
      attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", name: "synthetic.bin", contentType: "application/octet-stream", contentBytes: "AAEC" }] },
      attachmentHashes: ["ae4b3280e56e2faf83f414a6e3dabe9d5fbe18976544c05fed121accb85b53fc"] } };
  async function taskPreview(taskOperation, attachments) {
    const taskSnapshot = { ...snapshot, issueId, payload: { ...snapshot.payload, message: { ...snapshot.payload.message, attachments },
      attachmentHashes: await Promise.all(attachments.map(file => hash(Uint8Array.from(atob(file.contentBytes), byte => byte.charCodeAt(0))))) } };
    return { operation: taskOperation, snapshot: taskSnapshot, snapshotHash: await hash(new TextEncoder().encode(browserCanonicalJson(taskSnapshot))) };
  }
  async function action(name, parameters) {
    if (denied) throw new Error("synthetic_permission_denied");
    const taskOperation = { ...operation, state: taskState, issueId, receiptStatus: receipt, sentAt: receipt ? new Date().toISOString() : null };
    const currentFiles = taskAttachments ?? snapshot.payload.message.attachments;
    if (name === "task-mail-inbox") {
      if (companyId !== companyA || taskState !== "pending") return [];
      const entry = { companyId, issueId, identifier: "TST-21", issueTitle: "Synthetische Aufgabe", id: operation.id, snapshotHash: (await taskPreview(taskOperation, currentFiles)).snapshotHash, expiresAt,
        subject: "Synthetische Freigabe", recipient: "test@example.test" };
      if (ownerMissing) return [{ companyId, issueId, identifier: "TST-21", id: operation.id, expiresAt, waitingForOwner: true }];
      if (agentError) return [{ companyId, issueId, identifier: "TST-21", id: operation.id, expiresAt, waitingForAgent: true }];
      return [entry, { ...entry, id: "88888888-8888-4888-8888-888888888888", subject: "Zweite Mail", recipient: "two@example.test" }];
    }
    if (name === "task-mail-list" && ownerMissing) return [{ id: operation.id, companyId, issueId, state: "waiting_for_owner", reason: null, actionable: false, expiresAt, receiptStatus: null, sentAt: null }];
    if (name === "task-mail-list") return companyId === companyA ? [
      { ...taskOperation, snapshotHash: (await taskPreview(taskOperation, currentFiles)).snapshotHash },
      { ...taskOperation, id: "receipt", state: "succeeded", receiptStatus: checkedReceipt.current ? "confirmed" : "unconfirmed" },
      { ...taskOperation, id: "closed", state: "invalidated", reason: "closed" },
      { ...taskOperation, id: "superseded", state: "invalidated", reason: "superseded" },
      { ...taskOperation, id: "expired", state: "expired" },
    ] : [];
    if (name === "task-mail-recheck" && parameters.operationId === "receipt") {
      checkedReceipt.current = true;
      return { issueId, operationId: "receipt", confirmed: true };
    }
    if (name === "task-mail-preview") return taskPreview(taskOperation, currentFiles);
    if (name === "task-mail-attachment-options") return { companyId, issueId, files: [{ id: "file-a", name: "Aufgabendatei.txt", byteSize: 1 }] };
    if (name === "task-mail-edit-attachments") {
      const currentPreview = await taskPreview(taskOperation, currentFiles);
      if (currentPreview.snapshotHash !== parameters.snapshotHash) throw new Error("synthetic_snapshot_mismatch");
      const additions = parameters.files.map(file => ({ name: file.name, contentType: file.contentType, contentBytes: file.contentBase64 }));
      if (parameters.issueAttachmentIds.includes("file-a")) additions.push({ name: "Aufgabendatei.txt", contentType: "text/plain", contentBytes: "YQ==" });
      const next = [...currentFiles.filter((_, index) => !parameters.remove.includes(index)), ...additions];
      setTaskAttachments(next);
      return taskPreview(taskOperation, next);
    }
    if (name === "task-mail-send" || name === "task-mail-reject") {
      if (taskState !== "pending") throw new Error("synthetic_cas_rejected");
      const currentPreview = await taskPreview(taskOperation, currentFiles);
      if (currentPreview.snapshotHash !== parameters.snapshotHash) throw new Error("synthetic_snapshot_mismatch");
      const next = name === "task-mail-send" ? "succeeded" : "rejected";
      setTaskState(next);
      if (next === "succeeded") setExecutions(value => value + 1);
      return { ...taskOperation, state: next };
    }
    if (name === "policy-get") return policy;
    if (name === "access-matrix") return { connections: [account, newAccount], agents: [{ id: agentId, name: "Testagent", status: "idle" }], truncated: false };
    if (name === "connection-status") return { ...account, accountUsername: account.username,
      ...(parameters.checkMailToken === true ? { tokenCheck: "ok" } : {}) };
    if (name === "task-mail-approval-settings-get") return { minutes: 10080 };
    if (name === "telemetry-status") return { evaluatedAt: expiresAt, status: "warning", metrics: "fixture", delivery: "delivered", operatorAcknowledgement: "pending", baselineDays: 7, rules: [], incidents: [incident] };
    if (name === "policy-set") { setSaved(parameters); setRevision(revision + 1); return { ...policy, ...parameters, revision: revision + 1 }; }
    if (name === "operation-list") return companyId === companyA ? [operation] : [];
    if (name === "operation-preview") {
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(browserCanonicalJson(snapshot))))).map(byte => byte.toString(16).padStart(2, "0")).join("");
      return { operation, snapshot, snapshotHash: hash };
    }
    if (name === "operation-decide") { const next = parameters.approve ? "approved" : "rejected"; setState(next); return { ...operation, state: next, decisionUserId: "synthetic-human", decidedAt: new Date().toISOString() }; }
    if (name === "operation-invalidate") { setState("invalidated"); return { ...operation, state: "invalidated" }; }
    if (name === "operation-execute") { if (state !== "approved") throw new Error("synthetic_cas_rejected"); setState("succeeded"); setExecutions(value => value + 1); return { ...operation, state: "succeeded", result: { schemaVersion: 1, code: "accepted", resourceKind: "mail", errorCode: null } }; }
    throw new Error("synthetic_action_unsupported");
  }
  return <Fixture.Provider value={{ action }}><h1>M365 – synthetische Browserprüfung</h1><p>Simulierte Actions, keine Verbindung zu Microsoft oder Paperclip. Kein Versand.</p>
    <nav aria-label="Testszenario"><button onClick={() => setCompany(companyId === companyA ? companyB : companyA)}>Unternehmen wechseln</button><button onClick={() => setDenied(!denied)}>Zugriff {denied ? "erlauben" : "verweigern"}</button><button onClick={() => setState("unknown")}>Unbekannten Ausgang simulieren</button></nav>
    <p role="status">Unternehmen {companyId === companyA ? "A" : "B"}; simulierte Ausführungen: {executions}; Zugriff: {denied ? "verweigert" : "erlaubt"}</p>
    <Sidebar /><MailShell key={companyId} context={{ companyId, userId: "synthetic-human" }} />
    {pathname === "/TST/decisions" ? <Inbox /> : pathname === "/TST/emails" ? <MailPage key={companyId} context={{ companyId, userId: "synthetic-human" }} /> : <>
    <button onClick={() => setAgentError(!agentError)}>Agentenstatus wechseln</button>
    <button onClick={() => setOwnerMissing(!ownerMissing)}>Kontoinhaber wechseln</button>
    <button disabled={taskState !== "succeeded"} onClick={() => setReceipt("confirmed")}>Versandnachweis simulieren</button>
    <button onClick={() => setComposer(!composer)}>Eingabefeld umschalten</button>
    {/* Mirrors the host: the slot sits in the thread header, the composer in a dock below the scroller. */}
    <div data-testid="task-chat-thread" style={{ display: "flex", flexDirection: "column", height: "38rem" }}>
      <div data-testid="task-chat-scroller" style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        <div data-testid="slot-frame" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
          <CompanyPrefix.Provider value=""><TaskMailPanel context={{ companyId, entityType: "issue", entityId: issueId }} /></CompanyPrefix.Provider>
        </div>
        <div style={{ height: "80rem" }}>Synthetischer Verlauf</div>
      </div>
      {composer && <div data-testid="task-chat-composer-dock" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div data-testid="task-chat-composer-stack"><textarea aria-label="Antwort" /></div>
      </div>}
    </div>
    <SettingsPage key={companyId} context={{ companyId, companyPrefix: "TST", userId: "synthetic-human" }} /></>}</Fixture.Provider>;
}
async function hash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map(byte => byte.toString(16).padStart(2, "0")).join("");
}
createRoot(document.getElementById("root")).render(<App />);
