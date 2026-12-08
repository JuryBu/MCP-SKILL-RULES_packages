import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listCommunicationToolDefinitions } from "../src/mcp-server.mjs";
import { FACADE_INSTRUCTIONS } from "../src/mcp-stdio-facade.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(__dirname, "..", "rust", "assets", "facade-contract.json");

const baseDefs = listCommunicationToolDefinitions({
  includeContacts: false,
  includeMultiRecipient: false,
  includeBoard: false,
  includeEvents: false,
});
const multiDefs = listCommunicationToolDefinitions({
  includeContacts: false,
  includeMultiRecipient: true,
  includeBoard: false,
  includeEvents: false,
});
const allDefs = listCommunicationToolDefinitions({
  includeContacts: true,
  includeMultiRecipient: true,
  includeBoard: true,
  includeEvents: true,
});

const baseSend = baseDefs.find(def => def.name === "communication_send_message");
const multiSend = multiDefs.find(def => def.name === "communication_send_message");

const featureByTool = {
  communication_contacts: "contacts",
  communication_board: "board",
  communication_events: "events",
};

const tools = allDefs.map(def => ({
  name: def.name,
  feature: featureByTool[def.name] ?? null,
  definition: def.name === "communication_send_message" ? baseSend : def,
  ...(def.name === "communication_send_message" ? { multi_recipient_definition: multiSend } : {}),
}));

const contract = {
  version: 1,
  server_name: "communication-core-broker-facade",
  server_version: "0.1.0",
  instructions: FACADE_INSTRUCTIONS,
  tools,
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");
process.stdout.write(`exported ${tools.length} tools to ${outPath}\n`);
