// Child-process fixture for proxy lifecycle tests (shutdown route, busy port,
// listen errors): temporary HOME and fake credentials, nothing upstream (see
// offline-preload.ts). Tests that need the proxy's real command line, such as
// the instance lock's identity check, run src/cli/index.ts with the preload
// instead.
import "./offline-preload.js";
import { startServer } from "../../proxy/server.js";

await startServer({ port: Number(process.env.FIXTURE_PORT ?? 0), accountsPath: process.env.ACCOUNTS_PATH });
