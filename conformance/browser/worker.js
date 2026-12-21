import { runInBrowser } from "./suite.js";

onmessage = async ({ data }) => postMessage(await runInBrowser("worker", data.only).catch((error) => ({ where: "worker", error: String(error?.stack ?? error) })));
