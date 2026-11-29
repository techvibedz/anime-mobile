// @ts-nocheck — Node-only dev tool, outside the app tsconfig types.
// Replaces global fetch with a curl-backed implementation for the live probe
// scripts. Node's undici TLS fingerprint is challenged by Cloudflare on several
// video hosts (playmogo/dood, morencius, vk) that phones and curl pass, which
// made extractors look broken when they were not. Import this FIRST.
import { execFile } from "child_process";

function curlFetch(input: any, init: any = {}): Promise<Response> {
  const url = typeof input === "string" ? input : input.url;
  const method = (init.method || "GET").toUpperCase();
  const headers: Record<string, string> = {};
  const h = init.headers || {};
  if (typeof h.forEach === "function") h.forEach((v: string, k: string) => { headers[k] = v; });
  else Object.assign(headers, h);
  const args = ["-s", "-i", "--compressed", "-m", "25", "-X", method, "-w", "\n__CURL_URL__%{url_effective}"];
  if (init.redirect !== "manual") args.push("-L");
  for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
  if (init.body != null) args.push("--data-binary", String(init.body));
  args.push(url);
  return new Promise((resolve, reject) => {
    const child = execFile("curl", args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout?.length) return reject(new TypeError("curl failed: " + err.message));
      const buf = stdout as Buffer;
      const marker = buf.lastIndexOf(Buffer.from("\n__CURL_URL__"));
      const finalUrl = buf.slice(marker + 13).toString().trim() || url;
      let rest = buf.slice(0, marker);
      // -i with -L prints every hop's headers; keep the last block.
      let status = 0; let headerText = "";
      for (;;) {
        const sep = rest.indexOf("\r\n\r\n");
        if (sep < 0 || !/^HTTP\//.test(rest.slice(0, 8).toString())) break;
        headerText = rest.slice(0, sep).toString();
        status = parseInt(headerText.split(" ")[1], 10);
        rest = rest.slice(sep + 4);
        if (!/^HTTP\//.test(rest.slice(0, 8).toString())) break;
      }
      const hdrs = new Headers();
      for (const line of headerText.split("\r\n").slice(1)) {
        const i = line.indexOf(":"); if (i > 0) hdrs.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
      }
      const res = new Response(status === 204 || status === 304 ? null : rest, { status: status || 599, headers: hdrs });
      Object.defineProperty(res, "url", { value: finalUrl });
      resolve(res);
    });
    init.signal?.addEventListener?.("abort", () => { child.kill(); reject(new DOMException("aborted", "AbortError")); });
  });
}
(globalThis as any).fetch = curlFetch;
