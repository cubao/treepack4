import { initializeWorker } from "modern-monaco/editor-worker";
// Only Monaco's built-in editor services are needed for read-only models.
initializeWorker(class {});
