import type { NodeConfig, NodeSnapshot } from "../../shared/types.ts";

export interface NodeCollector {
  readonly nodeId: string;
  updateConfig(config: NodeConfig): void;
  poll(): Promise<NodeSnapshot>;
  getLastSnapshot(): NodeSnapshot;
  dispose(): void;
}
