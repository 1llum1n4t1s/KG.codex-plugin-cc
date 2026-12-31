// Loaded into the companion by the MCP server. When the server closes the IPC
// channel or disappears, stop Codex in the same way as for a signal.
import process from "node:process";

process.on("disconnect", () => {
  if (!process.emit("SIGTERM")) {
    process.exit(1);
  }
});
// Watching must not keep a finished companion alive.
process.channel?.unref();
