// Railway settings of the lovable-reviewer service, as code.
//
// lovable-reviewer is the GitHub App that wakes the merge gate when Codex
// answered, or when the last review thread is resolved (src/server.ts):
// GitHub Actions has no event the gate can run on for either. It no longer
// reviews; its name is the one GitHub knows it by.
//
// Railway does NOT read this file when it deploys: it is applied to the
// service by hand from this repository (railway config plan, then
// railway config apply). There is no workflow for it.
//
// Scope, on purpose: the named partial below owns this one service, and
// service variables are unmanaged (project option below): the app id, its
// private key and the webhook secret stay on Railway and never appear here.
import { defineRailway, github, project, service } from "railway/iac";

export const partial = "lovable-reviewer";

export default defineRailway(() => {
  const reviewer = service("lovable-reviewer", {
    source: github("svassaux/merge-gate", { branch: "main", checkSuites: false, rootDirectory: "/" }),
    build: { builder: "RAILPACK" },
    start: "node src/server.ts",
    healthcheck: "/health",
    healthcheckTimeout: 60,
    replicas: { "europe-west4-drams3a": 1 },
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
  });
  return project("lovable-reviewer", { variables: { managed: false }, resources: [reviewer] });
});
