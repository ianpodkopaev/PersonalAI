/** Shared types for the bundled-Ollama local model workflow. */

export const LOCAL_OLLAMA_BASE_URL = "http://localhost:11434/v1";

export interface LocalOllamaModel {
  name: string;
  size: number;
  modifiedAt?: string;
}

export interface LocalModelStatus {
  /** True when HERMES_HOME carries a materialized bundled Ollama binary. */
  bundled: boolean;
  /** True when the local Ollama server answers /api/version. */
  serverRunning: boolean;
  /** True when the profile store or the running server has any model. */
  hasModels: boolean;
  models: LocalOllamaModel[];
  /** Tag the UI offers to download when the store is empty. */
  defaultTag: string;
}

export interface LocalModelPullProgress {
  status?: string;
  digest?: string;
  total?: number;
  completed?: number;
  /** 0–100 when Ollama reports layer totals. */
  percent?: number;
}

export interface LocalModelActionResult {
  success: boolean;
  error?: string;
  tag?: string;
}
