import crmWorker from "./rust-party/build/index.js";
import {
  R2Gateway,
  TcpGateway,
  TelegramRuntime,
  UpdateGateway,
  runStagingProbeIfRequested,
} from "./telegram-runtime/src/classes.mjs";

export { R2Gateway, TcpGateway, TelegramRuntime, UpdateGateway };

// worker-build 0.9 exports a WorkerEntrypoint class, not an object of
// handlers. Preserve the native fetch handler by inheritance.
export default class extends crmWorker {
  async scheduled(controller) {
    await super.scheduled(controller);
    await runStagingProbeIfRequested(controller, this.env);
  }
}

// Only the account DO's local service binding calls this typed native
// projection. No public HTTP route or second deployed Worker is introduced.
export class TelegramProjection extends crmWorker {
  async project(name, generation) {
    return await super.telegram_sync_wake(this.env, name, generation);
  }
}
