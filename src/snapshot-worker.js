import { parentPort } from "node:worker_threads";
import { snapshot } from "./db.js";

parentPort.on("message", async () => {
  try {
    const body = await snapshot((percent, label) => {
      parentPort.postMessage({ type: "progress", percent, label });
    });
    parentPort.postMessage({ type: "done", body });
  } catch (error) {
    parentPort.postMessage({ type: "error", error: error.message || "Tracker data could not be loaded." });
  }
});
