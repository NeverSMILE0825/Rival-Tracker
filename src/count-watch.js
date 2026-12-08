import { refreshRivalCounts } from "./db.js";

async function run() {
  for (;;) {
    try {
      refreshRivalCounts();
    } catch (error) {
      console.error("rival counts", error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 30000));
  }
}

run();
