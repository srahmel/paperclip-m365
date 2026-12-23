import packageMetadata from "../package.json" with { type: "json" };
import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { governanceTools } from "./governance/tool-declarations.js";
import { domainTools } from "./domains/index.js";

const { version } = packageMetadata;

const manifest: PaperclipPluginManifestV1 = {
  id: "srahmel.m365",
  apiVersion: 1,
  version,
  displayName: "Microsoft 365",
  description: "Paperclip plugin scaffold for Microsoft 365",
  author: "Encurio GmbH",
  categories: ["connector", "ui"],
  capabilities: [
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "secrets.read-ref",
    "instance.settings.register",
    "ui.detailTab.register",
    "ui.page.register",
    "ui.sidebar.register",
    "ui.action.register",
    "access.members.read",
    "agents.read",
    "agent.tools.register",
    "jobs.schedule",
    "metrics.write",
    "issues.read",
    "issues.wakeup",
    "issue.attachments.read",
    "issues.create",
    "issues.update",
    "projects.read",
    "plugin.state.read",
    "plugin.state.write",
  ],
  tools: [...governanceTools, ...domainTools],
  jobs: [{ jobKey: "operation-retention", displayName: "M365 operation retention",
    description: "Clear expired encrypted requests and quarantine stale execution reservations without retrying them.", schedule: "*/5 * * * *" },
    { jobKey: "telemetry-evaluate", displayName: "M365 operational monitoring", description: "Evaluate content-free operational signals and the durable alarm outbox.", schedule: "* * * * *" },
    { jobKey: "task-mail-reconcile", displayName: "M365 task mail receipts", description: "Check Sent Items for approved task mail and resume the requesting task after the result is recorded.", schedule: "* * * * *" }],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  database: {
    namespaceSlug: "m365",
    migrationsDir: "migrations",
  },
  ui: {
    slots: [
      {
        type: "taskDetailView",
        id: "task-mail",
        displayName: "Microsoft 365",
        entityTypes: ["issue"],
        exportName: "TaskMailPanel",
      },
      {
        type: "settingsPage",
        id: "settings",
        displayName: "Microsoft 365",
        exportName: "SettingsPage",
      },
      {
        type: "page",
        id: "emails",
        displayName: "Emails",
        routePath: "emails",
        exportName: "MailPage",
      },
      {
        type: "sidebar",
        id: "emails-link",
        displayName: "Emails",
        exportName: "MailSidebar",
      },
      {
        type: "appShellOverlay",
        id: "emails-shell",
        displayName: "Emails",
        exportName: "MailShell",
      },
    ],
  },
};

export default manifest;
