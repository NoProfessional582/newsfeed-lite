import type { MiddlewareHandler } from "hono";

export function requestSecurity(allowedHosts: Set<string>): MiddlewareHandler {
  return async (c, next) => {
    if (!allowedHosts.has(c.req.header("host") ?? "")) return c.text("Forbidden host", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) {
        return c.json({ error: "Cross-origin request refused" }, 403);
      }
      const hasBody = c.req.method === "POST" || c.req.method === "PATCH" || c.req.method === "PUT";
      if (hasBody && !/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
        return c.json({ error: "Expected application/json" }, 415);
      }
    }
    await next();
  };
}
