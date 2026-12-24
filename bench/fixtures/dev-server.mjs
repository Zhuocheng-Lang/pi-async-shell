// SPDX-FileCopyrightText: 2026 Zhuocheng-Lang
// SPDX-License-Identifier: MPL-2.0

import { createServer } from "node:http";

const port = Number(process.argv[2]);
const startupMs = Number(process.argv[3] ?? 1200);

setTimeout(() => {
  const server = createServer((request, response) => {
    console.log(`served ${request.method} ${request.url}`);
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ok");
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`READY ${port}`);
  });
}, startupMs);
