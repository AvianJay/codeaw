import fs from "node:fs";

fs.cpSync(new URL("../src/assets/", import.meta.url), new URL("../dist/assets/", import.meta.url), { recursive: true });

// Inline the same installer used by curl | sh in both npm and standalone builds.
// The source module reads the checkout for dev/test; Bun bundles these literals.
const scripts = await import("../dist/subbridge/ssh-assets.js");
fs.writeFileSync(new URL("../dist/subbridge/ssh-assets.js", import.meta.url),
  `export const sshScript = ${JSON.stringify(scripts.sshScript)};\n`);
