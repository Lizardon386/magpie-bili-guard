import http from "node:http";
import { HOP_BY_HOP_HEADERS, readBodyStream } from "./util.mjs";

function sendJson(res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, { "content-type": "application/json", "content-length": body.length });
  res.end(body);
}

function stripHopByHop(headers) {
  const result = { ...headers };
  for (const name of Object.keys(result)) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) delete result[name];
  }
  return result;
}

/**
 * Generic localhost HTTP data plane. Transport, cancellation, backpressure and
 * failure policy are shared by every patch. Response bytes are never rewritten.
 */
export function createGuardProxy({ getConfig, patches, log, getStatus }) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 32 });
  const connections = new Set();
  const stats = {
    startedAt: new Date().toISOString(),
    requestsTotal: 0,
    requestsBuffered: 0,
    requestsStreamed: 0,
    activeRequests: 0,
    activeStreams: 0,
    upstreamErrors: 0,
    patchErrors: 0,
    observerErrors: 0,
  };

  const server = http.createServer(async (req, res) => {
    req.socket.setTimeout(0);
    const reqUrl = req.url || "/";
    const pathOnly = reqUrl.split("?")[0];

    if (req.method === "GET" && (pathOnly === "/__bili-guard/status" || pathOnly === "/__shim/status")) {
      sendJson(res, 200, getStatus());
      return;
    }
    if (req.method === "GET" && pathOnly === "/__bili-guard/health") {
      const status = getStatus();
      sendJson(res, 200, {
        ok: true,
        service: status.service,
        apiVersion: status.apiVersion,
        version: status.version,
        pid: process.pid,
        runtimeId: status.runtimeId,
        mode: status.mode,
        listenPort: server.address()?.port,
      });
      return;
    }

    const config = getConfig();
    const ctx = {
      method: req.method || "GET",
      url: reqUrl,
      pathOnly,
      headers: stripHopByHop(req.headers),
      body: null,
      state: {},
      log,
      config,
    };
    const appliedPatches = [];
    let requestFinished = false;
    stats.requestsTotal++;
    stats.activeRequests++;
    const finishRequest = () => {
      if (requestFinished) return;
      requestFinished = true;
      stats.activeRequests--;
    };
    res.once("finish", finishRequest);
    res.once("close", finishRequest);

    try {
      for (const patch of patches) {
        try {
          if (patch.match(ctx)) appliedPatches.push(patch);
        } catch (error) {
          stats.patchErrors++;
          log("error", `patch ${patch.id} match error: ${error?.message || error}`);
          if (patch.critical) throw error;
        }
      }

      if (appliedPatches.some((patch) => patch.bufferRequest !== false)) {
        ctx.body = await readBodyStream(req, config.maxBodyBytes);
        stats.requestsBuffered++;
      } else {
        stats.requestsStreamed++;
      }

      for (let index = 0; index < appliedPatches.length; index++) {
        const patch = appliedPatches[index];
        const snapshot = { headers: { ...ctx.headers }, body: ctx.body, state: { ...ctx.state } };
        try {
          await patch.beforeRequest?.(ctx);
        } catch (error) {
          stats.patchErrors++;
          log("error", `patch ${patch.id} request error: ${error?.message || error}`);
          if (patch.critical) throw error;
          ctx.headers = snapshot.headers;
          ctx.body = snapshot.body;
          ctx.state = snapshot.state;
          appliedPatches.splice(index--, 1);
        }
      }
    } catch (error) {
      finishRequest();
      sendJson(res, 400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: `magpie-bili-guard critical request patch failed: ${error?.message || error}`,
        },
      });
      return;
    }

    const headers = stripHopByHop(ctx.headers);
    headers.host = `${config.targetHost}:${config.targetPort}`;
    if (ctx.body !== null) {
      headers["content-length"] = String(ctx.body.length);
    } else {
      delete headers["content-length"];
      if (req.method !== "GET" && req.method !== "HEAD") headers["transfer-encoding"] = "chunked";
    }

    const upstream = http.request({
      host: config.targetHost,
      port: config.targetPort,
      method: req.method,
      path: reqUrl,
      headers,
      timeout: 0,
      agent,
    }, (upRes) => {
      const contentType = String(upRes.headers["content-type"] || "");
      const isSse = contentType.includes("text/event-stream");
      const isJson = contentType.includes("application/json");
      const responseHeaders = stripHopByHop(upRes.headers);
      let closedByClient = false;

      res.on("close", () => {
        if (!res.writableEnded) {
          closedByClient = true;
          upstream.destroy();
        }
      });
      req.on("aborted", () => {
        closedByClient = true;
        upstream.destroy();
      });

      if (isSse) {
        const observers = [];
        for (const patch of appliedPatches) {
          if (!patch.observeSse) continue;
          try {
            const observer = patch.observeSse(ctx);
            if (observer) observers.push({ patch, observer });
          } catch (error) {
            stats.observerErrors++;
            log("warn", `patch ${patch.id} SSE observer init error: ${error?.message || error}`);
          }
        }
        stats.activeStreams++;
        let streamDone = false;
        const finishStream = () => {
          if (streamDone) return;
          streamDone = true;
          stats.activeStreams--;
        };
        res.once("finish", finishStream);
        res.once("close", finishStream);
        res.writeHead(upRes.statusCode || 502, responseHeaders);
        upRes.on("data", (chunk) => {
          for (const { patch, observer } of observers) {
            try { observer.push(chunk); } catch (error) {
              stats.observerErrors++;
              log("warn", `patch ${patch.id} SSE observer error: ${error?.message || error}`);
            }
          }
          if (!res.writableEnded && !res.destroyed) {
            if (!res.write(chunk)) {
              upRes.pause();
              res.once("drain", () => upRes.resume());
            }
          }
        });
        upRes.once("end", () => {
          for (const { patch, observer } of observers) {
            try { observer.end?.(); } catch (error) {
              stats.observerErrors++;
              log("warn", `patch ${patch.id} SSE observer end error: ${error?.message || error}`);
            }
          }
          if (!res.writableEnded && !res.destroyed) res.end();
        });
        upRes.once("error", (error) => {
          log("warn", `upstream stream error: ${error?.message || error}`);
          if (!res.writableEnded && !res.destroyed) res.destroy();
        });
        return;
      }

      const observers = isJson
        ? appliedPatches.filter((patch) => typeof patch.observeJson === "function")
        : [];
      const declaredLength = Number(upRes.headers["content-length"] || 0);
      const shouldBufferJson = observers.length > 0 && declaredLength <= config.maxJsonResponseBytes;
      if (shouldBufferJson) {
        const chunks = [];
        let total = 0;
        let overflow = false;
        upRes.on("data", (chunk) => {
          total += chunk.length;
          if (total > config.maxJsonResponseBytes) overflow = true;
          if (!overflow) chunks.push(chunk);
        });
        upRes.once("end", () => {
          if (!overflow) {
            const body = Buffer.concat(chunks);
            for (const patch of observers) {
              try { patch.observeJson(ctx, body); } catch (error) {
                stats.observerErrors++;
                log("warn", `patch ${patch.id} JSON observer error: ${error?.message || error}`);
              }
            }
            if (!res.writableEnded && !res.destroyed && !closedByClient) {
              responseHeaders["content-length"] = String(body.length);
              res.writeHead(upRes.statusCode || 502, responseHeaders);
              res.end(body);
            }
          } else if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
        });
        upRes.once("error", () => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
        });
        return;
      }

      res.writeHead(upRes.statusCode || 502, responseHeaders);
      upRes.pipe(res, { end: true });
    });

    upstream.setTimeout(0);
    upstream.on("socket", (socket) => {
      socket.setNoDelay(true);
      socket.setTimeout(0);
    });
    upstream.on("error", (error) => {
      stats.upstreamErrors++;
      log("warn", `upstream request error ${req.method} ${pathOnly}: ${error?.code || error?.message || error}`);
      if (res.writableEnded || res.destroyed) return;
      if (!res.headersSent) {
        sendJson(res, 502, {
          type: "error",
          error: {
            type: "api_error",
            message: `magpie-bili-guard upstream unreachable (${config.targetHost}:${config.targetPort}): ${error?.code || error?.message}`,
          },
        });
      } else {
        res.destroy();
      }
    });

    if (ctx.body !== null) upstream.end(ctx.body);
    else req.pipe(upstream, { end: true });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  return {
    server,
    getStats: () => ({ ...stats }),
    async close() {
      agent.destroy();
      try { server.closeIdleConnections?.(); } catch {}
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        try { server.close(done); } catch { done(); }
        const timer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch {}
          for (const socket of connections) {
            try { socket.destroy(); } catch {}
          }
          done();
        }, 1500);
        timer.unref?.();
      });
    },
  };
}
