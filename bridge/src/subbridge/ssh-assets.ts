import fs from "node:fs";

// Replaced by a string literal in dist by scripts/copy-assets.mjs.
const read = (file: string) => fs.readFileSync(new URL(file, import.meta.url), "utf8").replaceAll("\r\n", "\n");
export const sshScript = read("../../src/subbridge/ssh-linux.sh")
  .replace("# INSERT_INSTALLER", () => read("../../../install.sh"));
