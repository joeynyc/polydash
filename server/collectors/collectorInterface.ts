import type { NodeConfig, NodeSnapshot } from "../../shared/types.ts";

export interface NodeCollector {
  readonly nodeId: string;
  updateConfig(config: NodeConfig): void;
  poll(): Promise<NodeSnapshot>;
  getLastSnapshot(): NodeSnapshot;
  dispose(): void;
  /** Set by the scheduler. Called once, if the first port discovery lands too late for the poll that began it. */
  onLateDiscovery?: () => void;
}
