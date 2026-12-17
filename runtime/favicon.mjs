import { readFileSync } from "node:fs";

const icon = readFileSync(new URL("../docs/brand/clouddive-mark.svg", import.meta.url));

export function isFavicon(pathname) {
  return pathname === "/favicon.svg" || pathname === "/favicon.ico";
}

export function serveFavicon(res) {
  res.writeHead(200, {
    "content-type": "image/svg+xml",
    "cache-control": "public, max-age=86400",
    "content-length": icon.length,
  });
  res.end(icon);
}
