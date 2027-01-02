import process from "node:process";

process.on("disconnect", () => {
  if (!process.emit("SIGTERM")) {
    process.exit(1);
  }
});
process.channel?.unref();
