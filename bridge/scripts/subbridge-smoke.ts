import { terminalSmoke } from "../test/subbridge-fixture.js";

await terminalSmoke();
console.log("Direct Subbridge PTY smoke passed: two tabs, isolation, resize, input, replay, Main shutdown.");
