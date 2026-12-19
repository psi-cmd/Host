process.on("message", ({ id, operation, args }) => {
  if (operation === "spin") {
    while (true) { /* Simulate a decoder blocking its process's event loop. */ }
  }
  if (operation === "exit") process.exit(19);
  process.send({ id, ok: true, value: { pid: process.pid, bytes: args } });
});
