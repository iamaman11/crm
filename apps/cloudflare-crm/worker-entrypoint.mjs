import crmWorker from "./rust-party/build/index.js";
import {
  R2Gateway,
  TcpGateway,
  TelegramRuntime,
  runStagingProbeIfRequested,
} from "./telegram-runtime/src/classes.mjs";

export { R2Gateway, TcpGateway, TelegramRuntime };

export default {
  ...crmWorker,
  async scheduled(controller, env, ctx) {
    if (typeof crmWorker.scheduled === "function") {
      await crmWorker.scheduled(controller, env, ctx);
    }
    await runStagingProbeIfRequested(controller, env, ctx);
  },
};
