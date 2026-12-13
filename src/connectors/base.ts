/**
 * Connector contract and registry.
 *
 * A connector is an optional capability with a safe disabled state. The agent
 * never assumes network access: every implementation reports its status, and a
 * missing key, a missing gateway id or MOCK_MODE simply turns it into a no-op.
 */

import type { AppConfig } from "../config.ts";
import type { AlertTransport, NewsSearch, SimilarityMemory } from "../agent/ports.ts";
import type { AgentDb } from "../db-interface.ts";
import type { FetchLike } from "../http.ts";
import type { Logger } from "../logger.ts";
import { ExaNews } from "./exa.ts";
import { PineconeMemory } from "./pinecone.ts";
import { TelegramChannel } from "./telegram.ts";

export type ConnectorState = "ready" | "mock" | "disabled" | "error";

export interface ConnectorStatus {
  status: ConnectorState;
  detail: string;
}

export interface Connector {
  readonly name: string;
  status(): ConnectorStatus;
}

export interface ConnectorSet {
  pinecone: SimilarityMemory;
  exa: NewsSearch;
  telegram: AlertTransport;
  statuses(): Record<string, ConnectorStatus>;
}

export interface ConnectorFactoryOptions {
  config: AppConfig;
  db: AgentDb;
  logger: Logger;
  fetchImpl?: FetchLike;
}

export function createConnectors(options: ConnectorFactoryOptions): ConnectorSet {
  const { config, db, logger, fetchImpl } = options;
  const pinecone = new PineconeMemory({
    config: config.pinecone,
    mockMode: config.mockMode,
    logger: logger.child("pinecone"),
    fetchImpl,
  });
  const exa = new ExaNews({
    config: config.exa,
    mockMode: config.mockMode,
    logger: logger.child("exa"),
    fetchImpl,
  });
  const telegram = new TelegramChannel({
    config: config.telegram,
    db,
    mockMode: config.mockMode,
    logger: logger.child("telegram"),
    fetchImpl,
  });

  return {
    pinecone,
    exa,
    telegram,
    statuses: () => ({
      pinecone: pinecone.status(),
      exa: exa.status(),
      telegram: telegram.status(),
    }),
  };
}
