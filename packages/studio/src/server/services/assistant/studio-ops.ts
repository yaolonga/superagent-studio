export {
  STUDIO_OP_DOMAINS,
  STUDIO_READ_TOOL_META,
  STUDIO_WRITE_OPS,
  STUDIO_WRITE_TOOL_META,
  buildStudioReadTools,
  buildStudioWriteTools,
  executeStudioOperation,
  resolveStudioOperationSpec,
  scrubOperationSecrets,
  type StudioOpExecContext,
  type StudioWriteOpDef,
} from './ops/registry.js'
